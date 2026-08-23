"""
信封协议 (Envelope Protocol) 的共享 regex 组件。

所有信封标签的括号匹配规则定义在此处。格式变更时只需修改本文件。
使用方：
  - src/conductor.py (_parse_llm_output): 完整块匹配 + 兜底检测
  - src/executors/llm_executor.py (_process_stream): 流式熔断检测
"""

# ── 括号原语 ──
# 支持的信封括号风格：[[...]] / [[[...]]] / <...> / <<...>> / <<<...>>> / :::...:::
BRACKET_OPEN = r'(?:\[{2,3}|<{1,3}|:{3})'
# >+ 而非 >{1,3}：模型偶尔多写括号（如 <<</METADATA>>>>>），容忍之
BRACKET_CLOSE = r'(?:\]{2,3}|>+|:{3})'

# ── METADATA 信封 ──
# 开始标签（严格版，不含斜杠）——用于 FenceTracker 流式计数
# FenceTracker 必须只认真正的 opening tag，否则 closing tag 也被计入导致误截断
METADATA_OPEN_TAG = rf'{BRACKET_OPEN}METADATA'
# 宽松版（容忍模型将关闭写法用于 opening，如 <</METADATA>>>，
# 以及错误装饰如 <**METADATA**>）——仅用于 METADATA_BLOCK 完整匹配
METADATA_OPEN_TAG_TOLERANT = rf'{BRACKET_OPEN}[/\\]?\**METADATA\**'

# 流式熔断用括号原语：排除 ::: 风格。
# :::METADATA 在 SPEECH 中作为解释文本出现时不应触发流式熔断；
# 它只在批量 parser（METADATA_BLOCK）中被识别为合法信封。
_BRACKET_OPEN_STREAM = r'(?:\[{2,3}|<{1,3})'
METADATA_LINE_START = rf'^\s*{_BRACKET_OPEN_STREAM}METADATA'

# 完整块匹配（配合 re.DOTALL | re.MULTILINE 使用）。
# opening 用 TOLERANT（容忍 <</METADATA>>> 作为开始），可紧接 speech，
# 但标签后必须是真实换行：这排除正文提及和代码字符串中的 `\n` 字面量。
# closing 容忍 <<</METADATA>/>> (METADATA 后多余斜杠)。
# 模型在 JSON 已完整输出后偶尔漏掉 closing tag，此时 EOF 是该块的收束点。
METADATA_BLOCK = (
    rf'{METADATA_OPEN_TAG_TOLERANT}{BRACKET_CLOSE}?[ \t]*\n'
    rf'(.*?)'
    rf'(?:^\s*{BRACKET_OPEN}[/\\]?\**METADATA\**[/\\]?{BRACKET_CLOSE}?\s*$|\Z)'
)