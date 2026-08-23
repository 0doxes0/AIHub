import os
import json
import glob
from datetime import datetime

# 确保能从根目录找到config
import sys
# 修正路径追加方式，使其更可靠
sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from config import SESSIONS_DIR

def cleanup_backups():
    """清理所有旧的备份文件"""
    print("\n--- 开始清理旧的备份文件 (*.bak_*) ---")
    backup_files = glob.glob(os.path.join(SESSIONS_DIR, '*.bak_*'))
    if not backup_files:
        print("[=] 没有找到需要清理的备份文件。")
        return
        
    for f in backup_files:
        try:
            os.remove(f)
            print(f"[-] 已删除备份: {os.path.basename(f)}")
        except OSError as e:
            print(f"[!] 删除备份失败: {os.path.basename(f)} - {e}")
    print("--- 清理完成 ---")


def migrate_session_file(filepath: str):
    """
    对单个session文件执行所有迁移步骤。
    """
    try:
        with open(filepath, 'r', encoding='utf-8') as f:
            data = json.load(f)
    except (json.JSONDecodeError, IOError) as e:
        print(f"[-] 无法读取或解析文件: {os.path.basename(filepath)} - {e}")
        return

    changes_made = False

    # --- 迁移1: 为 chat_history 添加 index_id ---
    chat_history = data.get('chat_history', [])
    if chat_history and (not isinstance(chat_history[0], dict) or 'index_id' not in chat_history[0]):
        print(f"[*] 正在为 {os.path.basename(filepath)} 的 'chat_history' 添加 index_id...")
        for i, msg in enumerate(chat_history):
            if msg:
                msg['index_id'] = i
        changes_made = True

    # --- 迁移2: 同步 llm_context 的 index_id ---
    llm_context = data.get('llm_context', [])
    if llm_context and (not isinstance(llm_context[0], dict) or 'index_id' not in llm_context[0]):
        print(f"[*] 正在为 {os.path.basename(filepath)} 的 'llm_context' 同步 index_id...")
        
        history_map = {
            msg['content'][:50]: msg['index_id'] 
            for msg in chat_history if msg and 'index_id' in msg and 'content' in msg
        }
        
        for msg in llm_context:
            if msg and 'content' in msg and 'index_id' not in msg:
                content_key_raw = msg.get('content', '')
                if ']: ' in content_key_raw:
                    content_key_raw = content_key_raw.split(']: ', 1)[1]
                
                content_key = content_key_raw[:50]
                
                if content_key in history_map:
                    msg['index_id'] = history_map[content_key]
                    changes_made = True

    # --- 迁移3: 确保 metadata 和其子字段存在 ---
    if 'metadata' not in data:
        data['metadata'] = {}
        changes_made = True
        print(f"[*] 正在为 {os.path.basename(filepath)} 初始化 'metadata'...")

    if 'pinned_messages' not in data['metadata']:
        data['metadata']['pinned_messages'] = []
        changes_made = True
        print(f"[*] 正在为 {os.path.basename(filepath)} 初始化 'pinned_messages'...")

    # --- 迁移4: 从 persona 到 agent ---
    if 'metadata' in data and 'active_persona_ids' in data['metadata']:
        print(f"[*] 正在为 {os.path.basename(filepath)} 迁移 'persona' 到 'agent'...")
        data['metadata']['active_agent_ids'] = data['metadata'].pop('active_persona_ids')
        if 'persona_data' in data['metadata']:
            data['metadata']['agent_data'] = data['metadata'].pop('persona_data')
        changes_made = True
    
    if 'chat_history' in data:
        for msg in data['chat_history']:
            if msg and 'persona_id' in msg:
                msg['agent_id'] = msg.pop('persona_id')
                changes_made = True


    # --- 迁移5: director_notes 重构为 notes 字典 ---
    if 'metadata' in data and 'director_notes' in data['metadata'] and 'notes' not in data['metadata']:
        print(f"[*] 正在为 {os.path.basename(filepath)} 迁移 'director_notes' 到 'notes'...")
        old_notes = data['metadata'].pop('director_notes')
        new_notes = {}
        for note in old_notes:
            target = note.pop('target_agent_id', 'GLOBAL')
            new_notes.setdefault(target, []).append(note)
        data['metadata']['notes'] = new_notes
        changes_made = True
    
    # 确保 notes 字段存在（即使没有旧 director_notes）
    if 'metadata' in data and 'notes' not in data['metadata']:
        data['metadata']['notes'] = {}
        changes_made = True

    # --- 迁移6: 根级别的 last_summarized_index → metadata.last_summarized_index ---
    if 'last_summarized_index' in data and isinstance(data['last_summarized_index'], int):
        print(f"[*] 正在为 {os.path.basename(filepath)} 迁移 'last_summarized_index' 到 metadata...")
        data.setdefault('metadata', {})['last_summarized_index'] = data.pop('last_summarized_index')
        changes_made = True

    # --- 迁移7: 为 notes 添加 id 和 title 字段 ---
    notes_dict = data.get('metadata', {}).get('notes', {})
    if notes_dict:
        import uuid
        notes_modified = False
        for agent_id, note_list in notes_dict.items():
            if not isinstance(note_list, list):
                continue
            for note in note_list:
                if not isinstance(note, dict):
                    continue
                # 为没有 id 的 note 添加 id
                if 'id' not in note:
                    note['id'] = str(uuid.uuid4())[:8]
                    notes_modified = True
                # 为没有 title 的 note 添加 title（用 instruction 的前20个字符）
                if 'title' not in note:
                    instruction = note.get('instruction', '')
                    if instruction:
                        note['title'] = instruction[:20] + ('...' if len(instruction) > 20 else '')
                    else:
                        note['title'] = ''
                    notes_modified = True
        if notes_modified:
            print(f"[*] 正在为 {os.path.basename(filepath)} 的 notes 添加 id 和 title...")
            changes_made = True

    # --- 迁移8: 旧的 Context Manifest 从 pinned_messages 迁移到 metadata.context_manifest ---
    pinned = data.get('metadata', {}).get('pinned_messages', [])
    old_ctx_entries = [
        msg for msg in pinned
        if isinstance(msg, dict)
        and msg.get('name') == 'SystemConductor'
        and '[Context Manifest]' in (msg.get('content') or '')
    ]
    if old_ctx_entries:
        print(f"[*] 正在为 {os.path.basename(filepath)} 迁移 Context Manifest (发现 {len(old_ctx_entries)} 条)...")
        
        # 只处理第一条（旧格式只可能有一条）
        old_entry = old_ctx_entries[0]
        raw_content = old_entry.get('content', '')
        
        # 清理内容：移除 <pinned_messages> 标签和 [Context Manifest]: 头
        cleaned = raw_content
        cleaned = cleaned.replace('<pinned_messages>', '')
        cleaned = cleaned.replace('</pinned_messages>', '')
        cleaned = cleaned.removeprefix('[Context Manifest]:\n')
        cleaned = cleaned.removeprefix('[Context Manifest]:')
        cleaned = cleaned.strip()
        
        # 提取文件名（### FILE: 行）
        import re
        filenames = re.findall(r'### FILE: ([^\n]+)', cleaned)
        
        # 创建 context_manifest
        if 'context_manifest' not in data['metadata']:
            data['metadata']['context_manifest'] = {
                "content": "",
                "injected_at": "",
                "injected_at_index": -1,
                "files": []
            }
        
        data['metadata']['context_manifest']['content'] = cleaned
        data['metadata']['context_manifest']['files'] = filenames
        data['metadata']['context_manifest']['injected_at'] = old_entry.get('timestamp', '')
        data['metadata']['context_manifest']['injected_at_index'] = old_entry.get('index_id', -1)
        
        # 从 pinned_messages 中移除旧条目
        data['metadata']['pinned_messages'] = [m for m in pinned if m not in old_ctx_entries]
        
        changes_made = True
        print(f"[*]   → 迁移了 {len(filenames)} 个文件的 Context Manifest, 已从 pinned_messages 移除.")

    if changes_made:
        try:
            backup_path = filepath + f".bak_{datetime.now().strftime('%Y%m%d%H%M%S')}"
            os.rename(filepath, backup_path)
            
            with open(filepath, 'w', encoding='utf-8') as f:
                json.dump(data, f, ensure_ascii=False, indent=4)
            print(f"[+] 成功迁移并备份文件: {os.path.basename(filepath)}")
        except Exception as e:
            print(f"[!] 写入文件失败: {os.path.basename(filepath)} - {e}")
            if os.path.exists(backup_path):
                os.rename(backup_path, filepath)
                print(f"[*] 已从备份恢复: {os.path.basename(filepath)}")
    else:
        print(f"[=] 文件已是最新结构，无需迁移: {os.path.basename(filepath)}")


def main():
    # 1. 先清理
    cleanup_backups()

    # 2. 再迁移
    print("\n--- 开始迁移会话文件 ---")
    if not os.path.isdir(SESSIONS_DIR):
        print(f"错误: 会话目录 '{SESSIONS_DIR}' 不存在。")
        return

    session_files = []
    for root, dirs, files in os.walk(SESSIONS_DIR):
        for f in files:
            if f.endswith('.json'):
                session_files.append(os.path.join(root, f))
    
    # 额外扫描 .ai_hub 下的 session 归档目录
    ai_hub_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), '.ai_hub')
    if os.path.isdir(ai_hub_dir):
        for entry in os.listdir(ai_hub_dir):
            vpath = os.path.join(ai_hub_dir, entry)
            if os.path.isdir(vpath) and entry.startswith('v'):
                for f in os.listdir(vpath):
                    if f.endswith('.json'):
                        session_files.append(os.path.join(vpath, f))
                        print(f'[i] 发现外部归档: {entry}/{f}')
    
    if not session_files:
        print("没有找到需要迁移的会话文件。")
        return

    for filepath in session_files:
        migrate_session_file(filepath)
    
    print("\n--- 所有迁移任务完成 ---")

if __name__ == "__main__":
    main()