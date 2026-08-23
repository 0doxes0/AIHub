"""
代码围栏深度追踪器。

唯一职责：判断文本中某个位置是否在代码围栏（``` fence）内部。
流式和批量通用——feed() 接受任意大小的 chunk，内部按行处理。

使用方：
  - src/executors/llm_executor.py: 流式熔断时排除代码块内的 METADATA 标签
  - src/response_processor.py: get_fenced_regions + get_tool_call_excluded_regions
  - src/utils/dialects: get_tool_call_excluded_regions（方言块围栏过滤）
  - src/diff_engine.py: 可替代 _extract_fenced_content 的深度逻辑（TODO）

算法规则（与 diff_engine._extract_fenced_content 一致）：
  - ```lang（反引号后跟非空白字符）= 开启围栏，depth++
  - 独立 ```（仅反引号+可选空白）= 关闭围栏，depth--（不低于 0）
  - depth > 0 时，METADATA 标签被视为代码内容，不计入真实信封
"""
import re

from .envelope_patterns import METADATA_LINE_START

# 围栏开启：行首 ``` 后跟非空白非反引号字符（语言标识符）
_FENCE_OPEN = re.compile(r'^\s*```[^\s`]')
# 围栏关闭：行首仅 ``` + 可选空白
_FENCE_CLOSE = re.compile(r'^\s*```\s*$')
# METADATA 标签（行首锚定）
_METADATA_START = re.compile(METADATA_LINE_START, re.MULTILINE)
# Think/Thinking 标签（XML 或信封风格）。只用于流式重复检测，不参与信封解析。
_THINK_TAG_RE = re.compile(
    r'(?:<{1,3}\s*/?\s*(?:think|thinking)\s*>{1,3})',
    re.IGNORECASE
)


class FenceTracker:
    """增量式代码围栏深度追踪器。

    用法（流式）：
        tracker = FenceTracker()
        for chunk in stream:
            new_meta_count = tracker.feed(chunk)
            if tracker.metadata_count >= 2:
                # duplicate METADATA detected
                break

    用法（批量）：
        tracker = FenceTracker()
        tracker.feed(full_text)
        assert tracker.metadata_count == 1
    """

    def __init__(self):
        self.depth = 0
        self.metadata_count = 0
        self.think_count = 0
        self._line_buffer = ""  # 未完成的行（流式中 chunk 可能切断行）
        # 行内包裹状态：code=反引号，quote=单/双引号。保持跨 chunk，避免引号被切断。
        self._wrap_state = {"type": None, "delim": None}

    def feed(self, chunk: str) -> int:
        """喂入一段文本，返回本次新发现的真实 METADATA 标签数。

        内部按行处理。未完成的行缓存在 _line_buffer 中等待下一个 chunk。
        """
        new_meta = 0
        self._line_buffer += chunk

        # 按换行切分；最后一段如果没有换行结尾，说明行未完成，留到下次
        lines = self._line_buffer.split('\n')
        if self._line_buffer.endswith('\n'):
            self._line_buffer = ""
            complete_lines = lines[:-1]  # split 产生的尾部空串
        else:
            self._line_buffer = lines[-1]
            complete_lines = lines[:-1]

        for line in complete_lines:
            new_meta += self._process_line(line)

        return new_meta

    def flush(self) -> int:
        """流结束时调用。处理 _line_buffer 中残留的最后一行。"""
        if self._line_buffer:
            result = self._process_line(self._line_buffer)
            self._line_buffer = ""
            return result
        return 0

    def is_inside_fence(self) -> bool:
        """当前位置是否在代码围栏内。"""
        return self.depth > 0

    def reset(self):
        """重置所有状态。"""
        self.depth = 0
        self.metadata_count = 0
        self.think_count = 0
        self._line_buffer = ""
        self._wrap_state = {"type": None, "delim": None}

    def _process_line(self, line: str) -> int:
        """处理一个完整行。返回本行发现的真实 METADATA 标签数（0 或 1）。

        Think/Thinking 标签作为副作用累积到 self.think_count，返回值保持
        原有语义；双方都被排除在代码围栏之外。
        """
        # 先检查围栏状态变更
        if _FENCE_OPEN.match(line):
            # ```lang（有语言标识）= 无条件开启嵌套围栏
            self.depth += 1
            self._wrap_state = {"type": None, "delim": None}
            return 0
        if _FENCE_CLOSE.match(line):
            # 独立 ```：depth 0 时是开启（如 FILE 块的裸围栏），depth > 0 时是关闭
            if self.depth == 0:
                self.depth = 1
            else:
                self.depth -= 1
            self._wrap_state = {"type": None, "delim": None}
            return 0

        # 不在围栏内时，检查 METADATA 标签
        if self.depth == 0 and _METADATA_START.match(line):
            self.metadata_count += 1
            return 1

        # 不在围栏内时，计数 Think/Thinking 标签；引号/反引号包裹的内容不计。
        if self.depth == 0:
            self.think_count += self._count_think_tags(line)

        return 0

    def _count_think_tags(self, line: str) -> int:
        """计数当前行未被引号/反引号包裹的 Think/Thinking 标签。

        调用方保证 depth == 0。该状态机跨行保留未闭合的包裹符，因为流式
        chunk 可能把 `"`、`'` 或 `` ` `` 的闭合符号切到下一段。
        """
        count = 0
        i = 0
        n = len(line)

        while i < n:
            if self._wrap_state["type"] is not None:
                delim = self._wrap_state["delim"]
                closing = self._find_unwrapped_closing(line, i, delim)
                if closing == -1:
                    i = n
                    break
                self._wrap_state = {"type": None, "delim": None}
                i = closing + 1
                continue

            ch = line[i]
            if ch == "`":
                closing = self._find_unwrapped_closing(line, i + 1, "`")
                if closing == -1:
                    self._wrap_state = {"type": "code", "delim": "`"}
                    i = n
                    break
                i = closing + 1
                continue

            if ch in ("'", '"'):
                closing = self._find_unwrapped_closing(line, i + 1, ch)
                if closing == -1:
                    self._wrap_state = {"type": "quote", "delim": ch}
                    i = n
                    break
                i = closing + 1
                continue

            if ch == "<":
                match = _THINK_TAG_RE.match(line, i)
                if match:
                    count += 1
                    i = match.end()
                    continue

            i += 1

        return count

    def _find_unwrapped_closing(self, line: str, start: int, delim: str) -> int:
        """从 start 开始查找未被反斜杠转义的 delim，找不到返回 -1。"""
        i = start
        while i < len(line):
            if line[i] == "\\":
                i += 2
                continue
            if line[i] == delim:
                return i
            i += 1
        return -1


def get_fenced_regions(text: str) -> list:
    """返回文本中所有代码围栏区域的 (start_char, end_char) 列表。

    规则与 FenceTracker._process_line 一致：
    - ```lang = 无条件开启嵌套
    - 裸 ``` 在 depth 0 时开启，depth > 0 时关闭

    用于 response_processor 排除围栏内的信封标签匹配。
    """
    regions = []
    depth = 0
    region_start = None
    pos = 0

    for line in text.split('\n'):
        line_end = pos + len(line) + 1  # +1 for '\n'

        if _FENCE_OPEN.match(line):
            if depth == 0:
                region_start = pos
            depth += 1
        elif _FENCE_CLOSE.match(line):
            if depth == 0:
                region_start = pos
                depth = 1
            else:
                depth -= 1
                if depth == 0 and region_start is not None:
                    regions.append((region_start, line_end))
                    region_start = None

        pos = line_end

    # 未闭合的围栏（depth > 0 到文末）
    if depth > 0 and region_start is not None:
        regions.append((region_start, len(text)))

    return regions


# :::DIFF / :::FILE 块区域：块内出现的工具调用格式是内容而非调用
_DIFF_FILE_BLOCK_RE = re.compile(r':::(?:DIFF|FILE)\s*\n[\s\S]*?\n:::(?=\s*(?:\n|$))')


def get_tool_call_excluded_regions(text: str) -> list:
    """工具调用检测（METADATA 信封与原生方言）共享的排除区域。

    代码围栏与 :::DIFF/:::FILE 块内出现的 METADATA/方言块均为示例或内容，
    不应被解析为真实工具调用。response_processor 与 dialects 共用此函数。
    """
    fenced = get_fenced_regions(text)
    blocks = [(m.start(), m.end()) for m in _DIFF_FILE_BLOCK_RE.finditer(text)]
    return fenced + blocks