"""
响应处理统一模块。

职责：
1. parse_envelope_response: 从 LLM 原始输出中提取结构化数据（纯提取，不销毁原文）
2. finalize_response: 根据提取结果一次性决定 llm_context / chat_history / tool_calls 的存储内容

设计原则：
- Parser 只提取，不决策。新增 raw_minus_cognition 字段保留原文（减 COGNITION）。
- Finalizer 拥有所有存储策略。Conductor 不再自行拼装存储内容。
- llm_context 存 raw_minus_cognition（含 METADATA 原文），模型看到自己写的东西。
- chat_history 存 speech_content（用户只看到对话部分）。
- COGNITION 绝不进入任何存储。

使用方：
- src/conductor.py handle_llm_output: 调用 parse → finalize → 执行结果
- tests/test_response_finalizer.py: 定义预期行为
"""
import re
import json
from datetime import datetime

from .utils.envelope_patterns import METADATA_BLOCK, METADATA_OPEN_TAG_TOLERANT, BRACKET_OPEN
from .utils.fence_tracker import get_fenced_regions, get_tool_call_excluded_regions
from .utils.dialects import any_dialect_detected, find_dialect_tool_calls
from .utils.dialects.base import normalize_call_keys


def sanitize_metadata_envelope(text: str, metadata_inner: str) -> str:
    """将 text 中的 METADATA 信封替换为 canonical form。
    
    Canonical form: <<<METADATA>>> + 原始内容 + <<</METADATA>>>
    归一化所有括号风格变体（:::METADATA / <METADATA> / <</METADATA>>> 等），
    内部内容（```json 围栏、JSON 格式）原样保留。
    """
    matches = _find_real_metadata_matches(text)
    if not matches:
        return text
    target = matches[0]
    original = target.group(0)
    # 独占行的 METADATA 保留其既有前导空白；行内 opening 规范化时补段落边界，
    # 防止 speech 尾部与 canonical METADATA opening 粘在同一行。
    leading_ws = original[:len(original) - len(original.lstrip())]
    if target.start() and text[target.start() - 1] != '\n':
        leading_ws = '\n\n'
    canonical = f'{leading_ws}<<<METADATA>>>\n{metadata_inner}\n<<</METADATA>>>'
    return text[:target.start()] + canonical + text[target.end():]


def _find_real_metadata_matches(text: str, return_garbage: bool = False):
    """在 text 中查找真实的 METADATA 信封匹配，排除代码围栏和 :::DIFF/:::FILE 块内的假阳性。

    当 return_garbage=True 时，返回 (valid_matches, garbage_strip_regions)。
    garbage_strip_regions 是 [(start, end), ...]——应被剥离的垃圾 opening tag 行（含尾部 \\n）。
    """
    _meta_block_re = re.compile(METADATA_BLOCK, flags=re.DOTALL | re.MULTILINE | re.IGNORECASE)
    matches = []
    garbage_strip_regions = []  # (start, end)
    search_start = 0
    while search_start < len(text):
        m = _meta_block_re.search(text, pos=search_start)
        if not m:
            break
        content = m.group(1)
        if content is not None and content.strip():
            matches.append(m)
            search_start = m.end()
        else:
            # 空/空白内容——模型垃圾。opening tag 以第一个 \n 结束
            # （regex 中 [ \t]*\n 强制要求换行）。
            # 只跳过 opening tag，不跳过被误当 closing 的真实 opening。
            opening_line_end = m.group(0).find('\n')
            if opening_line_end >= 0:
                garbage_strip_regions.append(
                    (m.start(), m.start() + opening_line_end + 1))
                search_start = m.start() + opening_line_end + 1
            else:
                garbage_strip_regions.append((m.start(), m.end()))
                search_start = m.end()
    if not matches:
        return ([], []) if return_garbage else []
    exclude_regions = get_tool_call_excluded_regions(text)
    if not exclude_regions:
        return (matches, garbage_strip_regions) if return_garbage else matches
    filtered = [m for m in matches if not any(bs <= m.start() < be for bs, be in exclude_regions)]
    return (filtered, garbage_strip_regions) if return_garbage else filtered


def parse_envelope_response(raw_response: str) -> dict:
    """从 LLM 原始输出中提取结构化数据。

    返回:
        {
            "cognition_content": str | None,
            "metadata_json": dict | None,
            "speech_content": str | None,
            "raw_minus_cognition": str,  # 原文减去 COGNITION 块，其余不动
            "parsing_method": str,       # "envelope" | "legacy_json" | "plaintext_fallback"
            "duplicate_metadata": bool,
        }
    """
    # 0. Strip 模型幻觉的 [Name](ID: X): 前缀（所有解析路径通用）
    #    finalizer 会自行添加正确前缀，保留幻觉前缀导致 llm_context 双重前缀。
    raw_response = re.sub(r'^\s*\[.*?\]\(ID:\s*\d+\):\s*', '', raw_response)

    parsed_data = {
        "cognition_content": None,
        "metadata_json": None,
        "speech_content": None,
        "raw_minus_cognition": raw_response,  # 默认 = 原文减去幻觉前缀（无 COGNITION 时不再变）
        "parsing_method": "plaintext_fallback",
        "duplicate_metadata": False,
    }

    # --- Envelope Protocol 检测 ---
    if ("[[[" in raw_response and "]]]" in raw_response) or \
       ("<<<" in raw_response and ">>>" in raw_response) or \
       ("<METADATA" in raw_response or "<COGNITION" in raw_response or "<SPEECH" in raw_response) or \
       ("<metadata" in raw_response or "<cognition" in raw_response or "<speech" in raw_response) or \
       ("</METADATA" in raw_response or "</COGNITION" in raw_response or "</SPEECH" in raw_response) or \
       (":::METADATA" in raw_response or ":::COGNITION" in raw_response or ":::SPEECH" in raw_response) or \
       "**METADATA**" in raw_response or \
       any_dialect_detected(raw_response):
        parsed_data["parsing_method"] = "envelope"
        remaining_text = raw_response

        # 1. 剥离 agent 内部 Tool Routing 区块。
        # 它是执行模式选择的私有推理，既不属于用户 speech，也不可回灌到 llm_context。
        remaining_text = re.sub(
            r'^\s*<Tool Routing>.*?^\s*</Tool Routing>\s*',
            '',
            remaining_text,
            flags=re.DOTALL | re.MULTILINE
        )

        # 2. 剥离 COGNITION（兼容 [[[、<<<、< 三种括号风格）
        cog_pattern = r'^\s*(?:\[{2,3}|<{1,3}|:{3})COGNITION(?:\]{2,3}|>{1,3}|:{3})?(.*?)^\s*(?:\[{2,3}|<{1,3}|:{3})[/\\]?COGNITION(?:\]{2,3}|>{1,3}|:{3})?'
        cog_matches = list(re.finditer(cog_pattern, remaining_text, flags=re.DOTALL | re.MULTILINE))
        if cog_matches:
            last_match = cog_matches[-1]
            parsed_data["cognition_content"] = last_match.group(1).strip()
            remaining_text = remaining_text[:last_match.start()] + remaining_text[last_match.end():]

        # 2. （prefix strip 已提升为 step 0，此处无需重复）

        # 3. 剥离 METADATA（括号匹配规则见 src/utils/envelope_patterns.py）
        meta_matches, garbage_regions = _find_real_metadata_matches(
            remaining_text, return_garbage=True)
        # 剥离 _find_real_metadata_matches 识别出的垃圾标签行（精确区域，而非宽 regex）
        if garbage_regions:
            for gs, ge in sorted(garbage_regions, reverse=True):
                remaining_text = remaining_text[:gs] + remaining_text[ge:]
            # 垃圾行剥离可能留下连续空行（前后 \n 合并），压缩为一个段落分隔
            remaining_text = re.sub(r'\n{3,}', '\n\n', remaining_text)
            # 重新扫描以获取正确位置的 match 对象
            meta_matches = _find_real_metadata_matches(remaining_text)
        has_tool_calls = False  # 方言调度（见下方）需要此状态，无论 METADATA 是否命中
        if meta_matches:
            if len(meta_matches) > 1:
                parsed_data["duplicate_metadata"] = True
            first_match = meta_matches[0]
            metadata_str = first_match.group(1).strip()
            text_with_meta = remaining_text  # 垃圾已剥离，直接使用
            remaining_text = remaining_text[:first_match.start()] + remaining_text[first_match.end():]
            try:
                json_block_match = re.search(r'```json\n(.*?)\n```', metadata_str, re.DOTALL)
                json_to_parse = json_block_match.group(1).strip() if json_block_match else metadata_str
                parsed_data["metadata_json"] = json.loads(json_to_parse)
            except json.JSONDecodeError as e:
                parsed_data["metadata_json"] = {"error": str(e), "_raw_json": json_to_parse}

            # 模型常混用 args / arg / argument 作为参数键，统一归一为 args
            _meta_dict = parsed_data["metadata_json"]
            if isinstance(_meta_dict, dict) and isinstance(_meta_dict.get("tool_calls"), list):
                for _call in _meta_dict["tool_calls"]:
                    normalize_call_keys(_call)

            # ★ raw_minus_cognition 决策：
            # - 有 tool_calls → 保留 METADATA（agentic loop 需要模型看到自己的工具调用）
            # - 无 tool_calls → 剥离（已消费的一次性侧信道，如 suggested_session_title）
            # - JSON 解析失败 → 保留（模型看到自己的错误格式作为教训）
            meta = parsed_data.get("metadata_json")
            parse_ok = meta and "error" not in meta
            # tool_calls 存在且非空才算"有实际工具调用"；空列表 [] 视为无
            has_tool_calls = parse_ok and bool(meta.get("tool_calls"))

            if has_tool_calls:
                # 保留并归一化括号风格
                parsed_data["raw_minus_cognition"] = sanitize_metadata_envelope(
                    text_with_meta, metadata_str)
            elif not parse_ok:
                # 解析失败：保留原文（不 sanitize），模型看到错误
                parsed_data["raw_minus_cognition"] = text_with_meta
            else:
                # 无 tool_calls：剥离 METADATA，只保留 speech 部分
                parsed_data["raw_minus_cognition"] = remaining_text
        else:
            parsed_data["raw_minus_cognition"] = remaining_text

        # ── 原生方言调度 ──
        # METADATA 未产出 tool_calls 时，尝试模型母语工具调用格式（如 Kimi）。
        # canonical 信封永远优先。方言原文保留在 raw_minus_cognition（不翻译、不归一化），
        # 仅从 remaining_text 移除，避免进入 speech/TTS。
        # raw_minus_cognition 此时必已包含方言块原文（无论上方走了哪条分支），无需改动。
        if not has_tool_calls:
            dialect_hit = find_dialect_tool_calls(remaining_text)
            if dialect_hit:
                dialect_calls, dialect_regions = dialect_hit
                parsed_data["metadata_json"] = {"tool_calls": dialect_calls}
                has_tool_calls = bool(dialect_calls)
                for region_start, region_end in sorted(dialect_regions, reverse=True):
                    remaining_text = remaining_text[:region_start] + remaining_text[region_end:]

        # 3.1 剥离 SPEECH 信封标签（保留内部内容）
        # SPEECH 标签是结构包裹，不携带模型需要回顾的语义信息；
        # 与 COGNITION 同理，从 raw_minus_cognition 中移除标签行。
        _speech_tag_re = re.compile(
            r'^\s*(?:\[{2,3}|<{1,3}|:{3})[/\\]?\s*SPEECH\s*(?:\]{2,3}|>+|:{3})?\s*$',
            re.MULTILINE
        )
        parsed_data["raw_minus_cognition"] = _speech_tag_re.sub(
            '', parsed_data["raw_minus_cognition"]).strip()

        # 3.5 将结构性块替换为语音占位标签（TTS 听到 "file block" 而非 600 行代码）
        # :::FILE/:::DIFF 块（关闭 ::: 必须独占一行，防止匹配内容中的 :::METADATA 等）
        def _replace_block(m):
            block_type = m.group(1).lower()
            return f"\n{block_type} block\n"
        remaining_text = re.sub(r':::(DIFF|FILE)\s*\n[\s\S]*?\n:::(?=\s*(?:\n|$))', _replace_block, remaining_text)
        # 连续同类型块标签合并为复数（"diff block\n...\ndiff block" → "diff blocks"）
        remaining_text = re.sub(
            r'(\n(diff|file) block\n)(?:\s*\n\2 block\n)+',
            lambda m: f"\n{m.group(2)} blocks\n",
            remaining_text
        )
        # 代码围栏：用 get_fenced_regions 深度追踪（正确处理嵌套）
        fenced = get_fenced_regions(remaining_text)
        if fenced:
            # 从后往前替换，避免偏移
            for start, end in reversed(fenced):
                # 取围栏首行的语言标识
                first_line = remaining_text[start:remaining_text.index('\n', start) if '\n' in remaining_text[start:] else len(remaining_text)]
                lang_match = re.match(r'\s*```(\w+)', first_line)
                label = f"{lang_match.group(1)} code" if lang_match else "code block"
                remaining_text = remaining_text[:start] + f"\n{label}\n" + remaining_text[end:]

        # 4. 提取 SPEECH（排除代码围栏内的标签匹配）
        speech_start_pattern = r'\s*(?:<{1,3}|\[{2,3}|:{3})\s*/?\s*SPEECH\s*(?:>{1,3}|\]{2,3}|:{3})?'
        start_matches = list(re.finditer(speech_start_pattern, remaining_text, flags=re.MULTILINE))
        if start_matches:
            fenced = get_fenced_regions(remaining_text)
            if fenced:
                start_matches = [m for m in start_matches
                                 if not any(bs <= m.start() < be for bs, be in fenced)]

        if start_matches:
            first_start_match = start_matches[0]
            for m in start_matches:
                if m.start() == 0 or remaining_text[m.start() - 1] == '\n':
                    first_start_match = m
                    break
            content_start_idx = first_start_match.end()
            post_speech = remaining_text[content_start_idx:]

            tail_search_region = post_speech[-max(100, len(post_speech)):]
            tail_match = re.search(
                r'\s*(?:<|\[|:)[<\[/:\s\\]*SPE{1,2}(?:PE)?CH[/:\s\\]*[>\]:]+\s*$',
                tail_search_region
            )
            if tail_match:
                offset = len(post_speech) - len(tail_search_region)
                tail_match = re.search(
                    r'\s*(?:<|\[|:)[<\[/:\s\\]*SPE{1,2}(?:PE)?CH[/:\s\\]*[>\]:]+\s*$',
                    post_speech[offset:]
                )
                if tail_match:
                    parsed_data["speech_content"] = post_speech[:offset + tail_match.start()].strip()
            else:
                parsed_data["speech_content"] = post_speech.strip()
        elif parsed_data.get("cognition_content") is not None and remaining_text.strip():
            parsed_data["speech_content"] = remaining_text.strip()

        # Fallback: envelope 解析未提取到有效内容时用 remaining_text。
        # 注意：不回退到 raw_response。如果 remaining_text 为空（如纯 METADATA 输入），
        # 说明模型确实没有写 speech，speech_content 应为 None。
        if not parsed_data.get("speech_content"):
            parsed_data["speech_content"] = remaining_text.strip() or None

        return parsed_data

    # --- Legacy JSON parsing (Director, Summary 等后台任务) ---
    try:
        json_block_match = re.search(r'```json\n(.*?)\n```', raw_response, re.DOTALL)
        json_to_parse = json_block_match.group(1).strip() if json_block_match else raw_response
        full_json = json.loads(json_to_parse)

        # 守卫：legacy_json 仅适用于 Director/Summary 格式。
        # Director clapperboard 含 scene_analysis / directorial_notes；
        # Summary 含 output / cognition。两者都没有的 JSON
        # （如 :::METADATA 里的 tool_calls）不应走此路径。
        if not isinstance(full_json, dict):
            raise json.JSONDecodeError("Not a Director/Summary format", json_to_parse, 0)

        is_legacy_summary = "output" in full_json or "cognition" in full_json
        is_director_clapperboard = "scene_analysis" in full_json or "directorial_notes" in full_json
        if not is_legacy_summary and not is_director_clapperboard:
            raise json.JSONDecodeError("Not a Director/Summary format", json_to_parse, 0)

        parsed_data["parsing_method"] = "legacy_json"

        # Director clapperboard（无 output/cognition 包装）：当前导演任务的正式输出契约，
        # 直接整包交给 handle_director_result。不要走下方 Summary 的输出块抽取逻辑。
        if not is_legacy_summary:
            parsed_data["cognition_content"] = None
            parsed_data["speech_content"] = None
            parsed_data["metadata_json"] = full_json
            return parsed_data

        parsed_data["cognition_content"] = json.dumps(full_json.get("cognition", {}), indent=2, ensure_ascii=False)

        output_block = full_json.get("output", {})
        parsed_data["speech_content"] = output_block.get("public_speech", "")

        metadata_from_json = output_block.copy()
        metadata_from_json.pop("public_speech", None)
        if "scene_analysis" in full_json:
            metadata_from_json["scene_analysis"] = full_json["scene_analysis"]
        if "directorial_notes" in full_json:
            metadata_from_json["directorial_notes"] = full_json["directorial_notes"]
        parsed_data["metadata_json"] = metadata_from_json

        return parsed_data

    except json.JSONDecodeError:
        # --- Plain text fallback ---
        parsed_data["speech_content"] = raw_response
        return parsed_data


def extract_output_from_reasoning(reasoning: str) -> tuple[str | None, str]:
    """
    从模型的 reasoning/thinking 字符串中恢复预期输出，同时返回剩余的真实思考内容。

    模型有时会将实际回复写在 reasoning 字段内（被 <thinking> 标签包裹），
    而 content 字段为空。本函数用已知分隔符定位预期输出的起点，提取其后内容，
    并将分隔符之前的文本作为真正的思考返回——避免同一段文字在 reasoning 和
    正文中重复出现。

    分隔符（按顺序尝试，匹配即停止）:
    1. </thinking> 或 </think> — XML 思考标签的闭合标记。
       取最后一个闭合标签之后的内容。
    2. [Name](ID: X): — 系统消息前缀，模型可能用它标记发言起点。
       取前缀之后的内容。
    3. 若以上均未找到 — 返回整个 reasoning 作为输出，remaining 为空。

    Returns:
        (extracted_output, remaining_reasoning)
        - extracted_output: 提取出的预期输出，None 如果输入为空或提取后为空
        - remaining_reasoning: 分隔符之前的文本（真正的思考），若整体被用作输出则为空
    """
    if not reasoning or not reasoning.strip():
        return None, ''

    text = reasoning
    remaining = ''       # 分隔符之前的内容（真正的思考）
    split_at_tag = False

    # 查找 XML 闭合标签——取最后一个，因为模型可能在思考-输出-再思考-再输出中
    # 最后一个 </thinking> 之后的才是最终输出。
    for tag in ('</thinking>', '</think>'):
        idx = text.rfind(tag)
        if idx != -1:
            remaining = text[:idx]           # 标签之前 = 真正的思考
            text = text[idx + len(tag):]     # 标签之后 = 预期输出
            split_at_tag = True
            break

    # 查找系统消息前缀——模型可能用它标记发言起点
    prefix_match = re.search(r'\[.*?\]\(ID:\s*\d+\):', text)
    if prefix_match:
        if not split_at_tag:
            # 仅在未通过标签分割时，前缀之前的文本才算思考
            remaining = text[:prefix_match.start()]
        text = text[prefix_match.end():]

    text = text.strip()
    remaining = remaining.strip()
    return (text if text else None, remaining)


def finalize_response(parsed_data: dict, agent_name: str, message_index_id: int,
                      session_id: str, duplicate_metadata: bool = False) -> dict:
    """根据 parser 提取结果，一次性决定所有存储内容。

    Args:
        parsed_data: parse_envelope_response 的返回值
        agent_name: agent 显示名（如 "Engineer"），agent_id 取其小写
        message_index_id: 本条消息的 index_id
        session_id: 所属 session ID
        duplicate_metadata: executor 流式层检测到的 duplicate 信号

    Returns:
        {
            "llm_context_entry": dict,   # append 到 llm_context
            "chat_history_entry": dict,  # append 到 chat_history
            "pending_tool_calls": list | None,
            "system_messages": list[dict],  # 需注入 llm_context 的 System Messages
        }
    """
    agent_id = agent_name.lower()
    current_ts = datetime.now().astimezone().strftime('%H:%M')
    raw_minus_cognition = parsed_data.get("raw_minus_cognition", "")
    speech_content = parsed_data.get("speech_content") or ""
    metadata = parsed_data.get("metadata_json")
    is_dup = duplicate_metadata or parsed_data.get("duplicate_metadata", False)

    # --- llm_context: [DisplayName](ID: X): + raw_minus_cognition ---
    # 模型看到自己写的完整输出（含 METADATA 原文），只缺 COGNITION。
    # 如果模型幻觉了 [Name](ID: X): 前缀，它会看到自己的错误——这是教训，不替它修正。
    id_tag = "(ID: " + str(message_index_id) + ")"
    llm_content = "[" + agent_name + "]" + id_tag + ": " + raw_minus_cognition.strip()

    llm_context_entry = {
        "role": "assistant",
        "name": agent_id,
        "content": llm_content,
        "index_id": message_index_id,
        "timestamp": current_ts,
    }

    # --- chat_history: 只有 speech（用户不需要看 METADATA JSON）---
    # Strip 模型幻觉的 [Name](ID: X): 前缀（UI 不需要）
    clean_speech = re.sub(r'^\[.*?\]\(ID:\s*\d+\):\s*', '', speech_content).strip()

    chat_history_entry = {
        "role": "assistant",
        "content": clean_speech,
        "agent_id": agent_id,
        "index_id": message_index_id,
        "timestamp": current_ts,
        "session_id": session_id,
    }

    # --- tool_calls 提取 ---
    pending_tool_calls = None
    if metadata and isinstance(metadata, dict):
        tool_calls = metadata.get("tool_calls")
        if tool_calls and isinstance(tool_calls, list):
            pending_tool_calls = tool_calls

    # --- System Messages ---
    system_messages = []
    if is_dup:
        system_messages.append({
            "role": "user",
            "name": "System",
            "content": (
                "[System] Your response was truncated. This system assumes exactly ONE METADATA envelope "
                "per message. You produced more than one, so generation was stopped early.\n\n"
                "Your FIRST METADATA envelope has been parsed and its tool_calls are being executed "
                "(results above).\n\n"
                "- If this is what you intended, continue normally with the tool results.\n"
                "- If you are certain your task requires two separate METADATA envelopes and cannot be "
                "restructured into one, STOP the tool loop and explain the situation to the user so they "
                "can handle it manually.\n"
                "- Otherwise, try a different approach that fits within a single METADATA envelope."
            ),
            "index_id": message_index_id,
            "timestamp": current_ts,
        })

    return {
        "llm_context_entry": llm_context_entry,
        "chat_history_entry": chat_history_entry,
        "pending_tool_calls": pending_tool_calls,
        "system_messages": system_messages,
    }