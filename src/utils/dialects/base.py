"""
原生工具调用方言的共享协议与归一化。

每个方言模块实现三个函数：
    detect(text) -> bool
        廉价特征预检（子串级别），决定是否进入完整块扫描。
    find_blocks(text) -> list[re.Match]
        返回所有工具调用块的 match 对象；group(1) 为块内容。
        围栏/:::DIFF 块过滤由调度方（__init__.py）统一负责。
    parse_block(block_body) -> list[dict]
        解析块内容，返回归一化 tool_calls：[{"tool": name, "args": {...}}]。
        输出形状必须与 METADATA 信封的 tool_calls 完全一致——
        归一化即边界，下游（conductor 工具循环、存储门控）零改动。
"""


def normalize_call_keys(call: dict) -> dict:
    """模型常混用 args / arg / argument 作为参数键，统一归一为 args。

    METADATA 信封路径与方言路径共用此归一化。原地修改并返回 call。
    """
    if not isinstance(call, dict) or "args" in call:
        return call
    for alias in ("arg", "argument"):
        if alias in call:
            call["args"] = call.pop(alias)
            break
    return call