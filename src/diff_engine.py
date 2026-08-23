# src/diff_engine.py
"""
DIFF/FILE 块的解析、应用、备份与回滚引擎。

从 Conductor 中提取的独立子系统。职责：
- 解析 AI 消息中的 :::DIFF / :::FILE 块
- 执行搜索替换（委托 code_matcher）
- 管理文件备份（委托 session_manager）
- 处理回滚请求
- 向前端推送备份状态

依赖：
- session_manager: 路径解析 (_get_full_path) 和备份管理
- socketio: 前端事件推送
- code_matcher: old_code 搜索与历史溯源
"""

import re
import json
import shutil
from pathlib import Path

from .utils.code_matcher import search_old_code, search_old_code_in_history


def _extract_fenced_content(text: str, section_marker: str) -> str | None:
    """提取 section marker（如 'old_code', 'new_code', 'code'）后的围栏代码块内容。

    使用逐行扫描 + 嵌套深度追踪，替代原来的非贪婪正则。
    规则（与 CommonMark 一致）：
    - ``` 后跟字母/数字（语言标识符）→ 开启嵌套围栏，depth++
    - ``` 后无语言标识符（独立行）→ 关闭围栏，depth--
    - depth 归零时为外层关闭，返回其间的內容

    返回：
    - str: 围栏内的代码内容（可能为空字符串，表示空代码块）
    - None: section marker 不存在，或围栏未正确关闭
    """
    lines = text.split('\n')

    # 1. 找到 section marker 行（如 "# old_code"）
    marker_pattern = re.compile(rf'#\s*{re.escape(section_marker)}\s*$')
    marker_idx = None
    for i, line in enumerate(lines):
        if marker_pattern.match(line):
            marker_idx = i
            break
    if marker_idx is None:
        return None

    # 2. marker 后的第一个非空行应该是开启围栏（```lang）
    fence_idx = marker_idx + 1
    while fence_idx < len(lines) and not lines[fence_idx].strip():
        fence_idx += 1
    if fence_idx >= len(lines):
        return None
    fence_line = lines[fence_idx].strip()
    if not fence_line.startswith('```'):
        return None

    # 3. 逐行扫描，追踪嵌套深度
    depth = 1
    content_lines = []
    for i in range(fence_idx + 1, len(lines)):
        stripped = lines[i].strip()
        if stripped.startswith('```'):
            # 判断是开启还是关闭：``` 后有字母/数字 → 开启（有语言标识符）
            after_backticks = stripped[3:].strip()
            if after_backticks and after_backticks[0].isalnum():
                depth += 1
            else:
                depth -= 1
                if depth == 0:
                    return '\n'.join(content_lines)
        content_lines.append(lines[i])

    # 围栏未关闭
    return None


class DiffEngine:

    def __init__(self, session_manager, socketio):
        self.session_manager = session_manager
        self.socketio = socketio

    # ------------------------------------------------------------------
    # 批量 apply：从最后一条 AI 消息中提取所有 DIFF 块并逐个执行
    # ------------------------------------------------------------------

    def handle_apply_diffs(self, session: dict, session_path: str, target_index_id: int,
                           stop_on_failure: bool = False) -> tuple[str, bool]:
        """
        解析指定 AI 消息中的所有 DIFF/FILE 块，逐个调用 apply_diff_block 执行。
        target_index_id: 声明 tool_calls 的 AI 消息的 index_id（必传，精确定位）。
        session/session_path 显式指定目标 session（后台路径可能是非当前 session）。
        stop_on_failure=False（默认）：try-all，逐个尝试，不因单个失败停止。
        stop_on_failure=True：遇到第一个失败即停止，后续块标记为 skipped。
        返回 (格式化结果文本, 是否全部成功)。
        """
        chat = session.get('chat_history', [])
        ai_msg = None
        for msg in chat:
            if not msg:
                continue
            if msg.get('index_id') == target_index_id and msg.get('role') == 'assistant':
                ai_msg = msg
                break

        if not ai_msg:
            return (f"=== apply_diffs ===\n[ERROR] 未找到 index_id={target_index_id} 的 AI 消息", False)

        content = ai_msg.get('content', '')
        if ':::DIFF' not in content and ':::FILE' not in content:
            return (f"=== apply_diffs ===\n[ERROR] index_id={target_index_id} 的消息中不包含 DIFF/FILE 块", False)

        message_index = target_index_id

        # 切分 DIFF/FILE 块（:::DIFF 或 :::FILE ... ::: 之间的内容）
        blocks = list(re.finditer(r':::(DIFF|FILE)\s*\n(.*?)\n:::', content, re.DOTALL))
        if not blocks:
            return ("=== apply_diffs ===\n[ERROR] AI 消息中未解析到 DIFF/FILE 块", False)

        results = []
        applied_count = 0
        failed_count = 0
        skipped_count = 0
        halted = False

        for i, match in enumerate(blocks):
            if halted:
                skipped_count += 1
                results.append(f"[{i + 1}] — ⏭ Skipped (previous block failed)")
                continue

            block_type = match.group(1).lower()  # 'diff' or 'file'
            block_content = match.group(2)

            # 提取块标题（第一行的 **...** 格式），用于结果展示
            title_match = re.match(r'\s*\*\*(.+?)\*\*', block_content)
            block_title = title_match.group(1) if title_match else None

            data = {
                'session_id': session.get('session_id'),
                'block_content': block_content,
                'block_index': i,
                'message_index': message_index,
                'block_type': block_type,
            }
            result = self.apply_diff_block(data, session, session_path)

            file_path = result.get('file_path') or '?'
            display_name = f"{block_title} ({file_path})" if block_title else file_path
            if result['success']:
                applied_count += 1
                results.append(f"[{i + 1}] {display_name} — ✅ {result['message']}")
            else:
                failed_count += 1
                results.append(f"[{i + 1}] {display_name} — ❌ {result['message']}")
                if stop_on_failure:
                    halted = True

        all_succeeded = failed_count == 0
        mode_label = "stop-on-failure" if stop_on_failure else "try-all"
        summary = f"=== apply_diffs ({mode_label}) ===\nMessage #{message_index}: {len(blocks)} blocks\n\n"
        summary += "\n".join(results)
        summary += f"\n\n{applied_count} applied, {failed_count} failed"
        if skipped_count:
            summary += f", {skipped_count} skipped"

        return (summary, all_succeeded)

    # ------------------------------------------------------------------
    # 单个 DIFF 块的解析与应用
    # ------------------------------------------------------------------

    def apply_diff_block(self, data: dict, session: dict, session_path: str) -> dict:
        """
        处理单个DIFF/FILE块的Apply请求。
        解析块内容，执行替换/写入，创建备份。
        session/session_path 由调用方显式传入。
        """
        sess = session
        sess_path = session_path

        session_id = data.get('session_id')
        block_content = data.get('block_content', '')
        block_index = data.get('block_index', 0)
        message_index = data.get('message_index', 0)
        block_type = data.get('block_type', 'diff')

        # FILE 块走独立路径
        if block_type == 'file':
            return self._apply_file_block(data, session, session_path)

        print(f"[ApplyAll] apply_diff_block called: block_index={block_index}, message_index={message_index}", flush=True)
        print(f"[ApplyAll] block_content repr: {repr(block_content)}", flush=True)

        result = {
            'success': False,
            'block_index': block_index,
            'message': '',
            'file_path': '',
            'backup_id': f'msg_{message_index}'
        }

        # 1. 解析DIFF块
        file_match = re.search(r'#\s*file\s*\n\s*"([^"]+)"', block_content)
        if not file_match:
            result['message'] = '无法解析file路径'
            return result
        file_path = file_match.group(1)
        result['file_path'] = file_path

        # --- 解析 old_code（嵌套围栏感知）---
        old_code = _extract_fenced_content(block_content, 'old_code')
        if old_code is None:
            result['message'] = '无法解析old_code'
            return result

        # --- 解析 new_code（嵌套围栏感知，支持空代码块和缺失标记）---
        new_code = _extract_fenced_content(block_content, 'new_code')
        if new_code is None:
            # 区分：marker 不存在（纯删除操作）vs marker 存在但围栏损坏
            if re.search(r'#\s*new_code', block_content):
                result['message'] = '无法解析new_code'
                return result
            else:
                new_code = ''

        # 2. 检查结果字段是否标记为丢弃（只检查结果行，避免old_code中的"丢弃"误触发）
        # 取最后一个 verdict：允许 AI 先写丢弃、想通后改为保留（或反之）
        verdicts = re.findall(r'结果:\s*(丢弃|保留)', block_content)
        if verdicts and verdicts[-1] == '丢弃':
            result['success'] = True
            result['message'] = '结果标记为丢弃，已跳过'
            return result

        # 3. 定位项目根目录
        if not sess_path:
            result['message'] = '无法获取当前session路径'
            return result

        session_full_path = Path(self.session_manager._get_full_path(sess_path)).resolve()
        try:
            ai_hub_index = session_full_path.parts.index('.ai_hub')
            project_root = Path(*session_full_path.parts[:ai_hub_index])
        except ValueError:
            result['message'] = '无法定位项目根目录（找不到.ai_hub）'
            return result

        target_file = project_root / file_path
        if not target_file.exists():
            result['message'] = f'文件不存在: {file_path}'
            return result

        try:
            file_content = target_file.read_text(encoding='utf-8')
        except Exception as e:
            result['message'] = f'读取文件失败: {e}'
            return result

        # 4. 搜索old_code
        search_result = search_old_code(file_content, old_code)

        if search_result['status'] == 'not_found':
            # 兜底1：检查new_code是否已在文件中（说明已经是最新版本）
            new_search = search_old_code(file_content, new_code)
            if new_search['status'] == 'found':
                result['success'] = True
                result['message'] = 'Already applied (new_code已存在)'
                return result

            # 兜底2/3：在 context manifest + 历史消息中搜索old_code，定位其来源
            ctx_manifest = sess.get('metadata', {}).get('context_manifest', {})
            history_result = search_old_code_in_history(
                old_code,
                message_index,
                sess.get('chat_history', []),
                sess['metadata'].get('pinned_messages', []),
                context_manifest_content=ctx_manifest.get('content', ''),
                context_manifest_injected_at_chat=ctx_manifest.get('injected_at_index', -1)
            )
            if history_result['found']:
                if history_result['source'] == 'context_manifest':
                    result['message'] = '在context manifest注入时找到该代码，但实际代码中它不存在'
                elif history_result['source'] == 'new_code':
                    msg = f'在消息 #{history_result["source_index"]} 的 new_code 区找到该代码，但实际代码中它不存在'
                    if not history_result['trustworthy']:
                        msg += f'context manifest已在#{ctx_manifest.get("injected_at_index", "?")}注入 AI可能未参照最新代码'
                    result['message'] = msg
                elif history_result['source'] == 'old_code':
                    msg = f'old_code曾在消息#{history_result["source_index"]}的DIFF块中被改写'
                    if not history_result['trustworthy']:
                        msg += f'context manifest已在#{ctx_manifest.get("injected_at_index", "?")}注入 AI可能未参照最新代码'
                    result['message'] = msg
                elif history_result['source'] == 'pinned':
                    result['message'] = '推测第三方修改过，建议重新同步代码'
                return result

            msg = '搜不到old_code'
            diag = search_result.get('diagnostic', '')
            if diag:
                msg += f'\n{diag}'
            result['message'] = msg
            return result
        elif search_result['status'] == 'multiple':
            result['message'] = f"多个匹配 ({search_result['count']}处) → 需确认"
            return result
        elif search_result['status'] == 'found':
            # 5. 备份原文件（在替换之前）
            try:
                entries = self.session_manager.create_backup(
                    str(project_root),
                    sess['session_id'],
                    message_index,
                    [(file_path, str(target_file))]
                )
                self._emit_apply_backups(entries, session_path=sess_path)
            except Exception as e:
                print(f"[ApplyAll] 创建备份失败: {e}")

            # 6. 如果使用了indent对齐，对new_code应用同样的indent偏移
            final_new_code = new_code
            if search_result.get('fallback_method') == 'indent对齐':
                # 计算indent偏移量：文件中实际indent - old_code原始indent
                old_first_line = old_code.rstrip('\n').split('\n')[0]
                old_indent_match = re.match(r'^([ \t]*)', old_first_line)
                old_indent = old_indent_match.group(1) if old_indent_match else ''
                matched_first_line = search_result['matched_text'].split('\n')[0]
                matched_indent_match = re.match(r'^([ \t]*)', matched_first_line)
                matched_indent = matched_indent_match.group(1) if matched_indent_match else ''
                indent_offset = len(matched_indent) - len(old_indent)
                if indent_offset != 0:
                    adjusted_new_lines = []
                    for line in new_code.split('\n'):
                        if line.strip() == '':
                            # 空行保持不变
                            adjusted_new_lines.append(line)
                        elif indent_offset > 0:
                            # 增加indent
                            adjusted_new_lines.append(' ' * indent_offset + line)
                        else:
                            # 减少indent：去掉前导空格（不超过现有indent）
                            existing_indent = len(line) - len(line.lstrip(' '))
                            remove_count = min(-indent_offset, existing_indent)
                            adjusted_new_lines.append(line[remove_count:])
                    final_new_code = '\n'.join(adjusted_new_lines)
                    print(f"[ApplyAll] new_code indent偏移: {indent_offset}个空格", flush=True)

            # 7. 执行替换
            new_file_content = file_content.replace(search_result['matched_text'], final_new_code, 1)
            target_file.write_text(new_file_content, encoding='utf-8')

            result['success'] = True
            result['message'] = 'Applied'
            if search_result.get('fallback_method'):
                result['message'] = f"{search_result['fallback_method']}后成功"

            return result
        else:
            result['message'] = f"未知搜索状态: {search_result['status']}"
            return result

    # ------------------------------------------------------------------
    # FILE 块：整文件写入
    # ------------------------------------------------------------------

    def _apply_file_block(self, data: dict, session: dict, session_path: str) -> dict:
        """
        处理 FILE 块：将整个文件写入磁盘。
        解析 # path 和 # code，创建目录、备份已有文件、写入新内容。
        """
        sess = session
        sess_path = session_path

        session_id = data.get('session_id')
        block_content = data.get('block_content', '')
        block_index = data.get('block_index', 0)
        message_index = data.get('message_index', 0)

        result = {
            'success': False,
            'block_index': block_index,
            'message': '',
            'file_path': '',
            'backup_id': f'msg_{message_index}'
        }

        # 1. 解析 # path
        path_match = re.search(r'#\s*path\s*\n\s*"([^"]+)"', block_content)
        if not path_match:
            result['message'] = '无法解析 path'
            return result
        file_path = path_match.group(1)
        result['file_path'] = file_path

        # 2. 解析 # code（嵌套围栏感知）
        new_code = _extract_fenced_content(block_content, 'code')
        if new_code is None:
            # 诊断：区分三种失败模式
            has_marker = bool(re.search(r'#\s*code\s*$', block_content, re.MULTILINE))
            has_fence = bool(re.search(r'```', block_content))
            print(f"[FILE-DEBUG] marker_found={has_marker}, fence_found={has_fence}", flush=True)
            print(f"[FILE-DEBUG] block_content repr (first 500): {repr(block_content[:500])}", flush=True)
            result['message'] = '无法解析 code'
            return result

        # 3. 定位项目根目录
        if not sess_path:
            result['message'] = '无法获取当前session路径'
            return result

        session_full_path = Path(self.session_manager._get_full_path(sess_path)).resolve()
        try:
            ai_hub_index = session_full_path.parts.index('.ai_hub')
            project_root = Path(*session_full_path.parts[:ai_hub_index])
        except ValueError:
            result['message'] = '无法定位项目根目录（找不到.ai_hub）'
            return result

        target_file = project_root / file_path

        # 4. 如果文件已存在，先备份；否则记录为新创建文件
        if target_file.exists():
            try:
                entries = self.session_manager.create_backup(
                    str(project_root),
                    sess.get('session_id', session_id),
                    message_index,
                    [(file_path, str(target_file))]
                )
                self._emit_apply_backups(entries, session_path=sess_path)
            except Exception as e:
                print(f"[ApplyAll] 创建备份失败: {e}")
        else:
            # 新文件：记录到备份元数据（无原内容，回滚时删除）
            try:
                entries = self.session_manager.create_backup(
                    str(project_root),
                    sess.get('session_id', session_id),
                    message_index,
                    [],
                    created_files=[file_path]
                )
                self._emit_apply_backups(entries, session_path=sess_path)
            except Exception as e:
                print(f"[ApplyAll] 记录新文件失败: {e}")

        # 5. 写文件
        try:
            target_file.parent.mkdir(parents=True, exist_ok=True)
            target_file.write_text(new_code, encoding='utf-8')
            result['success'] = True
            result['message'] = 'Applied (FILE)'
        except Exception as e:
            result['message'] = f'写入文件失败: {e}'

        return result

    # ------------------------------------------------------------------
    # 备份状态推送
    # ------------------------------------------------------------------

    def _emit_apply_backups(self, entries: list[dict] = None, session_path: str = None):
        """
        向前端推送当前 project 的 apply_backups 列表。
        如果未传入 entries，则从 manifest.json 读取。
        session_path 必须显式传入（DiffEngine 不持有 current_session 状态）。
        """
        if not session_path:
            return

        try:
            session_full_path = Path(self.session_manager._get_full_path(session_path)).resolve()
            ai_hub_index = session_full_path.parts.index('.ai_hub')
            project_root = str(Path(*session_full_path.parts[:ai_hub_index]))

            if entries is None:
                entries = self.session_manager.get_apply_history(project_root)

            backup_list = [
                {'message_id': e['message_id'], 'session_id': e['session_id']}
                for e in entries
            ]
            self.socketio.emit('apply_backups_updated', {'backups': backup_list})
        except (ValueError, Exception) as e:
            print(f"[DiffEngine] _emit_apply_backups 失败: {e}")

    # ------------------------------------------------------------------
    # 回滚
    # ------------------------------------------------------------------

    def handle_rollback_apply(self, data: dict, session_path: str, session: dict):
        """
        处理前端发来的回滚请求。
        使用 session_id + message_id 定位备份，将文件恢复到 project root 对应位置。
        session_path / session 由调用方（Conductor wrapper）显式传入。
        """
        session_id = data.get('session_id')
        message_id = data.get('message_id')
        print(f"[Rollback] 收到请求: session_id={session_id}, message_id={message_id}, session_path={session_path}, session_id_from_session={session.get('session_id') if session else None}", flush=True)
        if not session_id or message_id is None or not session_path:
            self.socketio.emit('system_error', {'message': f'回滚失败: 缺少 session_id/message_id 或 session path (session_id={session_id}, message_id={message_id}, path={session_path})'})
            return

        try:
            session_full_path = Path(self.session_manager._get_full_path(session_path)).resolve()
            ai_hub_index = session_full_path.parts.index('.ai_hub')
            project_root = Path(*session_full_path.parts[:ai_hub_index])

            backup_dir = self.session_manager.find_backup_dir(str(project_root), session_id, message_id)
            if not backup_dir:
                self.socketio.emit('system_error', {'message': f'回滚失败: 未找到 {session_id}#{message_id} 的备份'})
                return

            backup_path = Path(backup_dir)
            restored_count = 0
            deleted_count = 0
            for backup_file in backup_path.rglob('*'):
                if backup_file.is_file() and backup_file.name != 'metadata.json':
                    relative_path = backup_file.relative_to(backup_path)
                    target_file = project_root / relative_path
                    target_file.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(backup_file, target_file)
                    restored_count += 1
                    print(f"[Rollback] 恢复文件: {relative_path}")

            # 删除 FILE 块创建的文件（metadata.json 中记录的 created_files）
            meta_path = backup_path / 'metadata.json'
            if meta_path.exists():
                try:
                    with open(meta_path, 'r', encoding='utf-8') as f:
                        meta = json.load(f)
                    for rel_path in meta.get('created_files', []):
                        target = project_root / rel_path
                        if target.exists():
                            target.unlink()
                            deleted_count += 1
                            print(f"[Rollback] 删除创建的文件: {rel_path}")
                except Exception as e:
                    print(f"[Rollback] 读取 metadata 失败: {e}")

            entries = self.session_manager.remove_apply_record(str(project_root), session_id, message_id)

            backup_list = [
                {'message_id': e['message_id'], 'session_id': e['session_id']}
                for e in entries
            ]
            self.socketio.emit('apply_backups_updated', {'backups': backup_list})
            msg = f'回滚完成，恢复了 {restored_count} 个文件'
            if deleted_count:
                msg += f'，删除了 {deleted_count} 个新创建的文件'
            self.socketio.emit('notification', {'message': msg})

        except (ValueError, Exception) as e:
            print(f"[DiffEngine] 回滚失败: {e}")
            self.socketio.emit('system_error', {'message': f'回滚失败: {e}'})
