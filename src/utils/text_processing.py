import re

AGGRESSIVE_CUTOFF_THRESHOLD = 50
SPLITTING_PUNCTUATION = ('、', '，', ',', '。', '.', '！', '!', '？', '?')

def detect_language(token):
    if re.search(r'[\u3040-\u309f\u30a0-\u30ff]', token): return 'ja'
    if re.search(r'[\u4e00-\u9fff]', token): return 'zh'
    if re.search(r'[a-zA-Z]', token): return 'en'
    return None

def look_ahead_for_japanese(tokens, start_idx):
    """向前后看，附近有假名就是日语"""
    for i in range(start_idx, min(start_idx + 6, len(tokens))):
        if i >= len(tokens): break
        if tokens[i][1] == 'ja':
            return 'ja'
    
    for i in range(max(0, start_idx - 10), start_idx):
        if tokens[i][1] == 'ja':
            return 'ja'
    
    return 'zh'

def tokenize_text(text):
    pattern = r'[\u3040-\u309f]+|[\u30a0-\u30ff]+|[\u4e00-\u9fff]+|[a-zA-Z]+|\d+|[^\u3040-\u309f\u30a0-\u30ff\u4e00-\u9fffa-zA-Z\d]'
    matches, tokens = re.findall(pattern, text), []
    for m in matches:
        if not m: continue
        lang = detect_language(m)
        if lang: tokens.append((m, lang))
        elif m.isdigit(): tokens.append((m, 'num'))
        elif m.isspace(): tokens.append((m, 'space'))
        else: tokens.append((m, 'punct'))
    return tokens

def smart_segment_fixed(text, short_threshold=30, long_threshold=50):
    """
    添加长度控制的分段策略：
    - < short_threshold: 只在语言切换时分段
    - short_threshold ~ long_threshold: 遇到强标点(。!?；)分段
    - > long_threshold: 遇到任何标点(，、等)都分段
    - 换行符强制分段
    """
    tokens = tokenize_text(text)
    if not tokens: return []
    
    # 数字处理（保持不变）
    processed_tokens = []
    i = 0
    while i < len(tokens):
        token, lang = tokens[i]
        if lang == 'num':
            num_text, j = token, i + 1
            while j < len(tokens) and tokens[j][1] == 'space':
                num_text += tokens[j][0]
                j += 1
            next_lang = 'zh'
            for k in range(j, min(j + 3, len(tokens))):
                if tokens[k][1] in ('ja', 'en', 'zh'):
                    next_lang = tokens[k][1]
                    break
            processed_tokens.append((num_text, next_lang))
            i = j
        else:
            processed_tokens.append((token, lang))
            i += 1
    
    # 汉字context判断（保持不变）
    tokens_with_context = []
    for i, (token, lang) in enumerate(processed_tokens):
        ctx_lang = look_ahead_for_japanese(processed_tokens, i) if lang == 'zh' else lang
        tokens_with_context.append((token, ctx_lang))
    
    # 定义标点类型
    strong_puncts = {'。', '！', '？', '；', '.', '!', '?', ';', '\n'}
    weak_puncts = {'，', '、', ',', '、'}
    
    # 生成segments with length control
    segments = []
    current_text = ""
    current_lang = None
    
    for token, lang in tokens_with_context:
        # 换行符强制分段
        if '\n' in token:
            # 先把换行符之前的内容作为一个片段
            if current_text.strip():
                segments.append((current_text.strip(), current_lang))
            # 再把换行符本身作为一个片段，语言类型标记为'space'或'punct'，以便下游处理
            segments.append(('\n', 'punct'))
            # 重置状态
            current_text = ""
            current_lang = None
            continue
        
        if lang == 'space':
            current_text += token
            continue
        
        # 标点处理 - 根据当前长度决定是否分段
        if lang == 'punct':
            current_text += token
            current_len = len(current_text.strip())
            
            should_cut = False
            if current_len > long_threshold and token in weak_puncts:
                should_cut = True
            elif current_len > short_threshold and token in strong_puncts:
                should_cut = True
            elif token in {'\n'}:  # 额外保险
                should_cut = True
            
            if should_cut and current_text.strip():
                segments.append((current_text.strip(), current_lang))
                current_text = ""
                current_lang = None
            continue
        
        # 语言切换分段（原逻辑）
        if current_lang is None:
            current_lang = lang
            current_text = token
        elif current_lang != lang:
            if current_text.strip():
                segments.append((current_text.strip(), current_lang))
            current_text = token
            current_lang = lang
        else:
            current_text += token
    
    if current_text.strip():
        segments.append((current_text.strip(), current_lang))
    
    return segments

def segment_text_into_id_tagged_fragments(text: str) -> list:
    """
    将文本切分为带ID和语言标签的【片段】列表。
    这才是我们真正需要的。
    输出格式: [{"id": "frag-0", "text": "你好", "lang": "zh"}, {"id": "frag-1", "text": "。", "lang": "zh"}, ...]
    """
    if not text or not text.strip():
        return []

    fragments_with_lang = smart_segment_fixed(text)
    
    id_tagged_fragments = []
    for i, (frag_text, lang) in enumerate(fragments_with_lang):
        # 确保每个片段都有一个有效的语言标签
        final_lang = lang if lang and lang not in ['space', 'punct'] else 'zh'
        
        id_tagged_fragments.append({
            "id": f"frag-{i}",
            "text": frag_text,
            "lang": final_lang
        })
        
    return id_tagged_fragments