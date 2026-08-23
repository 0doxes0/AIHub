"""
Debug probe: 追踪一条 raw LLM response 经过各处理层的完整路径。

用法：
    python tests/probe_fence_debug.py <path_to_raw_response.txt>

把 raw response 从 logs/raw_llm_responses/ 复制到 txt 文件，然后跑这个脚本。
每一步都打印中间状态，定位断点。
"""
import sys
import os
import re

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from src.utils.fence_tracker import FenceTracker
from src.response_processor import parse_envelope_response
from src.diff_engine import _extract_fenced_content


def separator(title):
    print(f"\n{'═' * 60}")
    print(f"  {title}")
    print(f"{'═' * 60}")


def probe_fence_tracker(raw: str):
    """Step 1: FenceTracker 逐行追踪（模拟 executor 流式行为）"""
    separator("STEP 1: FenceTracker (executor 熔断判断)")

    tracker = FenceTracker()
    lines = raw.split('\n')

    for i, line in enumerate(lines):
        old_depth = tracker.depth
        old_meta = tracker.metadata_count
        new_meta = tracker.feed(line + '\n')

        # 只打印有状态变化的行
        if tracker.depth != old_depth or new_meta > 0:
            marker = ""
            if new_meta > 0:
                marker = " ← METADATA detected (real)"
            elif tracker.depth > old_depth:
                marker = " ← fence OPEN"
            elif tracker.depth < old_depth:
                marker = " ← fence CLOSE"

            print(f"  L{i+1:3d} | depth {old_depth}→{tracker.depth} | meta_count={tracker.metadata_count}{marker}")
            print(f"        | {line[:80]}")

    print(f"\n  FINAL: depth={tracker.depth}, metadata_count={tracker.metadata_count}")
    if tracker.metadata_count >= 2:
        print("  ⚠️  EXECUTOR WOULD TRUNCATE (duplicate_metadata=True)")
    else:
        print("  ✅ Executor would NOT truncate")


def probe_block_splitting(raw: str):
    """Step 2: :::FILE/:::DIFF 块分割（diff_engine handle_apply_diffs 的逻辑）"""
    separator("STEP 2: Block Splitting (:::FILE / :::DIFF)")

    blocks = list(re.finditer(r':::(DIFF|FILE)\s*\n(.*?)\n:::', raw, re.DOTALL))

    if not blocks:
        print("  ❌ No :::FILE or :::DIFF blocks found")
        # 诊断：是否有 ::: 标记存在？
        if ':::FILE' in raw or ':::DIFF' in raw:
            print("  但 :::FILE/:::DIFF 标记存在于文本中——regex 匹配失败")
            # 找所有 ::: 出现位置
            for m in re.finditer(r':::', raw):
                context = raw[m.start():m.start()+40].replace('\n', '\\n')
                print(f"    pos {m.start()}: {context}")
        return []

    print(f"  Found {len(blocks)} block(s):")
    for i, block in enumerate(blocks):
        block_type = block.group(1)
        block_content = block.group(2)
        print(f"\n  Block [{i+1}] type={block_type}, span=({block.start()}-{block.end()}), len={len(block_content)}")
        # 打印前 3 行
        preview_lines = block_content.split('\n')[:3]
        for pl in preview_lines:
            print(f"    | {pl[:70]}")
        if len(block_content.split('\n')) > 3:
            print(f"    | ... ({len(block_content.split(chr(10)))} lines total)")

    return blocks


def probe_fenced_extraction(blocks):
    """Step 3: 从每个块中提取 ``` 围栏内容"""
    separator("STEP 3: _extract_fenced_content (代码围栏提取)")

    for i, block in enumerate(blocks):
        block_content = block.group(2)
        block_type = block.group(1)

        print(f"\n  Block [{i+1}] ({block_type}):")

        if block_type == 'FILE':
            code = _extract_fenced_content(block_content, 'code')
            if code is None:
                print("    ❌ _extract_fenced_content('code') returned None")
                # 诊断：块内有 ``` 吗？
                fence_count = block_content.count('```')
                print(f"    诊断: 块内 ``` 出现 {fence_count} 次")
            else:
                print(f"    ✅ Extracted {len(code)} chars")
                print(f"    前 80 字符: {code[:80]}")
                print(f"    后 80 字符: {code[-80:]}")

        elif block_type == 'DIFF':
            old_code = _extract_fenced_content(block_content, 'old_code')
            new_code = _extract_fenced_content(block_content, 'new_code')
            print(f"    old_code: {'✅ ' + str(len(old_code)) + ' chars' if old_code else '❌ None'}")
            print(f"    new_code: {'✅ ' + str(len(new_code)) + ' chars' if new_code else '❌ None'}")


def probe_parser(raw: str):
    """Step 4: parse_envelope_response 完整解析"""
    separator("STEP 4: parse_envelope_response")

    result = parse_envelope_response(raw)

    print(f"  parsing_method: {result['parsing_method']}")
    print(f"  duplicate_metadata: {result['duplicate_metadata']}")
    print(f"  cognition_content: {'None' if result['cognition_content'] is None else str(len(result['cognition_content'])) + ' chars'}")
    print(f"  speech_content: {'None' if result['speech_content'] is None else str(len(result['speech_content'])) + ' chars'}")

    if result['metadata_json']:
        import json
        meta_str = json.dumps(result['metadata_json'], ensure_ascii=False)
        print(f"  metadata_json: {meta_str[:120]}")
    else:
        print(f"  metadata_json: None")

    print(f"  raw_minus_cognition: {len(result['raw_minus_cognition'])} chars")

    # 关键检查：speech 里是否泄漏了 METADATA
    if result['speech_content'] and 'METADATA' in result['speech_content']:
        print("  ⚠️  speech_content contains 'METADATA' — possible leak")


def main():
    if len(sys.argv) < 2:
        print("Usage: python tests/probe_fence_debug.py <raw_response.txt>")
        print("把 raw response 粘贴到 txt 文件里，然后传路径。")
        sys.exit(1)

    filepath = sys.argv[1]
    if not os.path.exists(filepath):
        print(f"File not found: {filepath}")
        sys.exit(1)

    with open(filepath, encoding='utf-8') as f:
        raw = f.read()

    print(f"Input: {filepath} ({len(raw)} chars, {len(raw.splitlines())} lines)")

    probe_fence_tracker(raw)
    blocks = probe_block_splitting(raw)
    probe_fenced_extraction(blocks)
    probe_parser(raw)

    separator("DONE")
    print("  如果 STEP 1 显示 metadata_count >= 2 → executor 会截断\n"
          "  如果 STEP 2 找不到块 → 块分割 regex 失败\n"
          "  如果 STEP 3 返回 None → 围栏提取失败（嵌套 ``` 问题）\n"
          "  如果 STEP 4 speech 泄漏 METADATA → parser 剥离逻辑有 bug")


if __name__ == '__main__':
    main()