# src/memory_compressor.py

import json
import re
import uuid
from datetime import datetime, timezone
from gevent.lock import Semaphore
from gevent import spawn

from .utils.template_formatter import robust_format_prompt
from .utils.context_prefix import build_context_prefix


import sys
import os
sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))

from config import LLM_MODELS, resolve_llm_task_config


class MemoryCompressor:
    """
    负责对话上下文的记忆压缩。
    工作流：检查上下文长度 → 创建总结任务 → 派发到后台 LLM → 处理返回结果 → 剪枝。
    """

    def __init__(self, session_manager, socketio, task_queue, global_settings, workspace='roleplay'):
        """
        Args:
            session_manager: 用于读写 session 数据
            socketio: 用于通知前端
            task_queue: conductor_to_background_llm_queue，用于派发总结任务
            global_settings: 全局设置字典（用于获取模型覆盖）
            workspace: 兜底 workspace（handle_result 未收到 workspace 参数时使用）。
                注意：不再持有 conductor 的 agent 缓存引用——该 dict 会被 load_session
                clear+refill，后台任务延迟执行时会看到错误 session 的 agents。
                agents_map 现在由调用方在 spawn 点快照并经 check_and_trigger 传入。
        """
        self.session_manager = session_manager
        self.socketio = socketio
        self.task_queue = task_queue
        self.global_settings = global_settings
        self.workspace = workspace

        # 内部状态
        self.lock = Semaphore(1)
        self.active_job = None
        self.is_summarizing = False

    # ──────────────────────────────────────────────
    # 公共入口
    # ──────────────────────────────────────────────

    def check_and_trigger(self, current_session, current_session_settings, agents_map, workspace):
        """
        检查是否需要压缩。使用锁来防止并发触发。
        agents_map/workspace 由调用方在 spawn 点快照传入（不得传 conductor 中央缓存的
        引用——它会被 load_session clear+refill 污染）。
        """
        memory_settings = current_session_settings.get('memory', {})
        max_context = memory_settings.get('max_context', 60)
        mode = memory_settings.get('mode', 'private_per_agent')

        if mode == 'disabled':
            return

        if len(current_session['llm_context']) > max_context:
            if not self.lock.acquire(blocking=False):
                print(f"[Memory][THROTTLED] 拒绝触发新的记忆压缩，因为已有任务正在进行中.")
                return

            print(f"[Memory] 上下文长度 {len(current_session['llm_context'])} 超出阈值 {max_context}，触发记忆压缩")
            self._execute(current_session, current_session_settings, agents_map, workspace)

    def force_summarize(self, current_session, current_session_settings, agents_map, workspace):
        """
        手动强制触发一次记忆压缩。
        """
        if not self.lock.acquire(blocking=False):
            self.socketio.emit('notification', {'message': 'A summarization job is already in progress.'})
            return

        memory_settings = current_session_settings.get('memory', {})
        keep_context = memory_settings.get('keep_context', 1)

        print(f"[Memory] 收到手动触发总结请求，保留 {keep_context} 条消息.")
        self.socketio.emit('notification', {'message': f'Manual summarization triggered (keep {keep_context})...'})
        self._execute(current_session, current_session_settings, agents_map, workspace, force_prune_to=keep_context)

    def handle_result(self, result: dict, current_session, workspace: str = None):
        """
        处理后台 LLM 返回的总结结果。
        workspace 由 conductor 的 _resolve_target_session 提供；缺失时退回 job 快照或 init 兜底值。
        """
        metadata = result.get('summary_metadata', {})
        job_id = metadata.get('job_id')
        agent_id = result.get('agent_id')
        summary_type = metadata.get('summary_type', 'unknown')

        # 诊断日志
        diag_dir = "logs/memory_diagnostics"
        import os
        os.makedirs(diag_dir, exist_ok=True)
        diag_file = os.path.join(diag_dir, f"{job_id}.log")

        def log_diag(msg):
            with open(diag_file, 'a', encoding='utf-8') as f:
                f.write(f"[{datetime.now().isoformat()}] {msg}\n")

        log_diag(f">>> 收到任务回调 | Agent: {agent_id} | Type: {summary_type}")

        if not self.active_job or self.active_job['job_id'] != job_id:
            log_diag(f"!!! 忽略回调: Job ID 不匹配或作业已不存在.")
            return

        job = self.active_job
        log_diag(f"当前账本状态: tasks_outstanding = {job['tasks_outstanding']}")

        try:
            # 解析响应
            parsed_data = self._parse_summary_response(result['content'], task_label=f"summary_{summary_type}")
            parsed_response = parsed_data.get("metadata_json")

            if not parsed_response:
                log_diag("!!! 解析失败: 无法从响应中提取 JSON.")
                raise ValueError("无法从响应中解析出有效的总结 JSON 数据.")

            if "version" in parsed_response:
                summary_output_obj = parsed_response
            else:
                summary_output_obj = parsed_response.get("output")

            if not isinstance(summary_output_obj, dict):
                log_diag(f"!!! JSON结构错误. Method: {parsed_data['parsing_method']}")
                raise ValueError("解析出的JSON结构不正确.")

            # --- 结果应用 ---
            is_public_task = (agent_id == 'SYSTEM_SHARED_SUMMARY')

            if 'incremental' in summary_type:
                if is_public_task:
                    old_summary_str = current_session['metadata'].get('public_shared_summary', '')
                else:
                    old_summary_str = current_session['metadata']['agent_data'][agent_id].get('session_summary', '')

                new_increment_str = json.dumps(summary_output_obj, indent=2, ensure_ascii=False)
                updated_summary_str = (old_summary_str + "\n\n" + new_increment_str).strip()
            else:  # consolidation
                updated_summary_str = json.dumps(summary_output_obj, indent=2, ensure_ascii=False)

            if is_public_task:
                current_session['metadata']['public_shared_summary'] = updated_summary_str
            else:
                current_session['metadata']['agent_data'][agent_id]['session_summary'] = updated_summary_str

            log_diag(f"已应用【{summary_type}】结果.")

            # --- 任务链决策点 (触发整合) ---
            if 'incremental' in summary_type:
                memory_settings = current_session.get('settings', {}).get('memory', {})
                consolidation_threshold = memory_settings.get('consolidation_threshold', 4)
                target_version = metadata.get('target_version', 0.0)

                minor_version_num = int(round((target_version - int(target_version)) * 10))
                log_diag(f"版本检查: target_version={target_version}, minor_num={minor_version_num}, threshold={consolidation_threshold}")

                if minor_version_num >= consolidation_threshold:
                    log_diag(f"!!! 触发整合逻辑 | 账本 tasks_outstanding +1")
                    job['tasks_outstanding'] += 1

                    next_major_version = float(int(target_version) + 1)
                    mode_prefix = 'public' if is_public_task else 'private'
                    template_path = f'prompts/memory/{mode_prefix}_consolidate.txt'
                    prompt_vars = {
                        'full_fragmented_summary_json_string': updated_summary_str,
                        'new_major_version': f"{next_major_version:.1f}"
                    }
                    final_prompt = robust_format_prompt(template_path, prompt_vars)

                    task_context = [{"role": "user", "content": final_prompt}]

                    if is_public_task:
                        consolidation_config = job.get('shared_llm_config')
                    else:
                        consolidation_config = job.get('agent_llm_configs', {}).get(agent_id)

                    if not consolidation_config:
                        raise RuntimeError(
                            f"Missing LLM configuration snapshot for {agent_id} consolidation."
                        )

                    consolidation_task = {
                        'task_type': 'summarize',
                        'context': task_context,
                        'model_key': consolidation_config['model_key'],
                        'model': consolidation_config['model'],
                        'temperature': consolidation_config['temperature'],
                        'max_tokens': consolidation_config['max_tokens'],
                        'reasoning_params': consolidation_config['reasoning_params'],
                        'agent_id': agent_id,
                        'summary_metadata': {
                            'job_id': job_id,
                            'summary_type': f'{mode_prefix}_consolidation'
                        },
                        'original_context_for_retry': task_context,
                        'session_id': current_session['session_id'],
                        'workspace': workspace or job.get('workspace'),
                        'path': current_session.get('path')
                    }
                    self.task_queue.put(consolidation_task)
                    log_diag(f"整合任务已派发 -> v{next_major_version:.1f}")

            # --- 最终提交决策点 ---
            job['tasks_outstanding'] -= 1
            log_diag(f"任务处理完成，账本递减. 剩余 tasks_outstanding: {job['tasks_outstanding']}")

            if job['tasks_outstanding'] == 0:
                log_diag(">>> 账本归零，执行原子提交.")
                prune_count = job['prune_count']

                if prune_count > 0 and len(current_session['llm_context']) >= prune_count:
                    last_msg = current_session['llm_context'][prune_count - 1]
                    current_session['metadata']['last_summarized_index'] = last_msg.get('index_id')

                if prune_count > 0:
                    # 物化等待钉住的消息：从被prune的chunk中取出在pending队列中的消息，
                    # 加入 pinned_messages。消息已从 llm_context prune 掉，无需再移除。
                    pending = current_session['metadata'].get('pending_pinned_index_ids', [])
                    if pending:
                        pruned_chunk = current_session['llm_context'][:prune_count]
                        pinned = current_session['metadata'].get('pinned_messages', [])
                        materialized = []
                        for msg in pruned_chunk:
                            idx = msg.get('index_id')
                            if idx in pending:
                                pinned.append({
                                    "role": msg["role"],
                                    "name": msg.get("name", "User"),
                                    "content": msg["content"],
                                    "index_id": idx
                                })
                                materialized.append(idx)
                        if materialized:
                            current_session['metadata']['pinned_messages'] = pinned
                            remaining = [i for i in pending if i not in set(materialized)]
                            current_session['metadata']['pending_pinned_index_ids'] = remaining
                            print(f"[Memory] 物化了 {len(materialized)} 条等待钉住的消息: {materialized}")
                    
                    current_session['llm_context'] = current_session['llm_context'][prune_count:]

                effective_workspace = workspace or job.get('workspace') or self.workspace
                print(f"[Memory] 保存会话 | workspace={effective_workspace} | session_id={current_session.get('session_id')} | path={current_session.get('path')}", flush=True)
                self.session_manager.save_session(current_session, workspace=effective_workspace)
                response_data = current_session.copy()
                response_data['chat_history'] = current_session.get('chat_history', [])
                response_data.pop('llm_context', None)
                self.socketio.emit('session_updated', response_data)
                self.active_job = None
                if self.lock.locked():
                    self.lock.release()
                self.is_summarizing = False
                self.socketio.emit('summarization_state_changed', {
                    'is_summarizing': False,
                    'session_id': current_session['session_id'],
                    'session_title': current_session.get('title', current_session['session_id'])
                })
                

        except Exception as e:
            error_message = f"作业 {job_id}: 角色 {agent_id} 的总结任务处理失败: {e}"
            log_diag(f"!!! 捕获到异常: {type(e).__name__}: {e}")
            print(f"[Memory][FATAL] {error_message}")

            retry_count = metadata.get('retry_count', 0)

            if retry_count < 1:
                log_diag(f"尝试发起重试 (retry_count: {retry_count})")
                original_context = result.get('original_context_for_retry')
                if original_context:
                    metadata['retry_count'] = retry_count + 1
                    # 构建错误反馈消息：告诉 LLM 上次输出哪里解析失败了
                    parse_feedback = self._build_retry_feedback(result, e)
                    retry_context = list(original_context)  # 浅拷贝，不污染 job 中的原始 context
                    retry_context.append({
                        "role": "user",
                        "content": parse_feedback
                    })
                    retry_task = {
                        'task_type': 'summarize',
                        'context': retry_context,
                        'model_key': result.get('model_key'),
                        'agent_id': agent_id,
                        'summary_metadata': metadata,
                        'original_context_for_retry': original_context,
                        'session_id': result.get('session_id')
                    }
                    self.task_queue.put(retry_task)
                    return

            # 重试也失败，强制释放锁
            log_diag(f"作业 {job_id} 彻底失败，强制释放锁以恢复系统.")
            self.active_job = None
            if self.lock.locked():
                self.lock.release()
            self.is_summarizing = False
            self.socketio.emit('summarization_state_changed', {'is_summarizing': False})
            self.socketio.emit('system_error', {'message': error_message, 'sound': 'error'})

    def reset_state(self, reason=""):
        """强制重置 Memory Compressor 状态。由 Conductor 在后台 Executor 出错时调用。"""
        print(f"[Memory] 收到重置信号，强制清理状态。原因: {reason}", flush=True)
        self.active_job = None
        if self.lock.locked():
            self.lock.release()
        self.is_summarizing = False
        self.socketio.emit('summarization_state_changed', {'is_summarizing': False})

    # ──────────────────────────────────────────────
    # 内部方法
    # ──────────────────────────────────────────────

    @staticmethod
    def _build_retry_feedback(result: dict, error: Exception) -> str:
        """从失败的 summary 响应中提取 JSON 解析错误信息，构造反馈消息。
        尝试重新解析 raw response 以获取精确的错误位置（行号、列号、上下文片段），
        如果无法获取则回退到通用提示。反馈消息会追加到 retry 任务的 context 末尾，
        告知 LLM 上次输出哪里出了问题，降低重试时再次失败的概率。
        """
        raw_content = result.get('content', '')

        # 尝试复现 _parse_summary_response 的 JSON 解析过程，获取精确错误位置
        error_detail = ""
        try:
            json_block_match = re.search(r'```json\n(.*?)\n```', raw_content, re.DOTALL)
            if json_block_match:
                json_str = json_block_match.group(1)
                json.loads(json_str)
            else:
                json.loads(raw_content)
        except json.JSONDecodeError as je:
            pos = je.pos
            start = max(0, pos - 150)
            end = min(len(raw_content), pos + 150)
            snippet = raw_content[start:end]
            error_detail = (
                f"具体错误: {je.msg}\n"
                f"位置: 第 {je.lineno} 行，第 {je.colno} 列 (字符偏移 {je.pos})\n"
                f"错误附近的内容:\n```\n{snippet}\n```\n\n"
                f"常见原因: JSON 字符串内部出现了未转义的双引号 (\")。"
                f"如果你需要在 JSON 字符串值中保留双引号，必须用反斜杠转义: \\\"\n"
            )
        except Exception:
            pass

        if not error_detail:
            error_detail = (
                f"解析错误: {str(error)}\n"
                f"请确保输出严格符合 JSON 格式，特别注意字符串内的双引号必须转义 (\\\")。\n"
            )

        return (
            f"[System] 你上一次的 JSON 输出无法被解析。请重新生成，修正以下问题：\n\n"
            f"{error_detail}\n"
            f"请只在 ```json ... ``` 代码块中输出合法 JSON。"
        )

    def _execute(self, current_session, current_session_settings, agents_map, workspace, force_prune_to=None):
        """
        决策中心：根据 memory.mode 决定调用私有或公共总结任务创建器。
        agents_map/workspace 快照进 job，供 handle_result 的整合链使用。
        """
        self.is_summarizing = True
        print(f"[Memory] _execute 触发 | workspace={workspace} | session_id={current_session.get('session_id')}", flush=True)
        self.socketio.emit('summarization_state_changed', {'is_summarizing': True})

        try:
            memory_settings = current_session_settings.get('memory', {})
            keep_context = memory_settings.get('keep_context', 15)
            mode = memory_settings.get('mode', 'private_per_agent')

            if force_prune_to is not None:
                keep_context = force_prune_to

            prune_count = len(current_session['llm_context']) - keep_context
            if prune_count <= 0:
                print("[Memory] 计算后无需剪枝，中止压缩任务.")
                if self.lock.locked():
                    self.lock.release()
                self.is_summarizing = False
                self.socketio.emit('summarization_state_changed', {'is_summarizing': False})
                return

            chunk_to_summarize = current_session['llm_context'][:prune_count]

            if chunk_to_summarize:
                last_summarized_msg = chunk_to_summarize[-1]
                current_session['metadata']['last_summarized_index'] = last_summarized_msg.get('index_id')
                print(f"[Memory] Marked last_summarized_index as: {current_session['metadata']['last_summarized_index']}")

            job_id = f"memjob-{datetime.now(timezone.utc).strftime('%H%M%S')}-{uuid.uuid4().hex[:4]}"
            self.active_job = {
                "job_id": job_id,
                "prune_count": prune_count,
                "tasks_outstanding": 0,
                "agents_map": agents_map,
                "workspace": workspace,
                "shared_llm_config": None,
                "agent_llm_configs": {},
            }

            if mode == 'public_shared':
                self._create_public_task(job_id, chunk_to_summarize, current_session, current_session_settings, agents_map, workspace)
            else:
                self._create_private_tasks(job_id, chunk_to_summarize, current_session, current_session_settings, agents_map, workspace)

        finally:
            if self.active_job and self.active_job['tasks_outstanding'] == 0:
                print("[Memory] 未能为任何角色创建任务，中止作业.")
                self.active_job = None
                if self.lock.locked():
                    self.lock.release()
                self.is_summarizing = False
                self.socketio.emit('summarization_state_changed', {'is_summarizing': False})

    def _create_public_task(self, job_id, chunk_to_summarize, current_session, current_session_settings, agents_map, workspace):
        """为 public_shared 模式创建一个单一的、全局的总结任务。
        复用对话角色 context 前缀以实现缓存命中。
        从 chunk_to_summarize 中找最后发言的 agent，使用其 prompts 组装前缀。
        """
        print(f"[Memory] 作业 {job_id}: 创建公共共享总结任务")
        try:
            # ── 1. 计算版本号 ──
            current_summary_str = current_session['metadata'].get('public_shared_summary', '')

            current_version = 0.0
            if current_summary_str:
                version_matches = re.findall(r'"version":\s*"([\d.]+)"', current_summary_str)
                if version_matches:
                    try:
                        current_version = float(version_matches[-1])
                    except (ValueError, IndexError):
                        pass

            minor_version_num = int(round((current_version - int(current_version)) * 10))
            next_version = float(int(current_version)) + (minor_version_num + 1) / 10.0

            # ── 2. 按 profile 的 summarizer_priority 选择总结者 ──
            # 候选池：完整 llm_context 中发过言的 assistant（非截断后的 chunk），
            # 按 recency 排序（最近发言在前），过滤不在 agents_map 中的（无法 resolve config）。
            # 优先级取自 global_settings.llm_profiles 各 profile 的 summarizer_priority
            # （0/缺失 = 不参与优选）。全部候选 unranked 时退化为最后发言者（旧行为）。
            candidate_ids = []
            for msg in reversed(current_session['llm_context']):
                if msg.get('role') == 'assistant':
                    aid = msg.get('name')
                    if aid and aid in agents_map and aid not in candidate_ids:
                        candidate_ids.append(aid)

            profiles_registry = self.global_settings.get('llm_profiles', {})

            def _summarizer_rank(agent_id):
                profile_name = agents_map[agent_id].get('config', {}).get('llm_profile', '')
                profile_entry = profiles_registry.get(profile_name, {})
                if not isinstance(profile_entry, dict):
                    return 0
                return profile_entry.get('summarizer_priority', 0) or 0

            last_agent_id = None
            if candidate_ids:
                best_rank = max(_summarizer_rank(aid) for aid in candidate_ids)
                if best_rank > 0:
                    # candidate_ids 已按 recency 排序，同 rank 平局天然取最近发言者
                    last_agent_id = next(aid for aid in candidate_ids if _summarizer_rank(aid) == best_rank)
                else:
                    last_agent_id = candidate_ids[0]
                print(f"[Memory] 总结者选择: {last_agent_id} "
                      f"(profile={agents_map[last_agent_id].get('config', {}).get('llm_profile', '')}, "
                      f"priority={_summarizer_rank(last_agent_id)}) | 候选: {candidate_ids}")

            # ── 3. 组装缓存前缀：共用层 + llm_context[:prune_count] ──
            use_envelope = agents_map.get(last_agent_id, {}).get('config', {}).get('envelope', True) if last_agent_id else True
            prefix = build_context_prefix(
                self.session_manager, current_session, current_session_settings,
                self.global_settings, workspace,
                use_envelope=use_envelope
            )
            # llm_context 截断到 prune_count，注入 ID 后缀与 conductor._assemble_context 一致
            inject_ts = current_session_settings.get('inject_timestamp', False)
            for msg in chunk_to_summarize:
                processed_msg = msg.copy()
                content = msg.get('content', '')
                idx = msg.get('index_id', '?')
                ts_suffix = f"({msg['timestamp']})" if inject_ts and 'timestamp' in msg else ""
                meta_suffix = f"(ID: {idx}){ts_suffix}"
                if content.startswith('['):
                    bracket_end = content.find(']: ')
                    if bracket_end != -1:
                        name_part = content[:bracket_end+1]
                        body_part = content[bracket_end+1:]
                        processed_msg['content'] = f"{name_part}{meta_suffix}{body_part}"
                    else:
                        processed_msg['content'] = f"{meta_suffix} {content}"
                else:
                    processed_msg['content'] = f"{meta_suffix} {content}"
                prefix.append(processed_msg)

            # ── 4. 注入全局 model_specific_prompt（与 conductor._assemble_context 一致）──
            if not last_agent_id:
                print("[Memory] No agent found in recent context. Skipping public summary task.")
                return  # cleaned up by _execute's finally block
            last_agent_config = agents_map.get(last_agent_id, {}).get('config', {})
            summary_llm_config = resolve_llm_task_config(
                self.global_settings,
                last_agent_config,
            )
            model_key = summary_llm_config['model_key']
            model_info = LLM_MODELS[model_key]
            global_model_specific = model_info.get("model_specific_prompt", "")
            if global_model_specific and prefix and prefix[0]['role'] == 'system':
                sys_content = prefix[0]['content']
                context_tag_pos = sys_content.find('<Context>')
                if context_tag_pos != -1:
                    sys_content = (
                        sys_content[:context_tag_pos]
                        + f"{global_model_specific}\n\n"
                        + sys_content[context_tag_pos:]
                    )
                else:
                    sys_content += f"\n\n{global_model_specific}"
                prefix[0]['content'] = sys_content

            # ── 5. 拼 agent prompts ──

            if last_agent_id and last_agent_id in agents_map:
                agent_config = agents_map[last_agent_id].get('config', {})
                persona_id = agent_config.get('persona_id')
                role_id = agent_config.get('role_id')
                schema_id = agent_config.get('schema_id')
                if persona_id and role_id and schema_id:
                    persona_content = self.session_manager.get_prompt_content('agents/personas', persona_id)
                    role_content = self.session_manager.get_prompt_content('agents/roles', role_id)
                    schema_content = self.session_manager.get_prompt_content('agents/schemas', schema_id)
                    agent_display_name = agents_map[last_agent_id].get('name', last_agent_id)
                    # 与 conductor 保持一致的仅限基座（build_context_prefix），基座一个字符都不能错以利用缓存。
                    # 此处 agent_instruction 属于动态注入层，仅包含 summarizer 任务所需内容，不注入工具 prompt。
                    agent_model_prompts = agent_config.get('model_specific_prompt')
                    agent_model_extra = ""
                    if isinstance(agent_model_prompts, dict) and model_key in agent_model_prompts:
                        agent_model_extra = agent_model_prompts[model_key]

                    agent_instruction = (
                        f"*** 你的角色设定 ***\n 注意下面不是目前对话历史的一部分而是系统自动注入的\n 最后一个时间戳消息才是对话历史, 你永远只应该回应最后一个消息 \n"
                        f"你现在的身份是: {agent_display_name}\n"
                        f"<你的角色设定>:\n{persona_content}\n</你的角色设定>\n"
                        f"<你的任务>:\n{role_content}\n</你的任务>\n"
                        f"<你的回应格式要求>:\n{schema_content}\n</你的回应格式要求>\n"
                        + (f"{agent_model_extra}\n" if agent_model_extra else "")
                        + f"*** 你的角色设定结束 ***"
                    )
                    # 跟随 place_in_system 决定 agent_instruction 位置
                    active_agent_ids = current_session['metadata'].get('active_agent_ids', [])
                    is_single_agent = len(active_agent_ids) <= 1
                    prompt_position = current_session_settings.get('agent_prompt_position', 'auto')
                    place_in_system = (
                        prompt_position == 'top' or
                        (prompt_position == 'auto' and is_single_agent)
                    )
                    if place_in_system:
                        prefix[0]['content'] += f"{agent_instruction}\n\n"
                    else:
                        prefix.append({"role": "user", "name": "SystemConductor", "content": agent_instruction})

            # ── 4. 追加总结 instruction ──
            template_path = 'prompts/memory/incremental_v2.txt'
            final_prompt = robust_format_prompt(template_path, {'next_version': f"{next_version:.1f}"})
            prefix.append({"role": "user", "content": final_prompt})

            # ── 5. 使用此前解析的完整调用配置 ──
            task = {
                'task_type': 'summarize',
                'context': prefix,
                'model_key': summary_llm_config['model_key'],
                'model': summary_llm_config['model'],
                'temperature': summary_llm_config['temperature'],
                'max_tokens': summary_llm_config['max_tokens'],
                'reasoning_params': summary_llm_config['reasoning_params'],
                'agent_id': 'SYSTEM_SHARED_SUMMARY',
                'session_id': current_session['session_id'],
                'workspace': workspace,
                'path': current_session.get('path'),
                'summary_metadata': {
                    'job_id': job_id,
                    'summary_type': 'public_incremental',
                    'target_version': next_version,
                    'summarizer_agent_id': last_agent_id
                },
                'original_context_for_retry': prefix,
            }
            self.task_queue.put(task)
            self.active_job['tasks_outstanding'] = 1
            self.active_job['shared_llm_config'] = summary_llm_config
        except Exception as e:
            print(f"[Memory] 致命错误: 准备公共总结任务时发生未知错误: {e}. 中止作业.")

    def _create_private_tasks(self, job_id, chunk_to_summarize, current_session, current_session_settings, agents_map, workspace):
        """为 private_per_agent 模式中涉及的每个角色创建独立的总结任务。
        复用对话角色 context 前缀以实现缓存命中。
        每个 agent 的总结任务使用该 agent 自己的 prompts 组装前缀。
        """
        print(f"[Memory] 作业 {job_id}: 创建私有角色总结任务")
        # per-agent 总结：每个在截断区块中发过言的 agent 各自总结。
        # 这里用 chunk_to_summarize 是正确的——只需要总结涉及到的 agent。
        involved_agent_ids = set(
            msg['name'] for msg in chunk_to_summarize if msg.get('role') == 'assistant'
        )
        if not involved_agent_ids:
            print("[Memory] 待总结的区块中没有角色发言，无需压缩.")
            return

        print(f"[Memory] 作业 {job_id}, 涉及角色: {involved_agent_ids}")

        global_override_enabled = self.global_settings.get('global_llm_override', {}).get('enabled', False)
        global_override_model = self.global_settings.get('global_llm_override', {}).get('model')

        for agent_id in involved_agent_ids:
            try:
                agent_json = agents_map.get(agent_id)
                if not agent_json:
                    print(f"[Memory] 警告: 在会话缓存中找不到 agent '{agent_id}' 的数据，跳过其总结任务.")
                    continue

                # ── 1. 计算版本号 ──
                current_summary_str = (
                    current_session['metadata']['agent_data']
                    .get(agent_id, {})
                    .get('session_summary', '')
                )

                current_version = 0.0
                if current_summary_str:
                    version_matches = re.findall(r'"version":\s*"([\d.]+)"', current_summary_str)
                    if version_matches:
                        try:
                            current_version = float(version_matches[-1])
                        except (ValueError, IndexError):
                            pass

                minor_version_num = int(round((current_version - int(current_version)) * 10))
                next_version = float(int(current_version)) + (minor_version_num + 1) / 10.0

                # ── 2. 组装缓存前缀：共用层 + llm_context[:prune_count] ──
                use_envelope = agent_json.get('config', {}).get('envelope', True)
                prefix = build_context_prefix(
                    self.session_manager, current_session, current_session_settings,
                    self.global_settings, workspace,
                    use_envelope=use_envelope
                )
                # llm_context 截断到 prune_count，注入 ID 后缀与 conductor._assemble_context 一致
                inject_ts = current_session_settings.get('inject_timestamp', False)
                for msg in chunk_to_summarize:
                    processed_msg = msg.copy()
                    content = msg.get('content', '')
                    idx = msg.get('index_id', '?')
                    ts_suffix = f"({msg['timestamp']})" if inject_ts and 'timestamp' in msg else ""
                    meta_suffix = f"(ID: {idx}){ts_suffix}"
                    if content.startswith('['):
                        bracket_end = content.find(']: ')
                        if bracket_end != -1:
                            name_part = content[:bracket_end+1]
                            body_part = content[bracket_end+1:]
                            processed_msg['content'] = f"{name_part}{meta_suffix}{body_part}"
                        else:
                            processed_msg['content'] = f"{meta_suffix} {content}"
                    else:
                        processed_msg['content'] = f"{meta_suffix} {content}"
                    prefix.append(processed_msg)

                # ── 3. 注入全局 model_specific_prompt（与 conductor._assemble_context 一致）──
                agent_config = agent_json.get('config', {})
                summary_llm_config = resolve_llm_task_config(
                    self.global_settings,
                    agent_config,
                )
                model_key = summary_llm_config['model_key']
                model_info = LLM_MODELS[model_key]
                global_model_specific = model_info.get("model_specific_prompt", "")
                if global_model_specific and prefix and prefix[0]['role'] == 'system':
                    sys_content = prefix[0]['content']
                    context_tag_pos = sys_content.find('<Context>')
                    if context_tag_pos != -1:
                        sys_content = (
                            sys_content[:context_tag_pos]
                            + f"{global_model_specific}\n\n"
                            + sys_content[context_tag_pos:]
                        )
                    else:
                        sys_content += f"\n\n{global_model_specific}"
                    prefix[0]['content'] = sys_content

                # ── 4. 拼该 agent 的 prompts ──
                # 缓存一致性关键：agent_instruction 必须与 conductor._assemble_context 完全一致。
                # 包括引导语、model_specific_prompt（agent 级别）、换行符顺序、放置位置。
                # 不一致会导致 system message 内容不同，缓存命中失败。
                agent_config = agent_json.get('config', {})
                persona_id = agent_config.get('persona_id')
                role_id = agent_config.get('role_id')
                schema_id = agent_config.get('schema_id')
                if persona_id and role_id and schema_id:
                    persona_content = self.session_manager.get_prompt_content('agents/personas', persona_id)
                    role_content = self.session_manager.get_prompt_content('agents/roles', role_id)
                    schema_content = self.session_manager.get_prompt_content('agents/schemas', schema_id)
                    agent_display_name = agent_json.get('name', agent_id)
                    # 动态注入层：仅包含 summarizer 任务所需内容，不注入工具 prompt
                    agent_model_prompts = agent_config.get('model_specific_prompt')
                    agent_model_extra = ""
                    if isinstance(agent_model_prompts, dict) and model_key in agent_model_prompts:
                        agent_model_extra = agent_model_prompts[model_key]

                    agent_instruction = (
                        f"*** 你的角色设定 ***\n 注意下面不是目前对话历史的一部分而是系统自动注入的\n 最后一个时间戳消息才是对话历史, 你永远只应该回应最后一个消息 \n"
                        f"你现在的身份是: {agent_display_name}\n"
                        f"<你的角色设定>:\n{persona_content}\n</你的角色设定>\n"
                        f"<你的任务>:\n{role_content}\n</你的任务>\n"
                        f"<你的回应格式要求>:\n{schema_content}\n</你的回应格式要求>\n"
                        + (f"{agent_model_extra}\n" if agent_model_extra else "")
                        + f"*** 你的角色设定结束 ***"
                    )
                    # 跟随 place_in_system 决定 agent_instruction 位置
                    active_agent_ids = current_session['metadata'].get('active_agent_ids', [])
                    is_single_agent = len(active_agent_ids) <= 1
                    prompt_position = current_session_settings.get('agent_prompt_position', 'auto')
                    place_in_system = (
                        prompt_position == 'top' or
                        (prompt_position == 'auto' and is_single_agent)
                    )
                    if place_in_system:
                        prefix[0]['content'] += f"{agent_instruction}\n\n"
                    else:
                        prefix.append({"role": "user", "name": "SystemConductor", "content": agent_instruction})

                # ── 4. 追加总结 instruction ──
                template_path = 'prompts/memory/incremental_v2.txt'
                final_prompt = robust_format_prompt(template_path, {'next_version': f"{next_version:.1f}"})
                prefix.append({"role": "user", "content": final_prompt})

                # ── 5. 使用此前解析的完整调用配置 ──
                task = {
                    'task_type': 'summarize',
                    'context': prefix,
                    'model_key': summary_llm_config['model_key'],
                    'model': summary_llm_config['model'],
                    'temperature': summary_llm_config['temperature'],
                    'max_tokens': summary_llm_config['max_tokens'],
                    'reasoning_params': summary_llm_config['reasoning_params'],
                    'agent_id': agent_id,
                    'session_id': current_session['session_id'],
                    'workspace': workspace,
                    'path': current_session.get('path'),
                    'summary_metadata': {
                        'job_id': job_id,
                        'summary_type': 'private_incremental',
                        'target_version': next_version
                    },
                    'original_context_for_retry': prefix,
                }

                print(f"[Memory] 作业 {job_id}: 为 {agent_json.get('name', agent_id)} 打包增量任务 (目标 v{next_version:.1f}).")
                self.task_queue.put(task)
                self.active_job['tasks_outstanding'] += 1
                self.active_job['agent_llm_configs'][agent_id] = summary_llm_config

            except Exception as e:
                print(f"[Memory] 致命错误: 为 agent '{agent_id}' 准备私有总结任务时发生未知错误: {e}.")

    @staticmethod
    def _parse_summary_response(raw_response: str, task_label: str = "summary") -> dict:
        """
        解析总结任务的 LLM 响应。
        主要处理 legacy JSON 格式（总结任务不使用信封协议）。
        """
        import os as _os

        log_dir = "logs/raw_llm_responses"
        _os.makedirs(log_dir, exist_ok=True)
        timestamp = datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S_%f')
        log_file_path = _os.path.join(log_dir, f"{timestamp}_{task_label}.log")
        try:
            with open(log_file_path, 'w', encoding='utf-8') as f:
                f.write(f"--- Raw LLM Response ({task_label}) ---\n{raw_response}")
        except Exception as e:
            print(f"[Parser] CRITICAL: Failed to write raw LLM log: {e}")

        parsed_data = {
            "cognition_content": None,
            "metadata_json": None,
            "speech_content": None,
            "parsing_method": "plaintext_fallback"
        }

        # 尝试 JSON 解析
        try:
            json_block_match = re.search(r'```json\n(.*?)\n```', raw_response, re.DOTALL)
            json_to_parse = json_block_match.group(1).strip() if json_block_match else raw_response
            full_json = json.loads(json_to_parse)

            parsed_data["parsing_method"] = "legacy_json"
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

        except (json.JSONDecodeError, ValueError, AttributeError):
            parsed_data["speech_content"] = raw_response
            return parsed_data
