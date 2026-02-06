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

    session_files = [f for f in os.listdir(SESSIONS_DIR) if f.endswith('.json')]
    if not session_files:
        print("没有找到需要迁移的会话文件。")
        return

    for filename in session_files:
        filepath = os.path.join(SESSIONS_DIR, filename)
        migrate_session_file(filepath)
    
    print("\n--- 所有迁移任务完成 ---")

if __name__ == "__main__":
    main()