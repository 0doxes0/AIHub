"""
Kimi (Moonshot) 原生工具调用格式方言。

Kimi K3 训练时内建了私有工具调用序列化格式，无论 prompt 如何要求
METADATA 信封都坚持使用此格式输出。样例：

    <|open|>tools<|sep|><|open|>call tool="read_file" index="1"<|sep|>
    <|open|>argument key="path" type="string"<|sep|>src/app.py<|close|>argument<|sep|>
    <|close|>call<|sep|><|close|>tools<|sep|>

策略：识别 + 解析 + 执行，不翻译——原文保留在 raw_minus_cognition，
模型在上下文中看到自己的母语输出。

已知限制：
- 参数为 flat key-value；嵌套 JSON 参数（如 apply_diffs 的 blocks）能否
  表达未验证——v1 按声明 type 强转，string 一律保持原样（不做 JSON 猜测解析）。
- 参数值内若含字面量 <|close|>argument 会提前截断——未见真实案例，暂不处理。
- tools 块未闭合（输出被截断）时容忍 EOF 收束；未闭合的 call / argument
  因缺少闭合标签自然被丢弃。
"""
import re

# 高区分度特征 token，几乎不会与正文/代码冲突
DETECT_TOKEN = "<|open|>tools<|sep|>"

# 容忍 EOF 收束：模型输出被 max_tokens 截断时，已完成的 call 仍可恢复
_TOOLS_BLOCK_RE = re.compile(
    r'<\|open\|>tools<\|sep\|>(?P<body>.*?)(?:<\|close\|>tools<\|sep\|>|\Z)',
    re.DOTALL,
)
_CALL_RE = re.compile(
    r'<\|open\|>call\s+(?P<attrs>.*?)<\|sep\|>'
    r'(?P<body>.*?)'
    r'<\|close\|>call<\|sep\|>',
    re.DOTALL,
)
# argument 与 arg 两种标签写法都接受（模型混用这两种拼写）
_ARGUMENT_RE = re.compile(
    r'<\|open\|>(?:argument|arg)\s+(?P<attrs>.*?)<\|sep\|>'
    r'(?P<value>.*?)'
    r'<\|close\|>(?:argument|arg)<\|sep\|>',
    re.DOTALL,
)


def _attr(attrs: str, name: str) -> str | None:
    """从属性串中提取 name="value"。name 为内部常量，无注入风险。"""
    m = re.search(rf'{name}="([^"]*)"', attrs)
    return m.group(1) if m else None


def _coerce_value(value: str, declared_type: str | None):
    """按声明类型强转。string / 未知类型保持原样。"""
    if declared_type == "number":
        try:
            return int(value)
        except ValueError:
            try:
                return float(value)
            except ValueError:
                return value
    if declared_type == "boolean":
        lowered = value.strip().lower()
        if lowered in ("true", "1"):
            return True
        if lowered in ("false", "0"):
            return False
    return value


def detect(text: str) -> bool:
    return DETECT_TOKEN in text


def find_blocks(text: str) -> list:
    """返回所有 tools 块的 match 对象（围栏过滤由调度方负责）。"""
    return list(_TOOLS_BLOCK_RE.finditer(text))


def parse_block(block_body: str) -> list:
    """解析单个 tools 块内容，返回归一化 tool_calls（canonical args 键）。"""
    tool_calls = []
    for call_m in _CALL_RE.finditer(block_body):
        tool_name = _attr(call_m.group("attrs"), "tool")
        if not tool_name:
            continue
        args = {}
        for arg_m in _ARGUMENT_RE.finditer(call_m.group("body")):
            key = _attr(arg_m.group("attrs"), "key")
            if not key:
                continue
            args[key] = _coerce_value(
                arg_m.group("value"), _attr(arg_m.group("attrs"), "type"))
        tool_calls.append({"tool": tool_name, "args": args})
    return tool_calls