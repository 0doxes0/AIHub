"""
Fixture-based test runner for response_processor.

每个 tests/fixtures/*.txt 文件是一个独立的 test case。
格式：用 ---FIELD_NAME--- 分隔线切区块，区块内容 = 精确期望值。

文件格式：
    ---INPUT---
    （粘贴 raw LLM response 原文）

    ---cognition_content---
    （粘贴期望值，留空 = 不检查）

    ---speech_content---
    （粘贴期望值）

    ---metadata_json---
    （粘贴期望 JSON）

    ---raw_minus_cognition---
    （粘贴期望值）

规则：
- 分隔线: ---字段名--- 独占一行（字段名 = parser 返回 dict 的 key）
- 区块内容首尾 strip 后做精确匹配
- 区块为空或不存在 = 跳过该字段
- metadata_json 特殊：两边 json.loads 后比较 dict（避免格式差异）
- parsing_method / duplicate_metadata 也可检查（值为字符串 "True"/"False" 或方法名）
"""
import os
import re
import json
import sys
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from src.response_processor import parse_envelope_response, _find_real_metadata_matches

FIXTURES_DIR = os.path.join(os.path.dirname(__file__), "fixtures")

# 分隔线 regex: ---word_chars--- 独占一行
# 分隔线 regex: ----word_chars---- 独占一行，必须有前导空格（区分真实标记和嵌套内容中的同名文本）
# 用户约定：真实标记带缩进，fixture 内容中的四道杠无缩进则不被识别
SECTION_RE = re.compile(r'^ +----(\w+)----\s*$', re.MULTILINE)


def parse_fixture_file(filepath: str) -> dict:
    """解析 fixture 文件，返回 {section_name: content_str}。"""
    with open(filepath, encoding="utf-8") as f:
        text = f.read()

    sections = {}
    matches = list(SECTION_RE.finditer(text))
    if not matches:
        # 无分隔线 = 整个文件就是 INPUT
        sections["INPUT"] = text
        return sections

    # INPUT 结束于第一个非 INPUT 的字段标记（嵌套 fixture 可能包含 ----INPUT----）
    input_start = matches[0].end()
    input_end = len(text)
    first_field_idx = None
    for i, m in enumerate(matches):
        if m.group(1) != "INPUT":
            input_end = m.start()
            first_field_idx = i
            break
    sections["INPUT"] = text[input_start:input_end].strip()

    # 字段：从 first_field_idx 开始，首次出现优先
    if first_field_idx is not None:
        for i in range(first_field_idx, len(matches)):
            m = matches[i]
            name = m.group(1)
            if name in sections:
                continue
            start = m.end()
            end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
            sections[name] = text[start:end].strip()

    return sections


def discover_fixtures():
    """发现所有 fixture 文件，返回 [(test_id, filepath), ...]。"""
    if not os.path.isdir(FIXTURES_DIR):
        return []
    fixtures = []
    for fname in sorted(os.listdir(FIXTURES_DIR)):
        if fname.endswith(".txt") and not fname.startswith("."):
            fixtures.append((fname.replace(".txt", ""), os.path.join(FIXTURES_DIR, fname)))
    return fixtures


def simulate_executor_truncation(text: str) -> tuple:
    """模拟 executor 截断：当存在 >= 2 个完整 METADATA 块时，只保留第一个。
    
    使用 _find_real_metadata_matches（fence-aware 完整块匹配）。
    截断点 = 第 2 个完整块的起始位置。
    返回 (truncated_text, duplicate_metadata: bool)。
    
    注：真实 executor 用 FenceTracker 逐行计数（流式），此处用批量等价逻辑。
    :::METADATA 风格的 opening=closing，FenceTracker 会误计为 2；
    完整块检测避免了这个问题——只有真正存在多个独立块时才截断。
    """
    matches = _find_real_metadata_matches(text)
    if len(matches) >= 2:
        # 截断：保留第 1 个块结束后的文本直到第 2 个块开始之前
        truncation_pos = matches[1].start()
        return text[:truncation_pos].rstrip(), True
    return text, False


def _normalize_speech(text: str) -> str:
    """归一化 speech：连续多个空行压为一个，首尾 strip。语音中空行数量无意义。"""
    return re.sub(r'\n{2,}', '\n', text.strip())


def assert_field(actual, expected_str: str, field_name: str):
    """根据字段类型做精确比较。speech_content 归一化空行后比较。"""
    if field_name == "metadata_json":
        # JSON 比较：两边 parse 后比 dict
        expected = json.loads(expected_str)
        assert actual == expected, (
            f"metadata_json mismatch:\n"
            f"  expected: {json.dumps(expected, ensure_ascii=False, indent=2)}\n"
            f"  actual:   {json.dumps(actual, ensure_ascii=False, indent=2)}"
        )
    elif field_name == "duplicate_metadata":
        expected_bool = expected_str.lower() in ("true", "1", "yes")
        assert actual == expected_bool, f"duplicate_metadata: expected {expected_bool}, got {actual}"
    elif field_name == "speech_content":
        # 语音比较：空行数量无意义，归一化后匹配
        actual_str = actual if actual is not None else ""
        norm_actual = _normalize_speech(actual_str)
        norm_expected = _normalize_speech(expected_str)
        assert norm_actual == norm_expected, (
            f"speech_content mismatch (whitespace-normalized):\n"
            f"  expected ({len(norm_expected)} chars): {norm_expected[:200]}...\n"
            f"  actual   ({len(norm_actual)} chars): {norm_actual[:200]}..."
        )
    else:
        # 字符串精确匹配（首尾 strip）
        actual_str = actual if actual is not None else ""
        assert actual_str.strip() == expected_str.strip(), (
            f"{field_name} mismatch:\n"
            f"  expected ({len(expected_str.strip())} chars): {expected_str.strip()[:200]}...\n"
            f"  actual   ({len(actual_str.strip())} chars): {actual_str.strip()[:200]}..."
        )


# 动态生成 test cases
_fixture_list = discover_fixtures()


@pytest.mark.parametrize("test_id,filepath", _fixture_list, ids=[f[0] for f in _fixture_list])
def test_fixture(test_id, filepath):
    """每个 fixture 文件 = 一个 test case。"""
    sections = parse_fixture_file(filepath)

    # INPUT 必须存在
    if "INPUT" not in sections or not sections["INPUT"]:
        pytest.skip(f"Fixture '{test_id}' has empty INPUT — template or placeholder")

    raw_input = sections["INPUT"]
    # 前置：模拟 executor 的 FenceTracker 截断（多 METADATA 时只保留第一个）
    raw_input, dup = simulate_executor_truncation(raw_input)
    result = parse_envelope_response(raw_input)
    if dup:
        result["duplicate_metadata"] = True

    # 逐字段检查（跳过 INPUT 本身）
    checked_fields = []
    for field_name, expected_str in sections.items():
        if field_name == "INPUT":
            continue
        if not expected_str:
            continue  # 空区块 = 不检查

        assert field_name in result, (
            f"Fixture '{test_id}': field '{field_name}' not in parser output. "
            f"Available: {list(result.keys())}"
        )
        assert_field(result[field_name], expected_str, field_name)
        checked_fields.append(field_name)

    # 至少检查一个字段（否则这个 fixture 没意义）
    assert checked_fields, (
        f"Fixture '{test_id}' has no expected fields to check. "
        f"Add at least one ---field_name--- section with content."
    )