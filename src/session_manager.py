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

    def _get_full_path(self, path: str) -> str:
        """[Phase 2 Helper] 统一处理路径,区分绝对和相对路径."""
        if os.path.isabs(path):
            return os.path.normpath(path)
        return os.path.join(self.sessions_dir, path)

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
        
        try:
            send2trash(full_path)
            print(f"[SessionManager] 节点 {full_path} 已被发送到回收站.")
            return True
        except Exception as e:
            print(f"[SessionManager] 发送节点 {full_path} 到回收站时发生错误: {e}")
            return False

    def create_folder(self, path: str, is_absolute_path: bool = False) -> bool:
        if not path: return False
        
        full_path = path if is_absolute_path else os.path.join(self.sessions_dir, path)

        try:
            os.makedirs(full_path, exist_ok=True)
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

    # --- get_session_list and _build_project_tree from Phase 1 (no changes needed) ---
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
                    node = {
                        "name": project_name,
                        "path": os.path.normpath(ai_hub_path),
                        "type": "folder",
                        "children": self._build_project_tree(ai_hub_path, root_is_absolute=True)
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
                        node = {
                            "name": entry.name,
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
                                "workflow_id": data.get("settings", {}).get("workflow_id")
                            }
                            tree.append(session_node)
                        except Exception as e:
                            print(f"[SessionManager] Error loading session file {entry.path}: {e}")
        except OSError as e:
            print(f"[SessionManager] Error scanning directory {root_path}: {e}")
        tree.sort(key=lambda x: (x['type'] != 'folder', x['name'].lower()))
        return tree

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
                "pinned_messages": []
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
        
    def move_node(self, data: dict) -> bool:
        """
        [Phase 3] 移动一个节点(目前只支持文件移动到文件夹).
        能够处理内部、外部项目之间的混合拖拽.
        """
        source_path = data.get('source_path')
        dest_path = data.get('dest_path')
        if not source_path or not dest_path:
            print("[MoveNode] Error: Source or destination path is missing.")
            return False

        source_full_path = self._get_full_path(source_path)
        dest_folder_full_path = self._get_full_path(dest_path)

        # --- 前置安全检查 ---
        if not os.path.isfile(source_full_path):
            print(f"[MoveNode] Error: Source '{source_full_path}' is not a file.")
            return False
        if not os.path.isdir(dest_folder_full_path):
            print(f"[MoveNode] Error: Destination '{dest_folder_full_path}' is not a directory.")
            return False
        if source_full_path.startswith(dest_folder_full_path):
            print(f"[MoveNode] Error: Cannot move a file into itself or a child directory.")
            return False

        try:
            # 1. 移动文件
            new_full_path = shutil.move(source_full_path, dest_folder_full_path)
            
            # 2. [核心逻辑] 判断目标是内部还是外部,以决定如何写入新的 path
            is_dest_internal = os.path.abspath(dest_folder_full_path).startswith(os.path.abspath(self.sessions_dir))

            if is_dest_internal:
                # 如果目标是内部项目,新的 path 必须是相对于 sessions_dir 的相对路径
                new_path_for_json = os.path.relpath(new_full_path, self.sessions_dir)
            else:
                # 如果目标是外部项目,新的 path 必须是绝对路径
                new_path_for_json = os.path.normpath(new_full_path)

            new_path_for_json = new_path_for_json.replace('\\', '/')

            # 3. 更新被移动文件内部的 path 字段
            with open(new_full_path, 'r+', encoding='utf-8') as f:
                session_data = json.load(f)
                session_data['path'] = new_path_for_json
                f.seek(0)
                json.dump(session_data, f, ensure_ascii=False, indent=4)
                f.truncate()
            
            print(f"[MoveNode] Moved '{os.path.basename(source_full_path)}' to '{dest_folder_full_path}'. Updated internal path to '{new_path_for_json}'.")
            return True

        except Exception as e:
            print(f"[SessionManager] 移动节点时发生错误: {e}")
            # 尝试回滚
            new_file_path_at_dest = os.path.join(dest_folder_full_path, os.path.basename(source_full_path))
            if not os.path.exists(source_full_path) and os.path.exists(new_file_path_at_dest):
                shutil.move(new_file_path_at_dest, source_full_path)
                print("[MoveNode] Rollback attempted.")
            return False