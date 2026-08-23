# src/utils/context_exporter.py
# "Copy Invoke Context" 的文本渲染器。
# 输入是 Conductor._assemble_context() 的原始输出（消息 dict 列表），输出是可读纯文本，
# 用于一键导出到剪贴板、粘贴到外部 LLM 平台作为对话上下文。
# 渲染原则：忠实于消息列表本身——不增删消息内容，只加分隔与标注。
# 与 llm_executor._log_payload 的 JSON dump 不同，这里的目标读者是"另一个聊天框"，而非调试日志。

from datetime import datetime


def render_invoke_context_text(messages: list, agent_package: dict, llm_config: dict, session: dict) -> str:
    """
    将组装完成的 invoke context 渲染为可读纯文本。

    reasoning 字段仅当 session 开启 show_native_reasoning 时才会保留在消息上
    （_assemble_context 的历史记录层按此设置剥离），因此这里见到即渲染，无需再读设置。
    """
    agent_id = agent_package.get('agent_id', '?')
    display_name = agent_package.get('display_name', agent_id)
    model_key = llm_config.get('model_key', '?')
    session_title = session.get('title', '?')
    session_id = session.get('session_id', '?')
    exported_at = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S %Z (UTC%z)")

    header_lines = [
        "# ===== Invoke Context Export =====",
        f"# Agent: {display_name} ({agent_id})",
        f"# Model: {model_key}",
        f"# Session: {session_title} ({session_id})",
        f"# Exported at: {exported_at}",
        f"# Messages: {len(messages)}",
        "# ==================================",
    ]

    blocks = []
    for i, msg in enumerate(messages, 1):
        role = str(msg.get('role', '?')).upper()
        name = msg.get('name')
        label = f"[{i}] {role} ({name})" if name else f"[{i}] {role}"

        parts = []
        reasoning = msg.get('reasoning')
        if reasoning:
            parts.append(f"<reasoning>\n{reasoning}\n</reasoning>")
        parts.append(str(msg.get('content', '')))

        blocks.append(f"---------- {label} ----------\n" + "\n\n".join(parts))

    return "\n".join(header_lines) + "\n\n" + "\n\n".join(blocks) + "\n"