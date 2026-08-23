# test_segment.py
# 专门测试分段逻辑，不启动TTS引擎

import sys
sys.path.append('src')

from src.services.tts_service import smart_segment_fixed


def test_cases():
    """测试用例"""
    cases = [
        # (输入文本, 期望行为描述)
        ("1918年，第一次世界大战结束。", "数字应该和'年'一起，作为中文"),
        ("2024年データが発表された。", "数字+年是中文，后面日语单独"),
        ("これは日本語です。", "纯日语"),
        ("中国のデータによると、", "混合：看占比判断"),
        ("Hello world, 你好世界！", "英文+中文切换"),
        ("データ中心", "短日语+中文：看占比"),
        ("今天天气很好，适合出门。明天呢？", "逗号换句号，多个句子"),
        ("ありがとうございます、本当に。", "日语逗号处理"),
        ("42 is the answer.", "英文数字"),
    ]
    
    print("=" * 60)
    print("分段测试开始")
    print("=" * 60)
    
    for i, (text, desc) in enumerate(cases, 1):
        print(f"\n【测试 {i}】{desc}")
        print(f"输入: {text}")
        segments = smart_segment_fixed(text)
        print(f"输出分段 ({len(segments)} 段):")
        for j, (seg_text, lang) in enumerate(segments, 1):
            print(f"  {j}. [{lang}] {seg_text}")
        print("-" * 60)


if __name__ == "__main__":
    test_cases()