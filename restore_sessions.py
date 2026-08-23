import os
import glob
import sys
sys.path.append(os.path.dirname(os.path.abspath(__file__)))
from config import SESSIONS_DIR

def restore_from_backups():
    print("--- 开始从备份恢复 ---")
    backup_files = glob.glob(os.path.join(SESSIONS_DIR, '**', '*.bak_*'), recursive=True)
    
    if not backup_files:
        print("没有找到任何备份文件。")
        return
    
    for backup_path in backup_files:
        # 去掉 .bak_时间戳 后缀，得到原始文件名
        original_path = backup_path.rsplit('.bak_', 1)[0]
        
        try:
            # 如果原文件存在，先删掉（它是被 migration 改过的）
            if os.path.exists(original_path):
                os.remove(original_path)
            # 把备份重命名回去
            os.rename(backup_path, original_path)
            print(f"[+] 已恢复: {os.path.basename(original_path)}")
        except Exception as e:
            print(f"[!] 恢复失败: {os.path.basename(backup_path)} - {e}")
    
    print("--- 恢复完成 ---")

if __name__ == "__main__":
    restore_from_backups()
