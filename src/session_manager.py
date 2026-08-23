import os
import json
import shutil
import uuid
from datetime import datetime, timezone
import frontmatter
import sys

from send2trash import send2trash
sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))
from config import SESSIONS_DIR, AGENTS_DIR


class SessionManager:
    def __init__(self):
        self.sessions_dir = SESSIONS_DIR
        self.agents_dir = AGENTS_DIR
        os.makedirs(self.sessions_dir, exist_ok=True)
        os.makedirs(self.agents_dir, exist_ok=True)
        # 启动时确保所有项目/分支文件夹都有稳定 ID（幂等，不覆盖已有 ID）
        self._ensure_all_folder_ids()

    def _get_full_path(self, path: str) -> str:
        """[Phase 2 Helper] 统一处理路径,区分绝对和相对路径."""
        if os.path.isabs(path):
            return os.path.normpath(path)
        return os.path.join(self.sessions_dir, path)

    def _get_or_create_folder_id(self, folder_path: str) -> str:
        """
        获取一个文件夹的稳定 ID（UUID）。
        优先使用 .ai_hub/folder.id（如果该文件夹有 .ai_hub/ 子目录），
        否则使用 .folder_id。
        特例：如果文件夹本身就是 .ai_hub/，直接在里面用 folder.id。
        如果 ID 文件不存在，自动生成一个新的 UUID 并写入。
        这个 ID 在文件夹重命名后仍然有效，因为文件在文件夹内部。
        """
        # 特例：如果文件夹本身就是 .ai_hub/，直接用 folder.id 放里面
        if os.path.basename(folder_path) == '.ai_hub':
            id_file = os.path.join(folder_path, 'folder.id')
        else:
            # 检查是否有 .ai_hub/ 子目录（外部项目挂载点）
            ai_hub_dir = os.path.join(folder_path, '.ai_hub')
            if os.path.isdir(ai_hub_dir):
                id_file = os.path.join(ai_hub_dir, 'folder.id')
            else:
                id_file = os.path.join(folder_path, '.folder_id')

        if os.path.exists(id_file):
            try:
                with open(id_file, 'r', encoding='utf-8') as f:
                    stored = f.read().strip()
                if stored:
                    return stored
            except (OSError, IOError):
                pass  # 读失败则重新生成

        # 生成新 ID
        new_id = str(uuid.uuid4())
        try:
            os.makedirs(os.path.dirname(id_file), exist_ok=True)
            with open(id_file, 'w', encoding='utf-8') as f:
                f.write(new_id)
        except (OSError, IOError) as e:
            print(f"[SessionManager] Warning: 无法写入 folder ID 文件 {id_file}: {e}")
        return new_id

    # ═══════════════════════════════════════════════
    # 【Externally Mounted 项目 & Branch 术语】
    # 两种项目：内部（sessions/projects/）和外部（settings.json→external_project_roots→有.ai_hub/就算）。
    # .ai_hub/ = mount point。树靠 _build_project_tree() 递归建。
    # "branch" = 项目下的子文件夹（如 ChessTest），不是 create_branch_session()。
    # 所有文件夹有稳定 UUID（重命名不丢）。ID 文件位置：看 _get_or_create_folder_id()。
    # 重要：这些节点在 Neo4j 里没有 NodeLayout，所以 trash 查询必须排除 origin:'filesystem'
    # 否则它们会被当成垃圾显示。见 knowledge-graph/server.js 的 trash 查询。
    # ═══════════════════════════════════════════════

    def _ensure_all_folder_ids(self):
        """
        扫描 session 目录树中的所有文件夹，确保每个文件夹都有稳定 ID。
        不会覆盖已有的 ID。这是一个一次性迁移/初始化方法。
        """
        # 扫描 internal projects
        internal_root = os.path.join(self.sessions_dir, 'projects')
        if os.path.isdir(internal_root):
            self._ensure_folder_ids_recursive(internal_root)

        # 扫描 externally mounted projects（从 settings.json 读取）
        # 外部项目的 ID 也会在 get_session_list() 中被懒创建，
        # 但这里显式扫描一次，保证迁移完整性。
        try:
            with open('settings.json', 'r', encoding='utf-8') as f:
                settings = json.load(f)
            external_roots = settings.get('external_project_roots', [])
            for root_path in external_roots:
                ai_hub_path = os.path.join(root_path, '.ai_hub')
                if os.path.isdir(ai_hub_path):
                    # 给外部项目根目录本身分配 ID（存在 .ai_hub/folder.id）
                    self._get_or_create_folder_id(os.path.normpath(root_path))
                    # 递归扫描 .ai_hub/sessions/ 下的所有子文件夹
                    sessions_path = os.path.join(ai_hub_path, 'sessions')
                    os.makedirs(sessions_path, exist_ok=True)
                    self._ensure_folder_ids_recursive(sessions_path)
        except (FileNotFoundError, json.JSONDecodeError):
            pass  # settings.json 不存在或不可读，跳过外部项目扫描

    def _ensure_folder_ids_recursive(self, root_dir: str):
        """递归扫描文件夹并确保每个文件夹都有 ID。"""
        try:
            with os.scandir(root_dir) as it:
                for entry in it:
                    if entry.is_dir():
                        # 安全网：backups/ 是 diff_engine 的内部存储，绝不应出现在项目树中。
                        # 正常路径下扫描入口已是 .ai_hub/sessions/，不会遇到此目录。
                        if entry.name == 'backups':
                            continue
                        # 给自己一个 ID
                        self._get_or_create_folder_id(entry.path)
                        # 递归子文件夹
                        self._ensure_folder_ids_recursive(entry.path)
                    # 跳过 .json 文件和非目录
        except PermissionError:
            pass  # 跳过无权限的目录

    def save_session(self, session_data: dict, workspace: str = 'roleplay'):
        session_id = session_data.get('session_id')
        if not session_id:
            print("[SessionManager] 错误:无法保存,session_data中缺少session_id.")
            return

        session_data['modified_at'] = datetime.now(timezone.utc).isoformat()
        
        filepath = None
        relative_path = None

        if workspace == 'project':
            path_from_data = session_data.get('path')
            if path_from_data:
                filepath = self._get_full_path(path_from_data)
                relative_path = path_from_data
            else:
                print(f"[SessionManager] Error: Session {session_id} missing path.")
                return
        else:
            workspace_dir = os.path.join(self.sessions_dir, workspace)
            os.makedirs(workspace_dir, exist_ok=True)
            filepath = os.path.join(workspace_dir, f"{session_id}.json")
            relative_path = os.path.relpath(filepath, self.sessions_dir).replace('\\', '/')
        
        session_data['path'] = relative_path

        with open(filepath, 'w', encoding='utf-8') as f:
            json.dump(session_data, f, ensure_ascii=False, indent=4)
        print(f"[SessionManager] 会话 {session_id} 已保存到 {filepath}.")
        
    def load_session(self, session_id: str, workspace: str = 'roleplay', path: str = None) -> dict | None:
        if not path and not session_id: return None

        # [Phase 2 Fix] 优先使用 path,并用辅助函数处理
        if path:
            filepath = self._get_full_path(path)
        else: # Fallback for roleplay
            filepath = os.path.join(self.sessions_dir, workspace, f"{session_id}.json")

        if not os.path.exists(filepath):
            print(f"[SessionManager] 错误:找不到会话文件 {filepath}.")
            return None
        
        with open(filepath, 'r', encoding='utf-8') as f:
            session_data = json.load(f)
            
        print(f"[SessionManager] 会话已从 {filepath} 加载.")
        return session_data
    
    def delete_node(self, path: str) -> bool:
        if not path: return False
        # [Phase 2 Fix] 使用辅助函数处理路径
        full_path = self._get_full_path(path)

        if not os.path.exists(full_path):
            print(f"[SessionManager] 删除失败:路径 {full_path} 不存在.")
            return False

        # 如果删除的是 session 文件，清理同文件夹内指向它的 parent_session_id
        if full_path.endswith('.json') and os.path.isfile(full_path):
            self._clear_orphaned_parent_refs(full_path)

        try:
            send2trash(full_path)
            print(f"[SessionManager] 节点 {full_path} 已被发送到回收站.")
            return True
        except Exception as e:
            print(f"[SessionManager] 发送节点 {full_path} 到回收站时发生错误: {e}")
            return False

    def _clear_orphaned_parent_refs(self, deleted_session_path: str):
        """
        当一个 session 被删除时，扫描同文件夹内所有 session，
        将 parent_session_id 指向被删 session 的引用清除（变为根级）。
        """
        try:
            with open(deleted_session_path, 'r', encoding='utf-8') as f:
                deleted_data = json.load(f)
            deleted_session_id = deleted_data.get('session_id')
        except (json.JSONDecodeError, IOError):
            return

        if not deleted_session_id:
            return

        parent_dir = os.path.dirname(deleted_session_path)
        try:
            for fname in os.listdir(parent_dir):
                if not fname.endswith('.json'):
                    continue
                fpath = os.path.join(parent_dir, fname)
                if os.path.normpath(fpath) == os.path.normpath(deleted_session_path):
                    continue
                try:
                    with open(fpath, 'r+', encoding='utf-8') as f:
                        data = json.load(f)
                    if data.get('parent_session_id') == deleted_session_id:
                        data.pop('parent_session_id', None)
                        f.seek(0)
                        json.dump(data, f, ensure_ascii=False, indent=4)
                        f.truncate()
                        print(f"[SessionManager] Cleared orphaned parent_session_id in {fname}")
                except (json.JSONDecodeError, IOError):
                    continue
        except OSError:
            pass

    def create_folder(self, path: str, is_absolute_path: bool = False) -> bool:
        if not path: return False
        
        full_path = path if is_absolute_path else os.path.join(self.sessions_dir, path)

        try:
            os.makedirs(full_path, exist_ok=True)
            # 为新文件夹创建稳定 ID
            self._get_or_create_folder_id(full_path)
            summary_path = os.path.join(full_path, "summary.md")
            if not os.path.exists(summary_path):
                # [BUG FIX] 如果当前文件夹是 .ai_hub,就用它爹的名字
                current_folder_name = os.path.basename(full_path)
                if current_folder_name == '.ai_hub':
                    project_name = os.path.basename(os.path.dirname(full_path))
                else:
                    project_name = current_folder_name

                template_content = (
                    f"---\n"
                    f"lod_map:\n"
                    f"  - id: 0\n"
                    f"    name: \"LOD0: Detailed Log\"\n"
                    f"    description: \"The full, unabridged technical log and raw notes.\"\n"
                    f"  - id: 1\n"
                    f"    name: \"LOD1: Concise Summary\"\n"
                    f"    description: \"High-level overview suitable for quick context injection.\"\n"
                    f"---\n\n"
                    f"# Summary for: {project_name}\n\n"
                    f"## [LOD:1]\n"
                    f"This section contains the high-level summary.\n\n"
                    f"## [LOD:0]\n"
                    f"This is the detailed log.\n"
                )
                with open(summary_path, 'w', encoding='utf-8') as f:
                    f.write(template_content)
            return True
        except Exception as e:
            print(f"[SessionManager] 创建文件夹 {full_path} 时发生错误: {e}")
            return False

    # --- get_session_list and _build_project_tree ---
    #
    # 【术语说明】当我说 "branch" 时，我指的是项目文件夹下的子文件夹
    # （例如 projects/Games/ChessTest 中的 ChessTest），
    # 而非 create_branch_session() 创建的分支会话。
    # 前者是层级树中的中间节点，后者是会话级别的派生。
    # ── 请不要混淆 ──
    #
    def get_session_list(self, workspace: str = 'roleplay'):
        if workspace == 'roleplay':
            roleplay_root = os.path.join(self.sessions_dir, 'roleplay')
            if not os.path.isdir(roleplay_root):
                os.makedirs(roleplay_root)
                return []
            session_infos = []
            for filename in os.listdir(roleplay_root):
                if filename.endswith('.json'):
                    try:
                        filepath = os.path.join(roleplay_root, filename)
                        with open(filepath, 'r', encoding='utf-8') as f:
                            data = json.load(f)
                        session_infos.append({
                            "session_id": data.get("session_id"),
                            "title": data.get("title", "Untitled"),
                            "modified_at": data.get("modified_at")
                        })
                    except Exception as e:
                        print(f"无法加载 'roleplay' 会话信息 {filename}: {e}")
            session_infos.sort(key=lambda x: x.get('modified_at', ''), reverse=True)
            return session_infos
        elif workspace == 'project':
            final_tree = []
            project_names = set()
            internal_project_root = os.path.join(self.sessions_dir, 'projects')
            if os.path.isdir(internal_project_root):
                internal_tree = self._build_project_tree(internal_project_root)
                for node in internal_tree:
                    project_names.add(node['name'])
                final_tree.extend(internal_tree)
            try:
                with open('settings.json', 'r', encoding='utf-8') as f:
                    settings = json.load(f)
                external_roots = settings.get('external_project_roots', [])
            except (FileNotFoundError, json.JSONDecodeError):
                external_roots = []
            for root_path in external_roots:
                ai_hub_path = os.path.join(root_path, '.ai_hub')
                if os.path.isdir(ai_hub_path):
                    project_name = os.path.basename(root_path)
                    original_name = project_name
                    suffix = 2
                    while project_name in project_names:
                        parent_dir_name = os.path.basename(os.path.dirname(root_path))
                        project_name = f"{original_name} ({parent_dir_name})"
                        if project_name not in project_names: break
                        project_name = f"{original_name} ({suffix})"
                        suffix += 1
                    project_names.add(project_name)
                    project_id = self._get_or_create_folder_id(os.path.normpath(root_path))
                    sessions_path = os.path.join(ai_hub_path, 'sessions')
                    os.makedirs(sessions_path, exist_ok=True)
                    node = {
                        "name": project_name,
                        "id": project_id,
                        "path": os.path.normpath(ai_hub_path),
                        "type": "folder",
                        "children": self._build_project_tree(sessions_path, root_is_absolute=True)
                    }
                    final_tree.append(node)
            final_tree.sort(key=lambda x: x['name'].lower())
            return final_tree
        return []

    def _build_project_tree(self, root_path: str, root_is_absolute: bool = False) -> list:
        tree = []
        try:
            with os.scandir(root_path) as it:
                for entry in it:
                    if root_is_absolute:
                        current_path = os.path.normpath(entry.path)
                    else:
                        current_path = os.path.relpath(entry.path, self.sessions_dir)
                    current_path = current_path.replace('\\', '/')
                    if entry.is_dir():
                        if entry.name == '.ai_hub':
                            continue
                        folder_id = self._get_or_create_folder_id(entry.path)
                        node = {
                            "name": entry.name,
                            "id": folder_id,
                            "path": current_path,
                            "type": "folder",
                            "children": self._build_project_tree(entry.path, root_is_absolute=root_is_absolute)
                        }
                        tree.append(node)
                    elif entry.name.endswith('.json'):
                        try:
                            with open(entry.path, 'r', encoding='utf-8') as f:
                                data = json.load(f)
                            session_node = {
                                "name": data.get("title", "Untitled Session"),
                                "id": data.get("session_id"),
                                "path": current_path,
                                "type": "session",
                                "modified_at": data.get("modified_at"),
                                "workflow_id": data.get("settings", {}).get("workflow_id"),
                                "parent_session_id": data.get("parent_session_id")
                            }
                            tree.append(session_node)
                        except Exception as e:
                            print(f"[SessionManager] Error loading session file {entry.path}: {e}")
        except OSError as e:
            print(f"[SessionManager] Error scanning directory {root_path}: {e}")
        tree = self._nest_session_children(tree)
        # folders 按名称字母序在前，sessions 按 modified_at 降序（最新在上）
        folders = sorted([n for n in tree if n['type'] == 'folder'], key=lambda x: x['name'].lower())
        sessions = sorted([n for n in tree if n['type'] == 'session'], key=lambda x: x.get('modified_at') or '', reverse=True)
        tree = folders + sessions
        return tree

    def _nest_session_children(self, flat_nodes: list) -> list:
        """
        后处理：将带有 parent_session_id 的 session 节点从 flat list 中摘出，
        挂到对应 parent 的 children 数组下。
        Orphan（parent 不在当前列表中）留在根级。
        支持多级嵌套（A→B→C）。
        """
        # 建立 session_id → node 的索引
        session_map = {}
        for node in flat_nodes:
            if node['type'] == 'session' and node.get('id'):
                session_map[node['id']] = node

        roots = []
        for node in flat_nodes:
            parent_id = node.get('parent_session_id') if node['type'] == 'session' else None
            if parent_id and parent_id in session_map and parent_id != node.get('id'):
                parent_node = session_map[parent_id]
                if 'children' not in parent_node:
                    parent_node['children'] = []
                parent_node['children'].append(node)
            else:
                roots.append(node)

        # 对每个有 children 的 session 节点，按 modified_at 降序排序
        for node in session_map.values():
            if 'children' in node:
                node['children'].sort(
                    key=lambda x: x.get('modified_at') or '', reverse=True
                )

        return roots

    # --- The rest of the methods with the [Phase 2 Fix] applied ---
    def get_agent_list(self):
        agent_infos = []
        if not os.path.isdir(self.agents_dir):
            return []
        for workspace_name in os.listdir(self.agents_dir):
            workspace_path = os.path.join(self.agents_dir, workspace_name)
            if not os.path.isdir(workspace_path):
                continue
            for agent_id in os.listdir(workspace_path):
                agent_dir = os.path.join(workspace_path, agent_id)
                agent_json_path = os.path.join(agent_dir, 'agent.json')
                if os.path.isdir(agent_dir) and os.path.exists(agent_json_path):
                    try:
                        with open(agent_json_path, 'r', encoding='utf-8') as f:
                            data = json.load(f)
                        avatar_filename = data.get("avatar_filename")
                        avatar_url = f"/agents/{workspace_name}/{agent_id}/{avatar_filename}" if avatar_filename else None
                        full_agent_data = {
                            "id": agent_id,
                            "name": data.get("display_name", agent_id.capitalize()),
                            "workspace": workspace_name,
                            "avatar_url": avatar_url,
                            "accent_color": data.get("accent_color"),
                            "config": data
                        }
                        agent_infos.append(full_agent_data)
                    except Exception as e:
                        print(f"[SessionManager] 无法加载 agent 信息 {agent_id} 从 {workspace_name}: {e}", flush=True)
        return agent_infos
    
    def get_workflow_list(self) -> list[dict]:
        workflow_infos = []
        workflows_dir = os.path.join('blueprints', 'workflows')
        if not os.path.isdir(workflows_dir):
            return []
        for filename in os.listdir(workflows_dir):
            if filename.endswith('.json'):
                filepath = os.path.join(workflows_dir, filename)
                try:
                    with open(filepath, 'r', encoding='utf-8') as f:
                        data = json.load(f)
                        workflow_infos.append({
                            "id": data.get("workflow_id"),
                            "name": data.get("display_name", "Untitled Workflow"),
                            "description": data.get("description", "No description available."),
                            "color": data.get("color", "#8e8e93")
                        })
                except Exception as e:
                    print(f"[SessionManager] 无法加载工作流信息 {filename}: {e}", flush=True)
        return workflow_infos
    
    def get_skill_list(self) -> list[dict]:
        """读取 blueprints/skills/registry.json（路径列表），加载每个 skill 的 SKILL.md。

        兼容 OpenCode skill 格式：每个 skill 是一个文件夹，内含 SKILL.md，
        其 YAML frontmatter（--- 分隔）提供 name 和 description，body 是 prompt 内容。
        Hub 扩展：registry 条目可携带可选的 group 字段用于前端分组显示。

        registry.json 格式：[{"path": "blueprints/skills/regret", "group": "workflow"}, ...]
        SKILL.md 格式：
            ---
            name: Regret
            description: 偏离时的自我反思
            ---
            [prompt body]
        """
        registry_path = os.path.join('blueprints', 'skills', 'registry.json')
        if not os.path.exists(registry_path):
            return []
        try:
            with open(registry_path, 'r', encoding='utf-8') as f:
                registry = json.load(f)
        except (json.JSONDecodeError, IOError) as e:
            print(f"[SessionManager] 无法加载 skill registry: {e}", flush=True)
            return []

        skills = []
        for entry in registry:
            skill_path = entry.get("path", "")
            if not skill_path:
                continue
            skill_md_path = os.path.join(skill_path, "SKILL.md")
            if not os.path.exists(skill_md_path):
                print(f"[SessionManager] Skill SKILL.md 不存在: {skill_md_path}", flush=True)
                continue
            try:
                with open(skill_md_path, 'r', encoding='utf-8') as f:
                    content = f.read()
            except IOError as e:
                print(f"[SessionManager] 无法读取 skill 文件 {skill_md_path}: {e}", flush=True)
                continue

            meta, body = self._parse_skill_frontmatter(content)
            folder_name = os.path.basename(os.path.normpath(skill_path))
            skills.append({
                "id": folder_name,
                "name": meta.get("name", folder_name),
                "description": meta.get("description", ""),
                "group": entry.get("group", "default"),
                "prompt": body
            })
        return skills

    @staticmethod
    def _parse_skill_frontmatter(content: str) -> tuple[dict, str]:
        """解析 SKILL.md 的 YAML frontmatter 和 body。

        仅处理简单的 key: value 行（name, description 等），不引入 yaml 依赖。
        frontmatter 以文件开头的 --- 和下一个 --- 之间的内容为准。
        """
        if not content.startswith('---'):
            return {}, content
        end_idx = content.find('---', 3)
        if end_idx == -1:
            return {}, content
        frontmatter_str = content[3:end_idx].strip()
        body = content[end_idx + 3:].strip()
        meta = {}
        for line in frontmatter_str.split('\n'):
            line = line.strip()
            if ':' in line:
                key, _, value = line.partition(':')
                meta[key.strip()] = value.strip()
        return meta, body

    def get_agent_json(self, agent_id: str, workspace: str) -> dict | None:
        if not workspace: return None
        filepath = os.path.join(self.agents_dir, workspace, agent_id, 'agent.json')
        if not os.path.exists(filepath): return None
        try:
            with open(filepath, 'r', encoding='utf-8') as f:
                return json.load(f)
        except (json.JSONDecodeError, IOError) as e:
            print(f"[SessionManager] 读取 agent.json 文件 {filepath} 时出错: {e}")
            return None

    def get_prompt_content(self, prompt_type: str, prompt_id: str) -> str:
        filepath = os.path.join('prompts', *prompt_type.split('/'), f"{prompt_id}.txt")
        try:
            with open(filepath, 'r', encoding='utf-8') as f:
                return f.read()
        except FileNotFoundError:
            return ""
        
    def delete_session(self, session_id: str, workspace: str = 'roleplay', path: str = None) -> bool:
        filepath = None
        if path:
            # [Phase 2 Fix] 使用辅助函数处理路径
            filepath = self._get_full_path(path)
        elif session_id: # Fallback for roleplay
            filepath = os.path.join(self.sessions_dir, workspace, f"{session_id}.json")

        if filepath and os.path.exists(filepath):
            try:
                os.remove(filepath)
                return True
            except OSError as e:
                print(f"[SessionManager] 删除文件 {filepath} 时出错: {e}")
                return False
        return False
    
    def load_workflow_config(self, workflow_id: str) -> dict | None:
        filepath = os.path.join('blueprints', 'workflows', f"{workflow_id}.json")
        if not os.path.exists(filepath): return None
        try:
            with open(filepath, 'r', encoding='utf-8') as f:
                return json.load(f)
        except (json.JSONDecodeError, IOError) as e:
            print(f"[SessionManager] 读取工作流配置 {filepath} 时出错: {e}")
            return None
        
    def create_new_session_data(self, agent_ids: list[str], workspace: str, workflow_id: str = 'simple_chat', target_dir_path: str = None) -> dict | None:
        if not agent_ids: return None
        session_id = f"{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
        workflow_config = self.load_workflow_config(workflow_id)
        if not workflow_config: raise ValueError(f"无法为新会话加载工作流 '{workflow_id}'.")
        session_settings = workflow_config.get('settings_template', {}).copy()
        session_settings['workflow_id'] = workflow_id
        session_settings['context_injection'] = {"mode": "auto", "parent_lod_selections": {}}
        session_settings['agent_prompt_position'] = 'auto'
        all_agents_map = {agent['id']: agent for agent in self.get_agent_list()}
        initial_agent_data = {}
        for aid in agent_ids:
            agent_full_data = all_agents_map.get(aid)
            if not agent_full_data: continue
            agent_config = agent_full_data.get('config')
            if not agent_config: continue
            initial_state = agent_config.get("initial_private_state", "You have just joined the conversation...")
            initial_agent_data[aid] = {"private_state": initial_state, "session_summary": ""}
        relative_path = None
        if workspace == 'project':
            if not target_dir_path: raise ValueError("在 'project' 工作区创建新会话必须提供 target_dir_path.")
            # [Phase 2 Fix] target_dir_path could be absolute
            filename = f"{session_id}.json"
            full_path = os.path.join(self._get_full_path(target_dir_path), filename)
            relative_path = full_path if os.path.isabs(full_path) else os.path.relpath(full_path, self.sessions_dir).replace('\\', '/')
        else: # roleplay
            relative_path = os.path.join('roleplay', f"{session_id}.json").replace('\\', '/')
        session_data = {
            "session_id": session_id,
            "path": relative_path,
            "title": "New Chat",
            "created_at": datetime.now(timezone.utc).isoformat(),
            "modified_at": datetime.now(timezone.utc).isoformat(),
            "settings": session_settings,
            "chat_history": [],
            "llm_context": [{"role": "user", "name": "System", "content": "*** The conversation begins here. ***"}],
            "metadata": {
                "active_agent_ids": agent_ids,
                "agent_data": initial_agent_data,
                "director_sees_private_states": True,
                "turn_count": 0,
                "director_notes": [],
                "pinned_messages": [],
                "context_manifest": {
                    "content": "",
                    "injected_at": "",
                    "injected_at_index": -1,
                    "files": []
                }
            }
        }
        return session_data
    
    def rename_node(self, data: dict, workspace: str) -> bool:
        path = data.get('path')
        new_name = data.get('new_name')
        if not path or not new_name: return False

        # [Phase 2 Fix] 使用辅助函数处理路径
        full_path = self._get_full_path(path)
        if not os.path.exists(full_path): return False
        
        dir_name = os.path.dirname(full_path)
        new_filename = new_name if os.path.isdir(full_path) else f"{os.path.splitext(new_name)[0]}.json"
        new_full_path = os.path.join(dir_name, new_filename)

        try:
            os.rename(full_path, new_full_path)
            if path.endswith('.json'):
                with open(new_full_path, 'r+', encoding='utf-8') as f:
                    session_data = json.load(f)
                    session_data['title'] = new_name
                    # [Phase 2 Fix] 更新 path 为新的绝对或相对路径
                    session_data['path'] = new_full_path if os.path.isabs(new_full_path) else os.path.relpath(new_full_path, self.sessions_dir).replace('\\', '/')
                    f.seek(0)
                    json.dump(session_data, f, ensure_ascii=False, indent=4)
                    f.truncate()
            else:
                # 文件夹重命名：递归更新内部所有 session 文件的 path 和 parent_lod_selections
                old_path_normalized = full_path.replace('\\', '/')
                new_path_normalized = new_full_path.replace('\\', '/')
                for root, dirs, files in os.walk(new_full_path):
                    for fname in files:
                        if not fname.endswith('.json'):
                            continue
                        filepath = os.path.join(root, fname)
                        try:
                            with open(filepath, 'r+', encoding='utf-8') as f:
                                data = json.load(f)
                                # 保底检查：确认是 session 文件
                                if 'session_id' not in data or 'path' not in data:
                                    continue
                                # 更新 path 字段（处理正反斜杠两种格式）
                                old_file_path = data['path']
                                updated_path = old_file_path.replace('\\', '/').replace(
                                    old_path_normalized, new_path_normalized
                                )
                                # 恢复为原始格式偏好（如果原来是反斜杠就用反斜杠）
                                if '\\' in old_file_path and '/' not in old_file_path:
                                    updated_path = updated_path.replace('/', '\\')
                                data['path'] = updated_path
                                # 更新 parent_lod_selections 中的旧 key
                                lod_sel = data.get('settings', {}).get('context_injection', {}).get('parent_lod_selections', {})
                                if lod_sel:
                                    new_lod = {}
                                    for k, v in lod_sel.items():
                                        new_key = k.replace('\\', '/').replace(
                                            old_path_normalized, new_path_normalized
                                        )
                                        new_lod[new_key] = v
                                    data['settings']['context_injection']['parent_lod_selections'] = new_lod
                                f.seek(0)
                                json.dump(data, f, ensure_ascii=False, indent=4)
                                f.truncate()
                        except (json.JSONDecodeError, IOError) as e:
                            print(f"[SessionManager] 重命名后更新 {filepath} 失败: {e}")
            return True
        except Exception as e:
            print(f"[SessionManager] 重命名 project 节点时出错: {e}")
            if os.path.exists(new_full_path) and not os.path.exists(full_path):
                os.rename(new_full_path, full_path)
            return False
    
    def read_project_file(self, path: str, file_type: str = 'summary') -> dict | None:
        """读取项目文件夹下的特定文件 (summary.md 或 context.manifest)"""
        if not path: return None
        folder_path = self._get_full_path(path)
        filename = "summary.md" if file_type == 'summary' else "context.manifest"
        full_path = os.path.join(folder_path, filename)

        if not os.path.exists(full_path):
            # 如果文件不存在,返回空内容,但不报错,方便前端创建
            return {"metadata": {}, "content": "" if file_type == 'summary' else "# Context Manifest\n# Add relative file paths here, one per line.\n"}

        try:
            if file_type == 'summary':
                post = frontmatter.load(full_path)
                return {"metadata": post.metadata, "content": post.content}
            else:
                # Manifest 文件目前作为纯文本处理
                with open(full_path, 'r', encoding='utf-8') as f:
                    return {"metadata": {}, "content": f.read()}
        except Exception as e:
            print(f"[SessionManager] 读取文件 ({full_path}) 时出错: {e}")
            return None

    def write_project_file(self, path: str, content: str, file_type: str = 'summary') -> bool:
        """写入项目文件夹下的特定文件"""
        if not path: return False
        folder_path = self._get_full_path(path)
        filename = "summary.md" if file_type == 'summary' else "context.manifest"
        full_path = os.path.join(folder_path, filename)
        
        os.makedirs(os.path.dirname(full_path), exist_ok=True)

        try:
            if file_type == 'summary':
                # Summary 需要保留 Frontmatter
                metadata = {}
                if os.path.exists(full_path):
                    try: metadata = frontmatter.load(full_path).metadata
                    except: pass
                new_post = frontmatter.Post(content, **metadata)
                with open(full_path, 'wb') as f:
                    frontmatter.dump(new_post, f)
            else:
                # Manifest 直接覆盖写入
                with open(full_path, 'w', encoding='utf-8') as f:
                    f.write(content)
            return True
        except Exception as e:
            print(f"[SessionManager] 写入文件 ({full_path}) 时出错: {e}")
            return False
    
    def delete_project_file(self, path: str, file_type: str) -> bool:
        """物理删除项目文件"""
        if not path: return False
        folder_path = self._get_full_path(path)
        filename = "summary.md" if file_type == 'summary' else "context.manifest"
        full_path = os.path.join(folder_path, filename)

        if os.path.exists(full_path):
            try:
                os.remove(full_path)
                print(f"[SessionManager] Deleted {file_type}: {full_path}")
                return True
            except Exception as e:
                print(f"[SessionManager] Error deleting {full_path}: {e}")
                return False
        return True # 文件本来就不存在也算成功

    def save_media(self, session_id, image_data_list):
        """
        将 Base64 图片列表保存到磁盘.
        返回保存后的相对路径列表.
        """
        import base64
        saved_attachments = []
        # 建立 session 专属的媒体文件夹
        media_dir = os.path.join(self.sessions_dir, "media", session_id)
        os.makedirs(media_dir, exist_ok=True)

        for img in image_data_list:
            file_ext = img['mime'].split('/')[-1]
            filename = f"img_{uuid.uuid4().hex[:8]}.{file_ext}"
            filepath = os.path.join(media_dir, filename)

            try:
                with open(filepath, "wb") as f:
                    f.write(base64.b64decode(img['data']))
                
                # 存储相对于 sessions_dir 的路径,方便跨平台迁移
                rel_path = os.path.relpath(filepath, self.sessions_dir).replace('\\', '/')
                saved_attachments.append({
                    "type": "image",
                    "path": rel_path,
                    "mime": img['mime']
                })
            except Exception as e:
                print(f"[SessionManager] Failed to save image: {e}")
        
        return saved_attachments
        
    def create_branch_session(self, source_session_id: str, message_index: int, workspace: str, source_path: str = None) -> dict | None:
        """
        从原会话的指定消息处创建分支会话。
        保留 message_index 及以上的所有消息，重置 agent 内部状态，
        复制 settings，生成新 title 和 session_id。
        """
        # 用 path 加载以支持 project 模式的树状目录结构
        source_session = self.load_session(source_session_id, workspace=workspace, path=source_path)

        if not source_session:
            print(f"[SessionManager] Branch failed: cannot load source session {source_session_id}")
            return None

        # 1. 生成新 session_id
        new_session_id = f"{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"

        # 2. 扫描同级目录，确定 Branch 序号
        source_path = source_session.get('path', '')
        source_dir = os.path.dirname(self._get_full_path(source_path)) if source_path else os.path.join(self.sessions_dir, workspace)
        original_title = source_session.get('title', 'Branch')
        
        import re
        existing_branches = []
        branch_pattern = re.compile(rf'^{re.escape(original_title)} \(Branch (\d+)\)')
        for fname in os.listdir(source_dir):
            if fname.endswith('.json'):
                try:
                    filepath = os.path.join(source_dir, fname)
                    with open(filepath, 'r', encoding='utf-8') as f:
                        data = json.load(f)
                    title = data.get('title', '')
                    match = branch_pattern.match(title)
                    if match:
                        existing_branches.append(int(match.group(1)))
                except Exception:
                    pass
        branch_number = max(existing_branches) + 1 if existing_branches else 1
        new_title = f"{original_title} (Branch {branch_number})"

        # 预加载 agent 列表，供后续 llm_context 生成和 agent_data 重置使用
        all_agents = {a['id']: a for a in self.get_agent_list()}

        # 3. 截断聊天历史
        new_chat_history = []
        for msg in source_session.get('chat_history', []):
            if msg is None:
                new_chat_history.append(None)
            elif msg.get('index_id') is not None and msg['index_id'] <= message_index:
                new_chat_history.append(msg)
            else:
                break  # 一旦超过message_index就停止复制
        # 从 chat_history 重新生成 llm_context，而非从原会话复制
        new_llm_context = []
        for msg in new_chat_history:
            if msg is None:
                continue
            role = msg.get('role')
            if role == 'user':
                sender = msg.get('sender_id', 'User')
                new_llm_context.append({
                    'role': 'user',
                    'name': sender,
                    'content': f"[{sender}]: {msg.get('content', '')}",
                    'index_id': msg.get('index_id'),
                    'timestamp': msg.get('timestamp')
                })
            elif role == 'assistant':
                agent_id = msg.get('agent_id', 'unknown')
                agent_info = all_agents.get(agent_id, {})
                agent_display_name = agent_info.get('name', agent_id)
                new_llm_context.append({
                    'role': 'assistant',
                    'name': agent_id,
                    'content': f"[{agent_display_name}]: {msg.get('content', '')}",
                    'index_id': msg.get('index_id'),
                    'timestamp': msg.get('timestamp')
                })

        # 4. 截断 pinned_messages
        new_pinned = [msg for msg in source_session.get('metadata', {}).get('pinned_messages', [])
                      if msg.get('index_id') is not None and msg['index_id'] <= message_index]

        # 5. 重置 agent_data
        active_agent_ids = source_session.get('metadata', {}).get('active_agent_ids', [])
        new_agent_data = {}
        for aid in active_agent_ids:
            agent_json = all_agents.get(aid, {})
            agent_config = agent_json.get('config', {})
            initial_private_state = agent_config.get('initial_private_state', '')
            new_agent_data[aid] = {
                'private_state': initial_private_state,
                'session_summary': ''
            }

        # 6. 构造新会话路径
        # 新文件放在和原会话同一目录
        new_filename = f"{new_session_id}.json"
        # 判断原路径是内部还是外部
        if os.path.isabs(source_path):
            # 外部项目：绝对路径，文件放在 .ai_hub 目录下
            new_full_path = os.path.join(source_dir, new_filename)
            new_path = os.path.normpath(new_full_path)
        else:
            # 内部项目：相对于 sessions_dir 的路径
            new_rel_path = os.path.join(os.path.dirname(source_path), new_filename).replace('\\', '/')
            new_path = new_rel_path

        # 7. 组装新会话数据
        new_session = {
            'session_id': new_session_id,
            'path': new_path,
            'title': new_title,
            'parent_session_id': source_session_id,
            'created_at': datetime.now(timezone.utc).isoformat(),
            'modified_at': datetime.now(timezone.utc).isoformat(),
            'settings': source_session.get('settings', {}).copy(),
            'chat_history': new_chat_history,
            'llm_context': new_llm_context,
            'metadata': {
                'active_agent_ids': active_agent_ids,
                'agent_data': new_agent_data,
                'director_sees_private_states': source_session.get('metadata', {}).get('director_sees_private_states', True),
                'turn_count': message_index,
                'director_notes': [],
                'pinned_messages': new_pinned,
                'public_shared_summary': ''
            }
        }

        # --- PROBE: 记录新 branch session 的 chat_history 索引分布 ---
        probe_log_path = os.path.join(self.sessions_dir, '..', 'logs', 'branch_probe.log')
        with open(probe_log_path, 'a', encoding='utf-8') as pf:
            pf.write(f"\n{'='*60}\n")
            pf.write(f"Branch from {source_session_id} at message_index={message_index}\n")
            pf.write(f"New session: {new_session_id}\n")
            pf.write(f"New title: {new_title}\n\n")
            pf.write(f"--- New chat_history (len={len(new_chat_history)}) ---\n")
            for idx, msg in enumerate(new_chat_history):
                if msg is None:
                    pf.write(f"[{idx}] = None\n")
                else:
                    pf.write(f"[{idx}] index_id={msg.get('index_id')}, role={msg.get('role')}, content={str(msg.get('content'))[:100]}\n")
            pf.write(f"\n--- New llm_context (len={len(new_llm_context)}) ---\n")
            for idx, msg in enumerate(new_llm_context):
                pf.write(f"[{idx}] index_id={msg.get('index_id')}, content={str(msg.get('content'))[:100]}\n")
        # --- END PROBE ---
        self.save_session(new_session, workspace=workspace)
        print(f"[SessionManager] Branch session created: {new_title} ({new_session_id})")
        return new_session

    def fork_session(self, source_session_id: str, workspace: str, source_path: str = None) -> dict | None:
        """
        完整复制一个 session，生成独立的副本。
        与 Branch 不同：不截断历史，不重置 agent 状态，完全保留原样。
        新 session 放在与源 session 相同的目录下，标题加 "(Fork N)" 后缀。
        """
        source_session = self.load_session(source_session_id, workspace=workspace, path=source_path)
        if not source_session:
            print(f"[SessionManager] Fork failed: cannot load source session {source_session_id}")
            return None

        # 1. 生成新 session_id
        new_session_id = f"{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"

        # 2. 确定源文件所在目录
        src_path = source_session.get('path', '')
        source_dir = os.path.dirname(self._get_full_path(src_path)) if src_path else os.path.join(self.sessions_dir, workspace)

        # 3. 扫描同级目录，确定 Fork 序号
        original_title = source_session.get('title', 'Fork')
        import re
        existing_forks = []
        fork_pattern = re.compile(rf'^{re.escape(original_title)} \(Fork (\d+)\)')
        for fname in os.listdir(source_dir):
            if fname.endswith('.json'):
                try:
                    filepath = os.path.join(source_dir, fname)
                    with open(filepath, 'r', encoding='utf-8') as f:
                        data = json.load(f)
                    title = data.get('title', '')
                    match = fork_pattern.match(title)
                    if match:
                        existing_forks.append(int(match.group(1)))
                except Exception:
                    pass
        fork_number = max(existing_forks) + 1 if existing_forks else 1
        new_title = f"{original_title} (Fork {fork_number})"

        # 4. Deep copy 整个 session 数据
        new_session = json.loads(json.dumps(source_session))

        # 5. 替换关键字段
        new_session['session_id'] = new_session_id
        new_session['title'] = new_title
        new_session['parent_session_id'] = source_session_id
        new_session['created_at'] = datetime.now(timezone.utc).isoformat()
        new_session['modified_at'] = datetime.now(timezone.utc).isoformat()

        # 6. 构造新文件路径（与源文件同目录）
        new_filename = f"{new_session_id}.json"
        if os.path.isabs(src_path):
            new_full_path = os.path.join(source_dir, new_filename)
            new_path = os.path.normpath(new_full_path)
        else:
            new_rel_path = os.path.join(os.path.dirname(src_path), new_filename).replace('\\', '/')
            new_path = new_rel_path
        new_session['path'] = new_path

        # 7. 保存
        self.save_session(new_session, workspace=workspace)
        print(f"[SessionManager] Fork session created: {new_title} ({new_session_id})")
        return new_session

    BACKUP_LIMIT = 100

    @staticmethod
    def _get_backups_dir(project_root: str) -> str:
        return os.path.join(project_root, '.ai_hub', 'backups')

    @staticmethod
    def _get_manifest_path(project_root: str) -> str:
        return os.path.join(project_root, '.ai_hub', 'backups', 'manifest.json')

    @staticmethod
    def _backup_dirname(session_id: str, message_id: int) -> str:
        return f"{session_id}_{message_id}"

    def _load_manifest(self, project_root: str) -> list[dict]:
        filepath = self._get_manifest_path(project_root)
        if not os.path.exists(filepath):
            return []
        try:
            with open(filepath, 'r', encoding='utf-8') as f:
                data = json.load(f)
            return data.get('entries', [])
        except (json.JSONDecodeError, IOError) as e:
            print(f"[SessionManager] 读取 manifest.json 失败: {e}")
            return []

    def _save_manifest(self, project_root: str, entries: list[dict]):
        filepath = self._get_manifest_path(project_root)
        os.makedirs(os.path.dirname(filepath), exist_ok=True)
        with open(filepath, 'w', encoding='utf-8') as f:
            json.dump({'version': 1, 'entries': entries}, f, ensure_ascii=False, indent=2)

    def get_apply_history(self, project_root: str) -> list[dict]:
        return self._load_manifest(project_root)

    def create_backup(self, project_root: str, session_id: str, message_id: int,
                      files_to_backup: list[tuple[str, str]],
                      created_files: list[str] | None = None) -> list[dict]:
        """
        为一次 apply 操作创建备份。
        files_to_backup: [(file_path, target_file_abs_path), ...]  — 已有文件的备份
        created_files: [file_path, ...]  — 新建的文件（无原内容可备份，回滚时删除）
        返回更新后的 manifest entries。
        """
        entries = self._load_manifest(project_root)
        dirname = self._backup_dirname(session_id, message_id)

        existing = next((e for e in entries if e['session_id'] == session_id and e['message_id'] == message_id), None)

        backup_base = os.path.join(self._get_backups_dir(project_root), dirname)
        os.makedirs(backup_base, exist_ok=True)

        backed_up_paths = []
        for file_path, abs_path in files_to_backup:
            if os.path.isfile(abs_path):
                dest = os.path.join(backup_base, file_path)
                if os.path.exists(dest):
                    continue  # 已备份过，跳过（保持第一次备份 = 原始状态）
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                shutil.copy2(abs_path, dest)
                backed_up_paths.append(file_path)

        # 合并已有的 created_files（来自之前 block 的记录）
        existing_created = []
        meta_path = os.path.join(backup_base, 'metadata.json')
        if os.path.exists(meta_path):
            try:
                with open(meta_path, 'r', encoding='utf-8') as f:
                    old_meta = json.load(f)
                existing_created = old_meta.get('created_files', [])
            except (json.JSONDecodeError, IOError):
                pass

        all_created = list(dict.fromkeys(existing_created + (created_files or [])))

        if not backed_up_paths and not all_created:
            return entries

        metadata = {
            'session_id': session_id,
            'message_id': message_id,
            'timestamp': datetime.now(timezone.utc).isoformat()
        }
        if all_created:
            metadata['created_files'] = all_created

        with open(meta_path, 'w', encoding='utf-8') as f:
            json.dump(metadata, f, ensure_ascii=False, indent=2)

        if not existing:
            entries.append({
                'session_id': session_id,
                'message_id': message_id,
                'path': dirname,
                'timestamp': metadata['timestamp']
            })

        while len(entries) > self.BACKUP_LIMIT:
            removed = entries.pop(0)
            removed_path = os.path.join(self._get_backups_dir(project_root), removed['path'])
            if os.path.exists(removed_path):
                shutil.rmtree(removed_path)
                print(f"[SessionManager] FIFO 淘汰旧备份: {removed['session_id']}#{removed['message_id']}")

        self._save_manifest(project_root, entries)
        return entries

    def find_backup(self, project_root: str, session_id: str, message_id: int) -> dict | None:
        entries = self._load_manifest(project_root)
        for e in entries:
            if e['session_id'] == session_id and e['message_id'] == message_id:
                return e
        return None

    def find_backup_dir(self, project_root: str, session_id: str, message_id: int) -> str | None:
        entry = self.find_backup(project_root, session_id, message_id)
        if not entry:
            return None
        backup_path = os.path.join(self._get_backups_dir(project_root), entry['path'])
        return backup_path if os.path.isdir(backup_path) else None

    def remove_apply_record(self, project_root: str, session_id: str, message_id: int) -> list[dict]:
        entries = self._load_manifest(project_root)
        dirname = self._backup_dirname(session_id, message_id)
        target = os.path.join(self._get_backups_dir(project_root), dirname)
        if os.path.exists(target):
            shutil.rmtree(target)
            print(f"[SessionManager] 回滚后删除备份: {dirname}")
        entries = [e for e in entries if not (e['session_id'] == session_id and e['message_id'] == message_id)]
        self._save_manifest(project_root, entries)
        return entries

    def move_node(self, data: dict) -> bool | list:
        """
        移动一个节点。支持两种目标：
        - 目标是文件夹：物理移动文件到该文件夹，清除 parent_session_id。
        - 目标是 session（.json 文件）：物理移动文件到目标 session 所在文件夹，
          并设置 parent_session_id 为目标 session 的 ID。
        能够处理内部、外部项目之间的混合拖拽。
        若源节点是父级 session，会连同其整棵子树（所有后代 session）一起移动；
        后代之间的 parent_session_id 关系保持不变，LOD 选择随目录链同步重映射。
        成功返回 [(旧完整路径, 新完整路径), ...]，失败返回 False。
        """
        source_path = data.get('source_path')
        dest_path = data.get('dest_path')
        if not source_path or not dest_path:
            print("[MoveNode] Error: Source or destination path is missing.")
            return False

        source_full_path = self._get_full_path(source_path)
        dest_full_path = self._get_full_path(dest_path)

        # --- 前置安全检查 ---
        if not os.path.isfile(source_full_path):
            print(f"[MoveNode] Error: Source '{source_full_path}' is not a file.")
            return False

        # 判断目标是文件夹还是 session 文件
        dest_is_session = dest_full_path.endswith('.json') and os.path.isfile(dest_full_path)

        if dest_is_session:
            # 目标是 session：读取目标 session 的 ID，文件移动到目标所在文件夹
            try:
                with open(dest_full_path, 'r', encoding='utf-8') as f:
                    dest_session_data = json.load(f)
                dest_session_id = dest_session_data.get('session_id')
            except (json.JSONDecodeError, IOError) as e:
                print(f"[MoveNode] Error: Cannot read destination session '{dest_full_path}': {e}")
                return False

            if not dest_session_id:
                print(f"[MoveNode] Error: Destination session has no session_id.")
                return False

            # 防止自引用
            try:
                with open(source_full_path, 'r', encoding='utf-8') as f:
                    source_session_data = json.load(f)
                if source_session_data.get('session_id') == dest_session_id:
                    print("[MoveNode] Error: Cannot attach a session to itself.")
                    return False
                # 祖先链检查：防止循环引用
                if self._is_ancestor(source_full_path, dest_session_id):
                    print("[MoveNode] Error: Circular reference detected.")
                    return False
            except (json.JSONDecodeError, IOError):
                pass

            dest_folder_full_path = os.path.dirname(dest_full_path)
            new_parent_session_id = dest_session_id
        else:
            # 目标是文件夹
            if not os.path.isdir(dest_full_path):
                print(f"[MoveNode] Error: Destination '{dest_full_path}' is not a directory.")
                return False
            dest_folder_full_path = dest_full_path
            new_parent_session_id = None

        # 防止把文件夹移入自身子目录；对文件（session）不适用——文件在目标文件夹内是正常操作
        if not dest_is_session and os.path.isdir(source_full_path) and source_full_path.startswith(dest_folder_full_path + os.sep):
            print(f"[MoveNode] Error: Cannot move a folder into itself or a child directory.")
            return False

        # --- 收集整棵子树（含根节点），跨目录时一起物理移动 ---
        subtree_files = self._collect_subtree_files(source_full_path)
        source_dir = os.path.dirname(source_full_path)
        same_folder = os.path.normpath(source_dir) == os.path.normpath(dest_folder_full_path)

        if not same_folder:
            # 冲突预检：目标目录不允许出现与子树同名的文件，避免静默覆盖
            for fpath in subtree_files:
                target_path = os.path.join(dest_folder_full_path, os.path.basename(fpath))
                if os.path.exists(target_path):
                    print(f"[MoveNode] Error: Destination already contains '{os.path.basename(fpath)}'. Aborting move of whole subtree.")
                    return False

        old_folder_normalized = source_dir.replace('\\', '/')
        new_folder_normalized = os.path.normpath(dest_folder_full_path).replace('\\', '/')

        try:
            # 1. 跨目录时逐文件移动；同目录时只有根节点需要改写（重设 parent）
            files_to_process = [source_full_path] if same_folder else subtree_files
            moved_pairs = []
            processed_pairs = []
            original_contents = {}

            # 2. 判断目标是内部还是外部,以决定如何写入新的 path
            is_dest_internal = os.path.abspath(dest_folder_full_path).startswith(os.path.abspath(self.sessions_dir))

            for index, fpath in enumerate(files_to_process):
                # 移动前缓存原始内容，失败回滚时按原样复原
                with open(fpath, 'r', encoding='utf-8') as f:
                    original_contents[fpath] = f.read()

                if same_folder:
                    new_full_path = fpath
                else:
                    new_full_path = shutil.move(fpath, dest_folder_full_path)
                    moved_pairs.append((fpath, new_full_path))
                processed_pairs.append((fpath, new_full_path))

                if is_dest_internal:
                    new_path_for_json = os.path.relpath(new_full_path, self.sessions_dir)
                else:
                    new_path_for_json = os.path.normpath(new_full_path)

                new_path_for_json = new_path_for_json.replace('\\', '/')

                # 3. 更新文件内部的 path；根节点重设 parent，后代保持原关系
                with open(new_full_path, 'r+', encoding='utf-8') as f:
                    session_data = json.load(f)
                    session_data['path'] = new_path_for_json
                    if index == 0:
                        if new_parent_session_id:
                            session_data['parent_session_id'] = new_parent_session_id
                        else:
                            session_data.pop('parent_session_id', None)
                    if not same_folder:
                        self._remap_lod_selections(session_data, old_folder_normalized, new_folder_normalized)
                    f.seek(0)
                    json.dump(session_data, f, ensure_ascii=False, indent=4)
                    f.truncate()

            print(f"[MoveNode] Moved {len(files_to_process)} session(s) (subtree rooted at '{os.path.basename(source_full_path)}') → '{dest_folder_full_path}'. parent_session_id={new_parent_session_id}")
            return processed_pairs

        except Exception as e:
            print(f"[SessionManager] 移动子树时发生错误: {e}")
            # 逆序回滚：移回已移动的文件，并复原其原始内容
            for old_path, new_path in reversed(moved_pairs):
                try:
                    if os.path.exists(new_path) and not os.path.exists(old_path):
                        shutil.move(new_path, old_path)
                    original_content = original_contents.get(old_path)
                    if original_content is not None:
                        with open(old_path, 'w', encoding='utf-8') as f:
                            f.write(original_content)
                except (OSError, IOError) as rollback_e:
                    print(f"[MoveNode] Rollback failed for '{new_path}': {rollback_e}")
            return False

    def _collect_subtree_files(self, root_file_path: str) -> list:
        """
        收集以 root_file_path 为根的整棵会话子树的文件路径（含根节点自身）。
        会话树的父子关系通过 parent_session_id 维护，子节点与父节点位于同一物理目录。
        返回 BFS 层序的绝对路径列表；根节点始终在下标 0。
        """
        try:
            with open(root_file_path, 'r', encoding='utf-8') as f:
                root_data = json.load(f)
            root_session_id = root_data.get('session_id')
        except (json.JSONDecodeError, IOError):
            return [root_file_path]

        if not root_session_id:
            return [root_file_path]

        source_dir = os.path.dirname(root_file_path)

        # 单次扫描目录：session_id → 文件路径，parent_session_id → 直接子节点列表
        id_to_path = {}
        children_map = {}
        try:
            for fname in os.listdir(source_dir):
                if not fname.endswith('.json'):
                    continue
                fpath = os.path.join(source_dir, fname)
                try:
                    with open(fpath, 'r', encoding='utf-8') as f:
                        data = json.load(f)
                except (json.JSONDecodeError, IOError):
                    continue
                sid = data.get('session_id')
                if not sid:
                    continue
                id_to_path[sid] = fpath
                parent_id = data.get('parent_session_id')
                if parent_id:
                    children_map.setdefault(parent_id, []).append(sid)
        except OSError:
            return [root_file_path]

        # BFS 向下遍历，收集所有后代
        subtree_files = [root_file_path]
        queue = [root_session_id]
        visited = {root_session_id}
        while queue:
            current_id = queue.pop(0)
            for child_id in children_map.get(current_id, []):
                if child_id in visited:
                    continue
                visited.add(child_id)
                child_path = id_to_path.get(child_id)
                if child_path:
                    subtree_files.append(child_path)
                queue.append(child_id)

        return subtree_files

    def _remap_lod_selections(self, session_data: dict, old_folder_normalized: str, new_folder_normalized: str):
        """
        把 parent_lod_selections 中指向旧目录的 key 重映射到新目录。
        与 rename_node 的文件夹重命名逻辑保持一致：路径统一正斜杠，子串替换。
        移动后会话的祖先目录链发生了变化，若不同步替换，LOD 注入会指向已失效的路径。
        """
        lod_sel = session_data.get('settings', {}).get('context_injection', {}).get('parent_lod_selections')
        if not lod_sel:
            return
        new_lod = {}
        for k, v in lod_sel.items():
            new_lod[k.replace('\\', '/').replace(old_folder_normalized, new_folder_normalized)] = v
        session_data['settings']['context_injection']['parent_lod_selections'] = new_lod

    def _is_ancestor(self, session_file_path: str, target_session_id: str) -> bool:
        """
        检查 target_session_id 是否是 session_file_path 所指 session 的祖先。
        用于防止循环引用：如果 target 已经是 source 的后代，则不能把 source 挂到 target 下。
        从 target 向上遍历 parent 链，如果能回到 source 的 session_id，则为循环。
        """
        try:
            with open(session_file_path, 'r', encoding='utf-8') as f:
                source_data = json.load(f)
            source_session_id = source_data.get('session_id')
        except (json.JSONDecodeError, IOError):
            return False

        if not source_session_id:
            return False

        # 从 target 向上遍历祖先链（最多 50 层防止无限循环）
        current_id = target_session_id
        source_dir = os.path.dirname(session_file_path)
        visited = set()
        for _ in range(50):
            if current_id in visited:
                return True  # 链本身有循环
            visited.add(current_id)
            if current_id == source_session_id:
                return True
            # 在同文件夹中找到 current_id 对应的 session 文件，读取其 parent
            current_file = self._find_session_file_by_id(source_dir, current_id)
            if not current_file:
                break
            try:
                with open(current_file, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                current_id = data.get('parent_session_id')
                if not current_id:
                    break
            except (json.JSONDecodeError, IOError):
                break
        return False

    def _find_session_file_by_id(self, directory: str, session_id: str) -> str | None:
        """在指定目录中查找 session_id 对应的 .json 文件路径。"""
        try:
            for fname in os.listdir(directory):
                if not fname.endswith('.json'):
                    continue
                fpath = os.path.join(directory, fname)
                try:
                    with open(fpath, 'r', encoding='utf-8') as f:
                        data = json.load(f)
                    if data.get('session_id') == session_id:
                        return fpath
                except (json.JSONDecodeError, IOError):
                    continue
        except OSError:
            pass
        return None