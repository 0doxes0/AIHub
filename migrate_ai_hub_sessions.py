"""
一次性迁移脚本：将外部项目 .ai_hub/ 下的会话数据移入 .ai_hub/sessions/

背景：.ai_hub/ 同时承载会话数据（树可见）和基础设施（backups/ 等，树不可见），
导致 _build_project_tree 需要逐个排除基础设施目录。本迁移将两者分离：
  .ai_hub/sessions/  ← 会话数据（树扫描入口）
  .ai_hub/backups/   ← 基础设施（天然不可见）

运行方式：python migrate_ai_hub_sessions.py
幂等：已迁移的项目（sessions/ 已存在且有内容）会被跳过。
"""

import json
import os
import shutil
import sys

# 不移动的项目（基础设施文件/目录）
SKIP_NAMES = {'backups', 'sessions', 'context.manifest', 'folder.id', 'summary.md'}


def get_external_roots() -> list[str]:
    settings_path = os.path.join(os.path.dirname(__file__), 'settings.json')
    if not os.path.exists(settings_path):
        print("[SKIP] settings.json not found")
        return []
    with open(settings_path, 'r', encoding='utf-8') as f:
        settings = json.load(f)
    return settings.get('external_project_roots', [])


def needs_migration(ai_hub_path: str) -> bool:
    """如果 sessions/ 已存在，认为已迁移（幂等）。"""
    return not os.path.isdir(os.path.join(ai_hub_path, 'sessions'))


def update_session_json_path(json_path: str, ai_hub_path: str):
    """更新 session .json 内部的 path 字段，插入 sessions/ 层。"""
    try:
        with open(json_path, 'r', encoding='utf-8') as f:
            data = json.load(f)
    except (json.JSONDecodeError, IOError):
        return  # 非 session 文件（如 metadata.json），跳过

    old_path = data.get('path')
    if not old_path or not isinstance(old_path, str):
        return

    # 只处理绝对路径（外部项目）
    if not os.path.isabs(old_path):
        return

    # 在 .ai_hub 后插入 sessions
    normalized = os.path.normpath(old_path)
    parts = normalized.replace('\\', '/').split('/')
    try:
        idx = parts.index('.ai_hub')
    except ValueError:
        return  # 路径中无 .ai_hub，不处理

    # 检查是否已经有 sessions 层（幂等）
    if idx + 1 < len(parts) and parts[idx + 1] == 'sessions':
        return

    parts.insert(idx + 1, 'sessions')
    new_path = os.path.normpath('/'.join(parts))

    data['path'] = new_path
    with open(json_path, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=4)
    print(f"  [PATH] {os.path.basename(json_path)}: ...{os.sep}{os.path.basename(ai_hub_path)}{os.sep}... -> ...sessions{os.sep}...")


def migrate_project(root_path: str):
    ai_hub_path = os.path.join(root_path, '.ai_hub')
    if not os.path.isdir(ai_hub_path):
        print(f"[SKIP] {root_path}: no .ai_hub/")
        return

    if not needs_migration(ai_hub_path):
        print(f"[SKIP] {root_path}: already migrated")
        return

    sessions_path = os.path.join(ai_hub_path, 'sessions')
    os.makedirs(sessions_path, exist_ok=True)
    print(f"[MIGRATE] {root_path}")

    moved_count = 0

    # 移动子目录（排除基础设施）
    for entry in os.scandir(ai_hub_path):
        if entry.name in SKIP_NAMES:
            continue
        if entry.name.startswith('.'):
            continue  # 隐藏文件/目录不移动

        if entry.is_dir():
            dest = os.path.join(sessions_path, entry.name)
            shutil.move(entry.path, dest)
            print(f"  [DIR] {entry.name}/ -> sessions/{entry.name}/")
            moved_count += 1
            # 递归更新该目录下所有 session .json 的 path 字段
            for dirpath, _, filenames in os.walk(dest):
                for fname in filenames:
                    if fname.endswith('.json'):
                        update_session_json_path(
                            os.path.join(dirpath, fname), ai_hub_path
                        )

        elif entry.name.endswith('.json'):
            # 裸 session 文件（如 imitation_learning 的情况）
            dest = os.path.join(sessions_path, entry.name)
            shutil.move(entry.path, dest)
            print(f"  [FILE] {entry.name} -> sessions/{entry.name}")
            update_session_json_path(dest, ai_hub_path)
            moved_count += 1

    if moved_count == 0:
        print(f"  (nothing to move)")
    else:
        print(f"  Done: {moved_count} items moved")


def main():
    roots = get_external_roots()
    if not roots:
        print("No external project roots found.")
        return

    print(f"Found {len(roots)} external project root(s).\n")
    for root in roots:
        migrate_project(root)
    print("\nMigration complete.")


if __name__ == '__main__':
    main()