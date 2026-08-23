"""
原生工具调用方言注册表与调度入口。

检测基于格式特征（高区分度 token），而非模型身份——任何模型输出
已注册的方言格式都会被解析。canonical METADATA 信封永远优先：
response_processor 仅在 METADATA 未产出 tool_calls 时才调用本模块。

新增方言 = 新建模块（实现 detect / find_blocks / parse_block，见 base.py）
+ 追加到 DIALECTS。
"""
from ..fence_tracker import get_tool_call_excluded_regions
from . import kimi

# 已注册方言（有序，调度顺序即检测顺序）
DIALECTS = [kimi]


def any_dialect_detected(text: str) -> bool:
    """廉价预检：text 是否包含任何已注册方言的特征 token。"""
    return any(d.detect(text) for d in DIALECTS)


def find_dialect_tool_calls(text: str):
    """查找并解析方言工具调用块。

    返回 (tool_calls, regions)：
        tool_calls — 归一化 [{"tool": name, "args": {...}}]，
                     取自首个解析出调用的块；全部块均不可解析时为空列表
        regions — 该方言所有有效块区域 [(start, end)]，供 speech 排除
    未命中任何方言返回 None。
    围栏与 :::DIFF/:::FILE 块内的匹配视为示例，跳过。
    """
    excluded = None
    for dialect in DIALECTS:
        if not dialect.detect(text):
            continue
        if excluded is None:
            excluded = get_tool_call_excluded_regions(text)
        blocks = [
            m for m in dialect.find_blocks(text)
            if not any(bs <= m.start() < be for bs, be in excluded)
        ]
        if not blocks:
            continue
        tool_calls = []
        for m in blocks:
            tool_calls = dialect.parse_block(m.group(1))
            if tool_calls:
                break
        regions = [(m.start(), m.end()) for m in blocks]
        return tool_calls, regions
    return None