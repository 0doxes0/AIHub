# src/utils/tool_prompt.py
# 工具 prompt 生成器。从注册表和 prompt 文件组装 agent 的工具教学块。
# 由 conductor._assemble_context() 和 memory_compressor 调用。

import os
import json

# 注册表缓存（进程生命周期内不变）
_REGISTRY = None
_REGISTRY_PATH = os.path.join('blueprints', 'tools', 'registry.json')
_TOOLS_PROMPT_DIR = os.path.join('prompts', 'tools')


def _load_registry() -> dict:
    """加载工具注册表。带缓存。"""
    global _REGISTRY
    if _REGISTRY is None:
        try:
            with open(_REGISTRY_PATH, 'r', encoding='utf-8') as f:
                _REGISTRY = json.load(f)
        except (FileNotFoundError, json.JSONDecodeError) as e:
            print(f"[ToolPrompt] WARNING: Failed to load registry: {e}")
            _REGISTRY = {"tools": {}}
    return _REGISTRY


def _read_tool_prompt(tool_name: str) -> str:
    """读取单个工具的 prompt guide 文件。"""
    filepath = os.path.join(_TOOLS_PROMPT_DIR, f"{tool_name}.txt")
    try:
        with open(filepath, 'r', encoding='utf-8') as f:
            return f.read().strip()
    except FileNotFoundError:
        print(f"[ToolPrompt] WARNING: No prompt file for tool '{tool_name}' at {filepath}")
        return ""


def _read_metadata_format(use_envelope: bool) -> str:
    """读取 METADATA 格式教学文件。"""
    filename = "_metadata_format_envelope.txt" if use_envelope else "_metadata_format_plain.txt"
    filepath = os.path.join(_TOOLS_PROMPT_DIR, filename)
    try:
        with open(filepath, 'r', encoding='utf-8') as f:
            return f.read().strip()
    except FileNotFoundError:
        print(f"[ToolPrompt] WARNING: Missing metadata format file: {filepath}")
        return ""


def generate_tool_prompt(agent_tools: list, use_envelope: bool = True) -> str:
    """为 agent 生成完整的工具教学块。

    Args:
        agent_tools: agent 可用的工具名列表（来自 agent.json 的 "tools" 字段）
        use_envelope: 该 agent 是否使用信封格式（决定 METADATA 教学版本）

    Returns:
        格式化的工具 prompt 文本。如果 agent_tools 为空，返回空字符串。
    """
    if not agent_tools:
        return ""

    registry = _load_registry()
    registered_tools = registry.get("tools", {})

    # 1. METADATA 格式教学
    metadata_format = _read_metadata_format(use_envelope)

    # 2. 按列表顺序加载每个工具的 guide
    tool_guides = []
    for tool_name in agent_tools:
        # 验证工具是否在注册表中（防御性检查）
        if tool_name not in registered_tools:
            print(f"[ToolPrompt] WARNING: Tool '{tool_name}' not in registry, skipping prompt injection")
            continue
        guide = _read_tool_prompt(tool_name)
        if guide:
            tool_guides.append(guide)

    if not tool_guides:
        return ""

    # 3. 组装
    parts = []
    if metadata_format:
        parts.append(metadata_format)
        parts.append("")
    parts.append("# Available tools (use ONLY these):")
    parts.append("")
    parts.append("You may call multiple tools in one METADATA.")
    parts.append("")
    parts.extend(tool_guides)

    return "\n".join(parts)


def get_registered_tool_names() -> list:
    """返回注册表中所有工具名。用于验证和调试。"""
    registry = _load_registry()
    return list(registry.get("tools", {}).keys())