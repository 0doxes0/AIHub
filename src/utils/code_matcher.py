# src/utils/code_matcher.py

import re

def _strip_inline_comments(line: str) -> str:
    """剥离行尾注释（# 和 //）。不处理字符串内的注释符号。"""
    if '//' in line:
        line = line[:line.index('//')]
    in_single = False
    in_double = False
    for i, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == '#' and not in_single and not in_double:
            line = line[:i]
            break
    return line.rstrip()


def _strip_all_comments(text: str) -> str:
    """
    剥离注释：三引号字符串（docstring）、行尾注释（# //）、纯注释行。
    处理顺序：先处理多行三引号，再处理单行三引号，最后处理行尾注释。
    """
    # 1. 处理多行三引号字符串（"""...""" 或 '''...'''）
    text = re.sub(r'""".*?"""', '', text, flags=re.DOTALL)
    text = re.sub(r"'''.*?'''", '', text, flags=re.DOTALL)
    
    # 2. 按行处理
    lines = text.split('\n')
    result = []
    for line in lines:
        stripped_line = line.strip()
        # 跳过单行三引号字符串
        if stripped_line.startswith('"""') or stripped_line.startswith("'''"):
            continue
        # 跳过纯注释行
        if stripped_line.startswith('#') or stripped_line.startswith('//'):
            continue
        stripped = _strip_inline_comments(line)
        if stripped.strip():
            result.append(stripped)
    return '\n'.join(result)


def _blank_line_tolerant_pattern(old_code: str) -> re.Pattern | None:
    """
    将 old_code 构建为容错正则：空白行（仅含空格/tab）匹配 [ \\t]*，
    非空行精确匹配。用于处理 AI 产出的 old_code 与磁盘文件之间
    空行上残留空白不一致的问题。
    如果 old_code 不含任何空行，返回 None（无需容错）。
    """
    lines = old_code.split('\n')
    has_blank = any(line.strip() == '' for line in lines)
    if not has_blank:
        return None
    parts = []
    for line in lines:
        if line.strip() == '':
            parts.append(r'[ \t]*')
        else:
            parts.append(re.escape(line))
    return re.compile('\n'.join(parts))


def _diagnose_mismatch(file_content: str, old_code: str) -> str:
    """所有搜索层失败后的诊断：逐行对比找到第一个分歧点，返回人类可读的位置信息。
    算法：锚定 old_code 首行在文件中的位置 → 逐行 strip 比较 → 分歧行内逐字符定位。
    """
    old_lines = old_code.rstrip('\n').split('\n')
    file_lines = file_content.split('\n')

    if not old_lines:
        return ''

    # 1. 锚定：用 old_code 第一个非空行（stripped）在文件中找包含它的行
    anchor_offset = 0
    first_stripped = ''
    for i, line in enumerate(old_lines):
        if line.strip():
            first_stripped = line.strip()
            anchor_offset = i
            break
    if not first_stripped:
        return ''

    anchor_file_line = None
    for i, fline in enumerate(file_lines):
        if first_stripped in fline:
            anchor_file_line = i
            break

    if anchor_file_line is None:
        return f'锚定失败: old_code 首行 "{first_stripped[:60]}" 在文件中未找到任何包含它的行'

    # 2. 从锚定点逐行对比（strip 后比较，忽略 indent 差异）
    file_start = anchor_file_line - anchor_offset
    diverge_at = None

    for i, old_line in enumerate(old_lines):
        fi = file_start + i
        if fi >= len(file_lines):
            diverge_at = i
            break
        if old_line.strip() != file_lines[fi].strip():
            diverge_at = i
            break

    if diverge_at is None:
        return f'所有 {len(old_lines)} 行 strip 后均匹配，可能是尾部空行或换行符差异'

    # 3. 分歧行内逐字符定位
    old_diverge = old_lines[diverge_at]
    file_diverge_idx = file_start + diverge_at
    file_diverge = file_lines[file_diverge_idx] if file_diverge_idx < len(file_lines) else '<EOF>'

    char_pos = 0
    for j, (a, b) in enumerate(zip(old_diverge, file_diverge)):
        if a != b:
            char_pos = j
            break
    else:
        char_pos = min(len(old_diverge), len(file_diverge))

    # 4. 构建诊断：分歧点周围 2-3 行文件上下文
    ctx_start = max(0, file_diverge_idx - 1)
    ctx_end = min(len(file_lines), file_diverge_idx + 2)
    ctx_lines = []
    for k in range(ctx_start, ctx_end):
        marker = '>>>' if k == file_diverge_idx else '   '
        ctx_lines.append(f'{marker} L{k+1}: {file_lines[k]}')

    return (
        f'分歧点: old_code 第 {diverge_at + 1} 行, 文件第 {file_diverge_idx + 1} 行, 第 {char_pos + 1} 字符\n'
        f'  old_code: "{old_diverge.strip()[:80]}"\n'
        f'  文件实际: "{file_diverge.strip()[:80]}"\n'
        f'文件上下文:\n' + '\n'.join(ctx_lines)
    )


def search_old_code(file_content: str, old_code: str) -> dict:
    """
    在文件内容中搜索 old_code。
    返回 {status, matched_text, count, fallback_method}
    status: 'found' | 'not_found' | 'multiple'
    """
    print(f"[_search_old_code] === 开始搜索 ===", flush=True)
    print(f"[_search_old_code] old_code 长度: {len(old_code)}, 首行: {old_code.split(chr(10))[0][:80] if old_code else '(empty)'}", flush=True)
    
    # 1. 精确搜索
    count = file_content.count(old_code)
    print(f"[_search_old_code] 第1层 精确搜索: count={count}", flush=True)
    if count == 1:
        print(f"[_search_old_code] 精确匹配成功", flush=True)
        return {'status': 'found', 'matched_text': old_code, 'count': 1}
    elif count > 1:
        print(f"[_search_old_code] 多个匹配({count}处)", flush=True)
        return {'status': 'multiple', 'count': count}

    # 1.5. 空行归一化：空白行上的残留空格/tab 视为等价
    blank_pattern = _blank_line_tolerant_pattern(old_code)
    if blank_pattern is not None:
        blank_matches = list(blank_pattern.finditer(file_content))
        print(f"[_search_old_code] 第1.5层 空行归一化: {len(blank_matches)}个匹配", flush=True)
        if len(blank_matches) == 1:
            print(f"[_search_old_code] 空行归一化匹配成功", flush=True)
            return {'status': 'found', 'matched_text': blank_matches[0].group(0), 'count': 1, 'fallback_method': '空行归一化'}
        elif len(blank_matches) > 1:
            print(f"[_search_old_code] 空行归一化多个匹配({len(blank_matches)}处)", flush=True)
            return {'status': 'multiple', 'count': len(blank_matches)}

    # 2. Indent对齐：取old_code第一行去首尾空格搜索
    old_lines = old_code.rstrip('\n').split('\n')
    print(f"[_search_old_code] 第2层 indent对齐: old_lines共{len(old_lines)}行", flush=True)
    if old_lines:
        first_line_stripped = old_lines[0].strip()
        print(f"[_search_old_code] 第一行(stripped): '{first_line_stripped[:60]}'", flush=True)
        pattern = re.compile(r'^([ \t]*)' + re.escape(first_line_stripped), re.MULTILINE)
        matches = list(pattern.finditer(file_content))
        print(f"[_search_old_code] 文件中找到{len(matches)}个匹配", flush=True)
        if len(matches) == 1:
            file_indent = matches[0].group(1)
            old_indent_match = re.match(r'^([ \t]*)', old_lines[0])
            old_indent = old_indent_match.group(1) if old_indent_match else ''
            print(f"[_search_old_code] 文件indent: '{repr(file_indent)}' (长度{len(file_indent)})", flush=True)
            print(f"[_search_old_code] old_code indent: '{repr(old_indent)}' (长度{len(old_indent)})", flush=True)
            adjusted_lines = []
            for line in old_code.split('\n'):
                if line.strip() == '':
                    adjusted_lines.append(line)
                elif line.startswith(old_indent):
                    adjusted_lines.append(file_indent + line[len(old_indent):])
                else:
                    adjusted_lines.append(line)
            adjusted_old = '\n'.join(adjusted_lines)
            print(f"[_search_old_code] adjusted_old 长度: {len(adjusted_old)}", flush=True)
            print(f"[_search_old_code] adjusted_old 首行: '{adjusted_old.split(chr(10))[0][:60]}'", flush=True)
            if adjusted_old in file_content:
                print(f"[_search_old_code] indent对齐匹配成功", flush=True)
                return {'status': 'found', 'matched_text': adjusted_old, 'count': 1, 'fallback_method': 'indent对齐'}
            else:
                first_adj_line = adjusted_old.split('\n')[0]
                print(f"[_search_old_code] indent对齐失败，adjusted_old第一行在文件中: {first_adj_line in file_content}", flush=True)
                print(f"[_search_old_code] 继续尝试第3层注释剥离...", flush=True)
        elif len(matches) > 1:
            print(f"[_search_old_code] 第一行匹配到多处({len(matches)}处)，跳过indent对齐，继续后续fallback", flush=True)

    # 3. 注释剥离：去掉注释后再搜
    old_lines_no_comment = [l for l in old_code.split('\n') if not (l.strip().startswith('#') or l.strip().startswith('//'))]
    removed_count = len(old_code.split('\n')) - len(old_lines_no_comment)
    print(f"[_search_old_code] 第3层 注释剥离: 移除了{removed_count}行注释", flush=True)
    if removed_count > 0:
        old_no_comment = '\n'.join(old_lines_no_comment)
        if old_no_comment in file_content:
            print(f"[_search_old_code] 注释剥离后匹配成功", flush=True)
            return {'status': 'found', 'matched_text': old_no_comment, 'count': 1, 'fallback_method': '注释剥离'}
        else:
            print(f"[_search_old_code] 注释剥离后仍不匹配", flush=True)

    print(f"[_search_old_code] 所有fallback失败，尝试第4层范围定位...", flush=True)
    
    # 4. 范围定位 + 注释剥离匹配
    old_lines = old_code.rstrip('\n').split('\n')
    if old_lines:
        first_line = old_lines[0]
        last_line = old_lines[-1]
        old_line_count = len(old_lines)
        old_first_indent_len = len(first_line) - len(first_line.lstrip())
        
        # 4a. 首行 indent 对齐定位
        first_stripped = first_line.strip()
        first_pattern = re.compile(r'^([ \t]*)' + re.escape(first_stripped), re.MULTILINE)
        first_matches = [(m.start(), m.group(1)) for m in first_pattern.finditer(file_content)]
        
        if first_matches:
            for first_pos, matched_indent in first_matches:
                indent_offset = len(matched_indent) - old_first_indent_len
                
                # 4b. 末行定位（使用 indent 偏移量）
                last_stripped = last_line.strip()
                old_last_indent_len = len(last_line) - len(last_line.lstrip())
                target_last_indent_len = old_last_indent_len + indent_offset
                target_last_indent = ' ' * max(0, target_last_indent_len)
                
                after = file_content[first_pos:]
                last_pattern = re.compile(
                    r'^' + re.escape(target_last_indent) + re.escape(last_stripped) + r'[ \t]*(?:#.*|//.*)?$',
                    re.MULTILINE
                )
                last_match = last_pattern.search(after)
                last_pos = first_pos + last_match.start() if last_match else None
                
                # Fetch2 兜底
                if last_pos is None and old_line_count >= 2:
                    old_last_two = '\n'.join(old_lines[-2:])
                    second_last = old_lines[-2]
                    second_stripped = second_last.strip()
                    second_indent_len = len(second_last) - len(second_last.lstrip())
                    target_second_indent = ' ' * max(0, second_indent_len + indent_offset)
                    
                    fetch2_pattern = re.compile(
                        r'^' + re.escape(target_second_indent) + re.escape(second_stripped) + r'[ \t]*(?:#.*|//.*)?$\n'
                        r'^' + re.escape(target_last_indent) + re.escape(last_stripped) + r'[ \t]*(?:#.*|//.*)?$',
                        re.MULTILINE
                    )
                    fetch2_match = fetch2_pattern.search(after)
                    if fetch2_match:
                        last_pos = first_pos + fetch2_match.start() + fetch2_match.group(0).index('\n') + 1
                
                if last_pos is None:
                    continue
                
                # 4c. 确定范围
                last_line_full = file_content[last_pos:].split('\n')[0]
                range_text = file_content[first_pos:last_pos + len(last_line_full)]
                range_line_count = len(range_text.split('\n'))
                ratio = range_line_count / old_line_count if old_line_count > 0 else 1
                
                # 4d. 注释剥离匹配
                range_stripped = _strip_all_comments(range_text)
                old_stripped = _strip_all_comments(old_code)
                
                # 应用 indent 偏移
                if indent_offset != 0:
                    old_stripped_lines = old_stripped.split('\n')
                    adjusted_lines = []
                    for line in old_stripped_lines:
                        if line.strip() == '':
                            adjusted_lines.append(line)
                        elif indent_offset > 0:
                            adjusted_lines.append(' ' * indent_offset + line)
                        else:
                            existing = len(line) - len(line.lstrip(' '))
                            remove = min(-indent_offset, existing)
                            adjusted_lines.append(line[remove:])
                    old_stripped = '\n'.join(adjusted_lines)
                
                if old_stripped in range_stripped:
                    # 标准化比较：去空行、去纯注释行、strip每行，行数和内容必须完全一致
                    old_normalized = [l.strip() for l in old_stripped.split('\n') if l.strip()]
                    range_normalized = [l.strip() for l in range_stripped.split('\n') if l.strip()]
                    if old_normalized == range_normalized:
                        print(f"[_search_old_code] 第4层范围定位匹配成功 (ratio: {ratio:.1f})", flush=True)
                        return {
                            'status': 'found',
                            'matched_text': range_text,
                            'count': 1,
                            'fallback_method': '范围定位+注释剥离'
                        }
                    else:
                        print(f"[_search_old_code] 第4层范围定位失败: 标准化后行数/内容不匹配 "
                              f"(old={len(old_normalized)}行, range={len(range_normalized)}行), 跳过此位置", flush=True)
                else:
                    print(f"[_search_old_code] 第4层范围找到但注释剥离匹配失败 (ratio: {ratio:.1f})", flush=True)
    
    print(f"[_search_old_code] 所有fallback失败，返回not_found", flush=True)
    diagnostic = _diagnose_mismatch(file_content, old_code)
    if diagnostic:
        print(f"[_search_old_code] 诊断:\n{diagnostic}", flush=True)
    return {'status': 'not_found', 'diagnostic': diagnostic}


def search_old_code_in_history(
    old_code: str,
    exclude_message_index: int,
    chat_history: list,
    pinned_messages: list,
    context_manifest_content: str = '',
    context_manifest_injected_at_chat: int = -1
) -> dict:
    """
    在 context manifest + chat_history + pinned_messages 中搜索 old_code。
    搜索顺序：
      1. context manifest（当前代码快照）
      2. chat_history 和 pinned_messages
    两轮搜索独立进行，不短路。最终按优先级返回最信息的结果：
      new_code（带消息索引） > context_manifest（在快照中） > old_code（带消息索引） > pinned
    返回:
      {'found': bool, 'source': str | None, 'source_index': int | None, 'trustworthy': bool}
      source: 'context_manifest' | 'old_code' | 'new_code' | 'pinned' | None
      trustworthy: 仅当 source='new_code' 时有意义
    """
    result = {'found': False, 'source': None, 'source_index': None, 'trustworthy': True}

    # === 第1层：搜索 context manifest（当前代码快照）===
    found_in_manifest = False
    if context_manifest_content:
        manifest_result = search_old_code(context_manifest_content, old_code)
        if manifest_result['status'] == 'found':
            found_in_manifest = True

    # === 第2层：搜索 chat_history 和 pinned_messages ===
    found_in_history = None   # 'old_code' | 'new_code' | 'pinned'
    history_index = None

    all_messages = []
    for msg in chat_history:
        if msg and msg.get('index_id') != exclude_message_index:
            all_messages.append({
                'content': msg.get('content', ''),
                'index_id': msg.get('index_id'),
                'source': 'chat'
            })
    for msg in pinned_messages:
        all_messages.append({
            'content': msg.get('content', ''),
            'index_id': msg.get('index_id'),
            'source': 'pinned'
        })

    # 从后往前遍历
    for msg in reversed(all_messages):
        content = msg['content']
        search_result = search_old_code(content, old_code)
        if search_result['status'] == 'not_found':
            continue

        # 找到第一次出现位置（即使 multiple 也能定位）
        if search_result['status'] == 'found':
            matched_text = search_result['matched_text']
            match_pos = content.find(matched_text)
        else:
            # 'multiple' — 用原 old_code 定位第一次出现
            match_pos = content.find(old_code)

        if match_pos == -1:
            continue

        # 往前找包裹它的```代码块
        before_match = content[:match_pos]
        last_fence = before_match.rfind('```')
        if last_fence == -1:
            continue

        # 再往前找# old_code或# new_code
        before_fence = content[:last_fence]
        lines_before = before_fence.split('\n')
        marker_type = None
        for line in reversed(lines_before):
            stripped = line.strip()
            if stripped.startswith('# old_code'):
                marker_type = 'old_code'
                break
            elif stripped.startswith('# new_code'):
                marker_type = 'new_code'
                break

        if marker_type == 'old_code' and msg['source'] == 'chat':
            found_in_history = 'old_code'
            history_index = msg['index_id']
            break
        elif marker_type == 'new_code' and msg['source'] == 'chat':
            found_in_history = 'new_code'
            history_index = msg['index_id']
            break
        else:
            found_in_history = 'pinned'
            history_index = msg['index_id']
            break

    # === 第3层：按优先级合并结果 ===
    # 优先级：new_code（最具体，带消息引用） > context_manifest > old_code > pinned
    if found_in_history == 'new_code':
        result['found'] = True
        result['source'] = 'new_code'
        result['source_index'] = history_index
        if context_manifest_injected_at_chat >= 0 and history_index < context_manifest_injected_at_chat:
            result['trustworthy'] = False
        return result
    elif found_in_manifest:
        result['found'] = True
        result['source'] = 'context_manifest'
        return result
    elif found_in_history == 'old_code':
        result['found'] = True
        result['source'] = 'old_code'
        result['source_index'] = history_index
        # 历史消息 ID < context manifest 注入 ID → 不可信
        if context_manifest_injected_at_chat >= 0 and history_index < context_manifest_injected_at_chat:
            result['trustworthy'] = False
        return result
    elif found_in_history == 'pinned':
        result['found'] = True
        result['source'] = 'pinned'
        result['source_index'] = history_index
        result['trustworthy'] = False
        return result

    return result
