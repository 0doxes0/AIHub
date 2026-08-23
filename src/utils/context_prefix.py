# src/utils/context_prefix.py

import json
import re
import os
from pathlib import Path
from datetime import datetime


def parse_lod_from_content(content: str) -> list | None:
    """
    从 summary.md 内容中解析 [LOD:X] 标记，自动生成 lod_map。
    当 Front Matter 中没有显式 lod_map 时作为 fallback。
    共享于 build_context_prefix 和 Conductor._calculate_parent_lod_info。
    """
    matches = re.findall(r'\[LOD:(\d+)\]\s*(.*)', content)
    if not matches:
        return None
    lod_map = []
    for lod_id, label in matches:
        label = label.strip().lstrip('#').strip()
        name = f"LOD{lod_id}: {label}" if label else f"LOD{lod_id}"
        lod_map.append({"id": int(lod_id), "name": name, "description": ""})
    lod_map.sort(key=lambda x: x['id'])
    return lod_map


def build_context_prefix(
    session_manager,
    current_session: dict,
    current_session_settings: dict,
    global_settings: dict,
    active_workspace: str,
    use_envelope: bool = True
) -> list[dict]:
    """
    组装对话 context 的前缀部分：system message + summary + pinned messages。
    不含 model_specific_prompt、agent_instruction、llm_context。
    调用方自行追加 agent prompts（如果需要）和 llm_context 截断部分。
    """
    # ── 1. 读取全局 prompt 文件 ──
    try:
        with open('prompts/system_prompt_global.txt', 'r', encoding='utf-8') as f:
            SYSTEM_PROMPT_GLOBAL = f.read()
    except FileNotFoundError:
        SYSTEM_PROMPT_GLOBAL = ""

    ENVELOPE_SCHEMA = ""
    if use_envelope:
        try:
            with open('prompts/envelope_schema.txt', 'r', encoding='utf-8') as f:
                ENVELOPE_SCHEMA = f.read()
        except FileNotFoundError:
            ENVELOPE_SCHEMA = ""

    # ── 2. Workflow prompt ──
    workflow_id = current_session_settings.get('workflow_id')
    workflow_prompt_content = ""
    if workflow_id:
        workflow_config = session_manager.load_workflow_config(workflow_id)
        if workflow_config:
            context_prompt_id = workflow_config.get('context_prompt_id')
            if context_prompt_id:
                workflow_prompt_content = session_manager.get_prompt_content('workflows', context_prompt_id)

    # ── 3. 层级 LOD 注入（仅 project 模式）──
    hierarchical_context_str = ""
    if active_workspace == 'project':
        session_path = current_session.get('path')
        if session_path:
            try:
                injection_settings = current_session_settings.get('context_injection', {})
                lod_selections = injection_settings.get('parent_lod_selections', {})

                session_full_path = Path(session_manager._get_full_path(session_path)).resolve()

                # 确定停止边界
                stop_at_path = None
                if os.path.isabs(session_path):
                    try:
                        ai_hub_index = session_full_path.parts.index('.ai_hub')
                        stop_at_path = Path(*session_full_path.parts[:ai_hub_index])
                    except ValueError:
                        pass
                else:
                    stop_at_path = Path(session_manager.sessions_dir).resolve() / 'projects'

                parent_contexts = []
                current_path = session_full_path.parent

                while current_path and current_path != stop_at_path.parent and (stop_at_path in current_path.parents or current_path == stop_at_path):
                    path_key = str(current_path).replace('\\', '/')

                    doc_data = session_manager.read_project_file(path_key, file_type='summary')
                    if doc_data:
                        metadata = doc_data.get('metadata') or {}
                        lod_map = metadata.get('lod_map', [])

                        # Front Matter 没有 lod_map 时，从内容中解析 [LOD:X] 标记
                        content_body = doc_data.get('content', '')
                        if not lod_map and content_body:
                            lod_map = parse_lod_from_content(content_body) or []

                        selected_lod_id_str = str(lod_selections.get(path_key, 1))

                        if selected_lod_id_str == '-1':
                            current_path = current_path.parent
                            continue

                        selected_lod_id = int(selected_lod_id_str)

                        pattern = re.compile(rf"##\s*\[LOD:{selected_lod_id}\](.*?)(?=(##\s*\[LOD:|\Z))", re.DOTALL | re.IGNORECASE)
                        match = pattern.search(content_body)

                        lod_content = ""
                        if match:
                            lod_content = match.group(1).strip()
                        else:
                            fallback_pattern = re.compile(r"##\s*\[LOD:0\](.*?)(?=(##\s*\[LOD:|\Z))", re.DOTALL | re.IGNORECASE)
                            fallback_match = fallback_pattern.search(content_body)
                            if fallback_match:
                                lod_content = fallback_match.group(1).strip()

                        if lod_content:
                            parent_contexts.append(f"<Document (summary.md) for {current_path.name}>\n{lod_content}\n</Document for {current_path.name}>")

                    current_path = current_path.parent

                if parent_contexts:
                    hierarchical_context_str = "\n\n".join(reversed(parent_contexts)) + "\n\n"

            except Exception as e:
                print(f"[ContextPrefix] ERROR assembling hierarchical context: {e}")

    # ── 4. 组装 system message ──
    system_content = (
        f"{SYSTEM_PROMPT_GLOBAL}\n\n"
        f"<Context>\n{workflow_prompt_content or ''}\n</Context>\n\n"
        f"{hierarchical_context_str}"
    )

    # 注入 context_manifest
    context_manifest_content = current_session.get('metadata', {}).get('context_manifest', {}).get('content', '')
    if context_manifest_content:
        system_content += f"<Context Manifest>\n{context_manifest_content}\n</Context Manifest>\n\n"

    # 信封格式模板：紧贴 agent instruction 之前（调用方在此之后追加 agent_instruction）
    if ENVELOPE_SCHEMA:
        system_content += f"{ENVELOPE_SCHEMA}\n\n"

    result = [{"role": "system", "content": system_content}]

    # ── 5. Summary ──
    memory_settings = current_session_settings.get('memory', {})
    memory_mode = memory_settings.get('mode', 'private_per_agent')
    # public_shared 模式的 summary 放在 metadata 顶层
    if memory_mode == 'public_shared':
        public_summary = current_session.get('metadata', {}).get('public_shared_summary', '')
        if isinstance(public_summary, dict):
            session_summary_str = json.dumps(public_summary, ensure_ascii=False, indent=2)
        else:
            session_summary_str = str(public_summary)
        if session_summary_str:
            result.append({
                "role": "user",
                "name": "SystemConductor",
                "content": f"<会话总结>\n{session_summary_str}\n</会话总结>"
            })
    # private 模式的 summary 由调用方按 agent 自行注入，这里不处理

    # ── 6. Context Manifest Metadata（在 summary 之后、pinned 之前）──
    ctx_manifest = current_session.get('metadata', {}).get('context_manifest', {})
    if ctx_manifest.get('content') and ctx_manifest.get('injected_at_index', -1) >= 0:
        injected_index = ctx_manifest.get('injected_at_index', -1)
        files_str = ', '.join(ctx_manifest.get('files', [])[:5])
        result.append({
            "role": "user",
            "name": "SystemConductor",
            "content": f"[Context Manifest Metadata] 上次代码注入位置 ID: {injected_index}。注入文件: {files_str}。如需查看或更新项目代码，请参考 Context Manifest 层。"
        })

    # ── 7. Pinned messages ──
    inject_ts = current_session_settings.get('inject_timestamp', False)
    pinned_messages = current_session.get('metadata', {}).get('pinned_messages', [])
    if pinned_messages:
        result.append({"role": "user", "name": "SystemConductor", "content": "<pinned_messages>"})
        for msg in pinned_messages:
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
            result.append(processed_msg)
        result.append({"role": "user", "name": "SystemConductor", "content": "</pinned_messages>"})

    return result
