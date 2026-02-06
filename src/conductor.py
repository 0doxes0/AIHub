# src/conductor.py

import json
import threading
import re
import uuid
import os
import pyperclip
import zerorpc
from datetime import datetime, timezone
from gevent import queue as gevent_queue
from gevent import spawn
from gevent import joinall
from gevent import sleep as gevent_sleep
from gevent.lock import Semaphore
from .utils.text_processing import segment_text_into_id_tagged_fragments

from .executors.stt_executor import STTExecutor
from .executors.tts_executor import TTSExecutor
from .session_manager import SessionManager

from pathlib import Path
import os
import sys
sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))

# Switch APIs
#from .executors.llm_executor import LLMExecutor
#from config import POE_LLM_MODELS as LLM_MODELS
from .executors.gemini_executor import LLMExecutor
from config import GEMINI_LLM_MODELS as LLM_MODELS

class Conductor:
    @staticmethod
    def _robust_format_prompt(template_path: str, variables: dict) -> str:
        """
        一个健壮的、可预测的模板格式化函数,用于替代 .format_map().
        它会先验证占位符,然后用简单的 str.replace() 进行替换.
        """
        try:
            with open(template_path, 'r', encoding='utf-8') as f:
                template_content = f.read()
        except FileNotFoundError:
            raise ValueError(f"模板文件未找到: {template_path}")

        # 1. 验证占位符
        found_placeholders = set(re.findall(r'\{\{(.*?)\}\}', template_content))
        expected_keys = set(variables.keys())

        if expected_keys != found_placeholders:
            missing = expected_keys - found_placeholders
            extra = found_placeholders - expected_keys
            error_msg = f"模板 '{template_path}' 校验失败. "
            if missing:
                error_msg += f"缺失占位符: {missing}. "
            if extra:
                error_msg += f"多余占位符: {extra}."
            raise ValueError(error_msg)

        # 2. 逐一替换
        processed_content = template_content
        for key, value in variables.items():
            # 确保 value 是字符串,这是 str.replace 的要求
            processed_content = processed_content.replace(f"{{{{{key}}}}}", str(value))
        
        return processed_content
    

    def __init__(self, socketio_instance=None, command_queue=None):
        # --- 第一阶段:基础属性和服务的初始化 ---
        self.socketio = socketio_instance
        self.command_queue = command_queue
        self.stop_event = threading.Event()
        
        self.rpc_server = zerorpc.Server(self)
        self.rpc_server.bind("tcp://127.0.0.1:4244")

        self.session_manager = SessionManager()
        
        # [关键修正] 将所有属性定义提前
        self.active_workspace = 'roleplay'
        self.default_agent_id = 'kokoro'
        self.current_session = None
        self.current_session_path = None
        self.current_session_agents = {}
        self.current_session_settings = {}
        
        self.auto_reply_enabled = False
        self.interaction_mode = 'dictation'
        
        # [关键修正] 先加载设置,再使用它们
        self.global_settings = {}
        self.load_global_settings()
        
        self.global_model_override = self.global_settings.get('global_llm_override', {}).get('enabled', False)
        self.global_llm_model = self.global_settings.get('global_llm_override', {}).get('model', next(iter(LLM_MODELS.keys())))
        
        # 队列和锁的初始化
        self.stt_to_conductor_queue = gevent_queue.Queue()
        self.conductor_to_llm_queue = gevent_queue.Queue()
        self.llm_to_conductor_queue = gevent_queue.Queue()
        self.conductor_to_background_llm_queue = gevent_queue.Queue()
        self.background_llm_to_conductor_queue = gevent_queue.Queue()
        
        self.stt_executor = None # 稍后在 start() 中实例化
        self.tts_executor = None # 稍后在 start() 中实例化
        self.stt_state = 'IDLE'
        self.previous_stt_state = 'IDLE'
        
        self.memory_compression_lock = Semaphore(1)
        self.active_memory_compression_job = None
        
        self.last_tts_status = {'state': 'IDLE', 'current_index': -1, 'total_sentences': 0}
        
        self.tts_task_queue = gevent_queue.Queue()
        self.tts_lock = Semaphore(1)
        self.current_tts_task = None

        self.pending_responses = {}

        # --- 第二阶段:加载初始数据 (现在所有依赖都已就绪) ---
        sessions_list = self.session_manager.get_session_list(workspace=self.active_workspace)
        if not sessions_list:
            print("[Conductor] 未找到任何会话,正在创建并保存初始会话")
            # [修正] create_new_session_data 现在需要 workspace
            initial_session_data = self.session_manager.create_new_session_data(
                agent_ids=[self.default_agent_id], 
                workspace=self.active_workspace
            )
            if not initial_session_data:
                raise ValueError("无法创建初始会话.")
            self.session_manager.save_session(initial_session_data, workspace=self.active_workspace)
            session_to_load_id = initial_session_data['session_id']
        else:
            session_to_load_id = sessions_list[0]['session_id']

        # [关键修正] 在 __init__ 中,我们只加载数据,不触发网络事件
        # 因为 socketio 客户端此时可能还没连接.
        print(f"[Conductor Init] 准备加载初始会话: {session_to_load_id}")
        initial_session = self.session_manager.load_session(session_id=session_to_load_id, workspace=self.active_workspace)
        if not initial_session:
            raise ValueError(f"启动时无法加载会话 {session_to_load_id}.")
        
        # 手动设置初始状态,而不是调用重度依赖网络的 load_session
        self.current_session = initial_session
        self.current_session_path = initial_session.get('path')
        self.current_session_settings = initial_session.get('settings', {})
        active_agent_ids = initial_session.get('metadata', {}).get('active_agent_ids', [])
        all_agents_map = {agent['id']: agent for agent in self.session_manager.get_agent_list()}
        for agent_id in active_agent_ids:
            if agent_id in all_agents_map:
                self.current_session_agents[agent_id] = all_agents_map[agent_id]

        print(f"[Conductor] 初始会话 {session_to_load_id} 数据已加载到内存.")

        # --- 第三阶段:打印诊断信息 ---
        print("-" * 50)
        print("[Conductor Init Probe] 系统可用的 Agents:")
        # all_agents 已经获取过了
        if all_agents_map:
            for agent in all_agents_map.values():
                print(f"  - ID: {agent['id']}, Name: {agent['name']}, Workspace: {agent.get('workspace')}")
        else:
            print("  - 未找到任何 Agent.")
        print("-" * 50)
    
    def seek_to_segment(self, data: dict):
        """处理跳转播放请求."""
        segment_id = data.get('segment_id')
        if segment_id:
            print(f"[Conductor] 收到跳转播放请求,目标ID: {segment_id}", flush=True)
            self.tts_executor.seek_and_play(segment_id)
    
    def handle_stt_state_update(self, state: str):
        """处理来自 STTExecutor 的状态更新."""
        if state in ['IDLE', 'LISTENING', 'PROCESSING'] and self.stt_state != state:
            self.previous_stt_state = self.stt_state
            self.stt_state = state
            print(f"[Conductor] STT 状态更新为: {self.stt_state}")
            self.socketio.emit('stt_state_changed', {'state': self.stt_state})
            
            if self.stt_state == 'IDLE' and self.previous_stt_state == 'PROCESSING':
                self.socketio.emit('play_notification_sound', {'sound_name': 'stt_finished'})
                print("[Conductor] 发送STT完成提示音命令.")

    def handle_stt_result(self, text: str):
        """处理来自 STTExecutor 的最终转写结果."""
        if text and text.strip():
            print(f"[Conductor] 从 STT Executor 收到最终结果: {text}")
            self.socketio.emit('append_to_input_box', {'text': text + ' '})
    
    def submit_external_command(self, command: str):
        """由外部服务(如热键服务)调用的方法,用于提交命令."""
        if command in ["execute_external_paste", "execute_send_message"]:
            print(f"[Conductor] 从外部服务收到命令: {command}")
            self.command_queue.put(command)
        return "OK"
    
    def start(self):
        print("[Conductor] 正在启动所有执行者 Greenlets")
        
        self.greenlets = []
        
        #    启动内部 RPC 服务器
        self.rpc_server_greenlet = spawn(self.rpc_server.run)
        print("[Conductor] 内部 RPC 服务器已在端口 4244 启动.")
        
        # 传入 self 以便 Executor 访问 global_settings
        self.stt_executor = STTExecutor(self.stt_to_conductor_queue, self.stop_event, self)
        self.greenlets.append(spawn(self.stt_executor.run))

        self.llm_executor_instance = LLMExecutor(self.conductor_to_llm_queue, self.llm_to_conductor_queue, self.stop_event, self.socketio)
        self.greenlets.append(spawn(self.llm_executor_instance.run))
        
        # --- 启动后台LLM执行器 ---
        background_llm_executor = LLMExecutor(
            self.conductor_to_background_llm_queue, 
            self.background_llm_to_conductor_queue, 
            self.stop_event, 
            self.socketio
        )
        self.greenlets.append(spawn(background_llm_executor.run))

        # TTSExecutor 传入 self
        self.tts_executor = TTSExecutor(self)
        self.tts_executor.update_settings(self.global_settings.get('audio', {}))

        self.greenlets.append(spawn(self.run))
        self.greenlets.append(spawn(self._tts_task_processor))
    
        print("[Conductor] 所有 Greenlets 已启动.")
        
    
    def update_global_setting(self, key: str, value):
        """
        [新方法] 统一处理全局设置更新逻辑.
        """
        print(f"[Conductor] 更新全局设置: {key} -> {value}")
        self._update_nested_dict(self.global_settings, key, value)

        # 1. 处理模型覆盖逻辑
        if key == 'global_llm_override.enabled':
            self.global_model_override = value
        elif key == 'global_llm_override.model':
            self.global_llm_model = value
        
        # 2. 处理导演设置
        elif key == 'director.invocation_interval':
            self.director_invocation_interval = value
        elif key == 'director.model':
            self.director_model = value

        # 3. 处理服务同步 (拔插核心)
        elif key == 'stt_model':
            if self.stt_executor:
                self.stt_executor.sync_with_config()
        elif key == 'tts_model':
            if self.tts_executor:
                self.tts_executor.sync_with_config()

        # 4. 处理音频设置推送
        if key.startswith('audio.') and self.tts_executor:
            self.tts_executor.update_settings(self.global_settings.get('audio', {}))

        self.save_global_settings()
        self.socketio.emit('global_settings_changed', self.global_settings)
        
        
    # --- 核心调度逻辑 ---
    def _tts_task_processor(self):
        """
        [新方法] 这个 Greenlet 是 Conductor 内部的 TTS 任务处理器.
        它以串行方式处理队列中的任务.
        """
        while not self.stop_event.is_set():
            # 1. 从队列中阻塞式地获取一个任务
            task = self.tts_task_queue.get()

            # --- 全局拦截点 ---
            # 如果全局设置中 TTS 已禁用,直接丢弃任务,不触发任何后续逻辑
            if self.global_settings.get('tts_model') == 'None':
                print("[Conductor-TTS] Global TTS is disabled. Dropping task.")
                continue
            
            # 追踪当前任务
            self.current_tts_task = task
            
            # 2. 获取锁,确保上一个任务的物理播放已经结束
            print("[Conductor-TTS] 等待获取TTS物理播放锁")
            self.tts_lock.acquire()
            print("[Conductor-TTS] 锁已获取.开始处理新任务.")

            # 3. 执行播放命令
            segments = task.get('segments', [])
            self.tts_executor.load_and_play(segments) # 命令哑巴播放器开始工作

            # 4. 等待播放结束.这是通过轮询状态实现的.
            # 这是将控制权留在Conductor的关键.
            if segments: # 只有在有内容播放时才需要等待
                while not self.stop_event.is_set():
                    status = self.tts_executor.get_status()
                    # 当播放器报告IDLE时,我们认为它已播完
                    if status and status.get('state') == 'IDLE':
                        print("[Conductor-TTS] 检测到播放结束.")
                        break
                    gevent_sleep(0.2) # 等待时让出控制权
                    
            
            if self.current_tts_task == task:
                self.current_tts_task = None

            # 5. 释放锁,让下一个任务可以开始
            print("[Conductor-TTS] 释放TTS物理播放锁.")
            self.tts_lock.release()
            

    def _assemble_context(self, agent_package: dict, session: dict) -> tuple[list, str]:
        """
        v5.1: 植入诊断探针,追踪 workflow prompt 的加载流程.
        """
        print("\n--- [Context Assembly] Start ---") # 探针:开始组装

        global_override_enabled = self.global_settings.get('global_llm_override', {}).get('enabled', False)
        global_override_model = self.global_settings.get('global_llm_override', {}).get('model')
        
        model_to_use = global_override_model if global_override_enabled else agent_package.get('llm_model', next(iter(LLM_MODELS.keys())))
        model_info = LLM_MODELS.get(model_to_use, {})
        model_specific_prompt = model_info.get("model_specific_prompt", "")

        try:
            with open('prompts/system_prompt_global.txt', 'r', encoding='utf-8') as f:
                SYSTEM_PROMPT_GLOBAL = f.read()
        except FileNotFoundError:
            SYSTEM_PROMPT_GLOBAL = ""
            
        # --- 探针:追踪 Workflow Prompt 加载 ---
        workflow_id = self.current_session_settings.get('workflow_id')
        print(f"[Context Assembly] 1. 从 session_settings 读取 workflow_id: '{workflow_id}'")

        workflow_prompt_content = ""
        if workflow_id:
            workflow_config = self.session_manager.load_workflow_config(workflow_id)
            if workflow_config:
                context_prompt_id = workflow_config.get('context_prompt_id')
                print(f"[Context Assembly] 2. 从 workflow_config 读取 context_prompt_id: '{context_prompt_id}'")
                if context_prompt_id:
                    workflow_prompt_content = self.session_manager.get_prompt_content('workflows', context_prompt_id)
                    print(f"[Context Assembly] 3. 加载的 workflow_prompt 内容长度: {len(workflow_prompt_content)}")
            else:
                print(f"[Context Assembly] [WARN] load_workflow_config('{workflow_id}') 返回 None")
        # --- 探针结束 ---
        
                
        # --- 动态层级上下文注入 ---
        hierarchical_context_str = ""
        if self.active_workspace == 'project' and self.current_session_path:
            try:
                injection_settings = self.current_session_settings.get('context_injection', {})
                lod_selections = injection_settings.get('parent_lod_selections', {})

                # 使用 resolve() 获取绝对路径以处理外部挂载
                session_full_path = Path(self.session_manager._get_full_path(self.current_session_path)).resolve()
                
                # 确定停止边界 (逻辑参考 _calculate_parent_lod_info)
                stop_at_path = None
                if os.path.isabs(self.current_session_path):
                    try:
                        ai_hub_index = session_full_path.parts.index('.ai_hub')
                        stop_at_path = Path(*session_full_path.parts[:ai_hub_index])
                    except ValueError: pass
                else:
                    stop_at_path = Path(self.session_manager.sessions_dir).resolve() / 'projects'

                parent_contexts = []
                current_path = session_full_path.parent

                # 向上遍历直到到达边界
                while current_path and current_path != stop_at_path.parent and (stop_at_path in current_path.parents or current_path == stop_at_path):
                    path_key = str(current_path).replace('\\', '/')
                    
                    doc_data = self.session_manager.read_project_file(path_key, file_type='summary')
                    if doc_data and doc_data.get('metadata'):
                        lod_map = doc_data['metadata'].get('lod_map', [])
                        
                        # 使用 path_key 进行查找,确保与 _calculate_parent_lod_info 逻辑一致
                        selected_lod_id_str = str(lod_selections.get(path_key, 1))
                        
                        if selected_lod_id_str == '-1':
                            print(f"[Context] User selected 'None' for '{path_key}'. Skipping injection.")
                            current_path = current_path.parent
                            continue

                        selected_lod_id = int(selected_lod_id_str)
                        content_body = doc_data['content']
                        
                        # [BUG FIX] 正则表达式中的中括号必须转义: \[LOD:{id}\]
                        pattern = re.compile(rf"##\s*\[LOD:{selected_lod_id}\](.*?)(?=(##\s*\[LOD:|\Z))", re.DOTALL | re.IGNORECASE)
                        match = pattern.search(content_body)
                        
                        print(f"[Context-Debug] Path: {path_key} | Selected LOD: {selected_lod_id}")
                        
                        lod_content = ""
                        if match:
                            lod_content = match.group(1).strip()
                            print(f"[Context-Debug] Found content for LOD {selected_lod_id} ({len(lod_content)} chars)")
                        else:
                            # Fallback 逻辑同样需要转义中括号
                            fallback_pattern = re.compile(r"##\s*\[LOD:0\](.*?)(?=(##\s*\[LOD:|\Z))", re.DOTALL | re.IGNORECASE)
                            fallback_match = fallback_pattern.search(content_body)
                            if fallback_match:
                                lod_content = fallback_match.group(1).strip()
                                print(f"[Context-Debug] LOD {selected_lod_id} not found, fallback to LOD 0 success.")
                            else:
                                print(f"[Context-Debug] FAILED to find any LOD content in summary.md")

                        if lod_content:
                            parent_contexts.append(f"<Context for {current_path.name}>\n{lod_content}\n</Context for {current_path.name}>")

                    current_path = current_path.parent
                
                if parent_contexts:
                    hierarchical_context_str = "\n\n".join(reversed(parent_contexts)) + "\n\n"

            except Exception as e:
                print(f"[Context] ERROR: Assembling hierarchical context failed: {e}")
        
        # 3. Agent 相关 Prompt (来自 package)
        persona_prompt_content = agent_package.get('persona_prompt_content', '')
        role_prompt_content = agent_package.get('role_prompt_content', '')
        schema_prompt_content = agent_package.get('schema_prompt_content', '')

        # 4. 会话总结
        agent_id = agent_package['agent_id']
        agent_data_map = session['metadata']['agent_data']
        memory_settings = self.current_session_settings.get('memory', {})
        memory_mode = memory_settings.get('mode', 'private_per_agent')
        session_summary_str = ""

        if memory_mode == 'public_shared':
            # 公共模式: 从 metadata 的顶层读取共享总结
            public_summary = session['metadata'].get('public_shared_summary', '')
            # 确保无论存的是字符串还是字典,都能正确处理
            if isinstance(public_summary, dict):
                session_summary_str = json.dumps(public_summary, ensure_ascii=False, indent=2)
            else:
                session_summary_str = str(public_summary)
        else: 
            # 私有模式 (旧逻辑): 从每个 agent 的数据中读取私有总结
            if agent_id not in agent_data_map:
                agent_data_map[agent_id] = {"private_state": agent_package.get("initial_private_state", ""), "session_summary": ""}
            session_summary_str = agent_data_map[agent_id].get('session_summary', '')

        # 获取当前活跃角色数量
        active_agent_ids = session['metadata'].get('active_agent_ids', [])
        is_single_agent = len(active_agent_ids) <= 1

        # 预准备角色指令块
        agent_instruction = (
            f"*** 你的角色设定 ***\n 注意这不是目前对话历史的一部分\n"
            f"你现在的身份是: {agent_package['display_name']}\n"
            f"<你的角色设定>:\n{persona_prompt_content}\n</你的角色设定>\n"
            f"<你的任务>:\n{role_prompt_content}\n</你的任务>\n"
            f"<回应格式要求>:\n{schema_prompt_content}\n</回应格式要求>\n"
            f"*** 你的角色设定结束 ***"
        )

        # --- 组合稳定层 (Base Context) ---
        system_content = (
            f"{SYSTEM_PROMPT_GLOBAL}\n\n"
            f"<Context>\n{workflow_prompt_content or ''}\n</Context>\n\n"
            f"{hierarchical_context_str}"
            f"{model_specific_prompt}\n\n"
        )

        # 如果是单角色对话,将角色设定固化在 System Prompt 中以最大化缓存命中
        if is_single_agent:
            system_content += f"{agent_instruction}\n\n"

        final_api_context = [{"role": "system", "content": system_content}]
        
        # 注入会话总结 (Summary 放在 Pinned 之前或之后取决于你认为哪个更稳,这里暂定放在 Pinned 之前)
        if session_summary_str:
            final_api_context.append({
                "role": "user", 
                "name": "SystemConductor", 
                "content": f"<会话总结>\n{session_summary_str}\n</会话总结>"
            })
        
        # --- 钉住消息注入层 ---
        pinned_messages = session['metadata'].get('pinned_messages', [])
        if pinned_messages:
            final_api_context.append({"role": "user", "name": "SystemConductor", "content": "<pinned_messages>"})
            final_api_context.extend(pinned_messages)
            final_api_context.append({"role": "user", "name": "SystemConductor", "content": "</pinned_messages>"})

        # --- 历史记录层 (动态注入时间戳) ---
        inject_ts = self.current_session_settings.get('inject_timestamp', False)
        for msg in session['llm_context']:
            processed_msg = msg.copy()
            # 如果开启了注入,且该消息有时间戳字段,则在 content 中临时注入
            if inject_ts and 'timestamp' in msg:
                ts_str = f"({msg['timestamp']}) "
                # 找到正文开始的位置 (跳过 [Name]: )
                content = msg['content']
                if content.startswith('['):
                    bracket_end = content.find(']: ')
                    if bracket_end != -1:
                        prefix = content[:bracket_end+3]
                        body = content[bracket_end+3:]
                        processed_msg['content'] = f"{prefix}{ts_str}{body}"
                    else:
                        processed_msg['content'] = f"{ts_str}{content}"
                else:
                    processed_msg['content'] = f"{ts_str}{content}"
            
            final_api_context.append(processed_msg)

        # --- 动态指令层 (最终的 User Message) ---
        # 这部分包含所有每次调用都可能变化的信息,放在最后,不影响前面所有内容的缓存.
        
        # 注入当前系统本地时间
        local_now = datetime.now().astimezone()
        time_str = local_now.strftime("%Y-%m-%d %H:%M:%S %Z (UTC%z)")
        time_injection = f"*** Current System Time: {time_str} ***"

        # 私有状态 (按需注入,节省 Token)
        private_state = agent_data_map[agent_id].get('private_state', '')
        
        # 判定是否为无意义状态:None, 空字符串, 空字典, 或遗留的默认提示语
        is_meaningless = (
            not private_state or 
            private_state == {} or 
            private_state == "You have just joined the conversation..."
        )

        if not is_meaningless:
            private_state_str = json.dumps(private_state, ensure_ascii=False, indent=2) if isinstance(private_state, dict) else str(private_state)
            private_state_block = f"<你的当前私有状态>\n{private_state_str}\n</你的当前私有状态>\n"
        else:
            private_state_block = ""

        # 导演笔记
        notes_injection = ""
        current_turn_count = session['metadata'].get('turn_count', 0)
        notes_for_agent = self._get_notes_for_agent(agent_id, current_turn_count)
        if notes_for_agent:
            notes_str_list = [f"- ({note['turns_ago']} turns ago) {note['instruction']}" for note in notes_for_agent]
            notes_injection = f"*** 导演笔记:\n" + "\n".join(notes_str_list) + "\n***\n\n"
        
        # 标题命名任务 (更新为信封协议)
        naming_instruction = ""
        if session['title'] == 'New Chat' and session['metadata'].get('turn_count', 0) > 6:
            naming_instruction = "\n\n*** PRIVATE TASK: Suggest a concise title (max 5 words) for this session. Put it in the 'suggested_session_title' field within the json in the METADATA envelope. ***"

        # 组合所有动态信息 (核心指令变更) - 使用 join 避免多余换行
        dynamic_blocks = []
        dynamic_blocks.append(time_injection) # 总是注入时间补丁
        if notes_injection.strip(): dynamic_blocks.append(notes_injection.strip())
        if private_state_block.strip(): dynamic_blocks.append(private_state_block.strip())
        if naming_instruction.strip(): dynamic_blocks.append(naming_instruction.strip())
        
        # 如果是多角色对话,将角色设定放在动态块中,确保切换角色不破坏前面的前缀缓存
        if not is_single_agent:
            dynamic_blocks.insert(0, agent_instruction)

        dynamic_content_str = "\n\n".join(dynamic_blocks)
        final_user_content = (
            f"{dynamic_content_str}\n\n" if dynamic_content_str else ""
        ) + "请基于对话记录和对你的指示,生成回应"
        
        final_api_context.append({
            "role": "user",
            "name": "SystemConductor",
            "content": final_user_content
        })

        return final_api_context, model_to_use

    def run(self):
        """Conductor的主循环,负责协调"""
        while not self.stop_event.is_set():
            try:
                # 优先处理LLM的返回
                try:
                    llm_output = self.llm_to_conductor_queue.get(block=False)
                    output_type = llm_output.get('type')
                    if output_type in ['chunk', 'full_response', 'error']:
                        self.handle_llm_output(llm_output)
                    elif output_type == 'summary_result':
                        self.handle_summary_result(llm_output)
                except gevent_queue.Empty:
                    pass
                
                # 处理后台LLM的返回
                try:
                    background_llm_output = self.background_llm_to_conductor_queue.get(block=False)
                    output_type = background_llm_output.get('type')
                    if output_type == 'summary_result':
                        self.handle_summary_result(background_llm_output)
                    elif output_type == 'director_result':
                        self.handle_director_result(background_llm_output)
                    elif output_type == 'error':
                        print(f"[Conductor-Background] 后台任务执行出错: {background_llm_output.get('content')}")
                except gevent_queue.Empty:
                    pass
                
                # 处理STT事件
                try:
                    stt_event = self.stt_to_conductor_queue.get(block=False)
                    event_type = stt_event.get('type')
                    if event_type == 'stt_state':
                        self.handle_stt_state_update(stt_event.get('state'))
                    elif event_type == 'stt_result':
                        self.handle_stt_result(stt_event.get('text'))
                    elif event_type == 'stt_error':
                        self.socketio.emit('system_error', {'message': f"STT Error: {stt_event.get('message')}"})
                except gevent_queue.Empty:
                    pass
                
                # 处理热键命令
                try:
                    command = self.command_queue.get(block=False)
                    if command == "execute_external_paste":
                        self.execute_copy_and_clear()
                    elif command == "execute_send_message":
                        self.execute_send_message()
                    elif command == "execute_tts_interrupt":
                        self.handle_tts_interrupt()
                except gevent_queue.Empty:
                    pass
                
                gevent_sleep(0.05)
                
            except Exception as e:
                print(f"[Conductor Loop] 发生错误: {e}")
                
                
    
    # --- Alt+Q 的处理器 ---
    def handle_tts_interrupt(self):
        """
        [新方法] 处理来自热键的全局TTS中断命令.
        """
        if not self.current_tts_task:
            print("[Conductor-Interrupt] 没有正在播放的TTS任务,无需操作.")
            return

        mode = self.current_tts_task.get('mode')
        print(f"[Conductor-Interrupt] 收到中断请求,当前任务模式: {mode}")

        if mode == 'reader':
            # 阅读器模式: 暂停/继续.直接命令播放器.
            status = self.tts_executor.get_status()
            if status and status.get('state') == 'PLAYING':
                self.tts_executor.pause()
            elif status and status.get('state') == 'PAUSED':
                self.tts_executor.resume()
        else: # 'chat' 模式或任何其他模式
            # 聊天模式: 停止所有.
            # 1. 清空队列
            while not self.tts_task_queue.empty():
                try: self.tts_task_queue.get_nowait()
                except gevent_queue.Empty: break
            print("[Conductor-Interrupt] TTS队列已清空.")

            # 2. 强制停止当前物理播放
            self.tts_executor.stop()
            
            # 3. 手动将当前任务置空,以中断 _tts_task_processor 的等待循环
            self.current_tts_task = None

                
                
    def execute_copy_and_clear(self):
        """处理 'Alt+X':获取文本,复制到剪贴板,命令前端清空."""
        def on_response(data):
            text_to_copy = data.get('text')
            if text_to_copy:
                try:
                    pyperclip.copy(text_to_copy)
                    print(f"[System] 文本已复制到剪贴板: '{text_to_copy[:30]}'")
                    self.socketio.emit('clear_input_box')
                except Exception as e:
                    print(f"[System] 复制到剪贴板时出错: {e}")
        self.socketio.emit('request_input_box_text', callback=on_response)
        
        
    def execute_send_message(self):
        """处理 'Alt+S':获取文本,作为用户输入处理,命令前端清空."""
        def on_response(data):
            text_to_send = data.get('text')
            if text_to_send and text_to_send.strip():
                # 复用已有的 handle_user_input 逻辑
                self.handle_user_input(text_to_send)
                # handle_user_input 不会清空输入框,所以我们在这里命令清空
                self.socketio.emit('clear_input_box')
        self.socketio.emit('request_input_box_text', callback=on_response)

    def kill_current_generation(self, session_id: str):
        """由 main.py 调用,下达物理中断指令."""
        print(f"[Conductor] 正在下达中断指令给执行器.Session: {session_id}")
        # 这里的 self.stt_executor 等是在 start() 里创建的
        # 我们需要确保 llm_executor 的引用被正确保存
        if hasattr(self, 'llm_executor_instance'):
            self.llm_executor_instance.current_task_interrupt_signal = session_id
        
        # 广播给前端,立刻停止转圈
        self.socketio.emit('agent_thinking_state_changed', {
            'agent_id': 'ALL', 
            'is_thinking': False
        })

    def trigger_reply(self, agent_id: str):
        print(f"[Conductor] 触发 agent {agent_id} 进行回复")
        
        self._update_mru_list(agent_id)

        self._consume_note_duration(agent_id)

        agent_package = self._assemble_agent_package(agent_id)
        if not agent_package:
            print(f"[Conductor] 错误:无法组装 agent_id {agent_id} 的包.")
            return

        temperature_to_use = agent_package.get('temperature', 0.5)
        final_context, model_to_use = self._assemble_context(agent_package, self.current_session)
        
        # 提取推理/智商参数 (从 params 容器中提取)
        reasoning_params = {}
        model_meta = LLM_MODELS.get(model_to_use, {})
        if 'reasoning_config' in model_meta:
            field = model_meta['reasoning_config']['field']
            
            # 1. 获取全局 params
            global_params = self.global_settings.get('global_llm_override', {}).get('params', {})
            # 2. 获取 Agent 自身的 params (来自 agent.json 的 config 块)
            agent_params = agent_package.get('params', {})
            
            # 逻辑:如果全局覆盖开启,用全局的;否则用 Agent 自己的
            val = global_params.get(field) if self.global_model_override else agent_params.get(field)
            
            if val is not None:
                reasoning_params[field] = val
            else:
                # 3. 兜底:使用 config.py 里的默认值
                reasoning_params[field] = model_meta['reasoning_config'].get('default')

            if val is not None:
                reasoning_params[field] = val
            if val is not None:
                reasoning_params[field] = val

        # 构造任务
        task = {
            'task_type': 'dialogue',
            'context': final_context,
            'model': model_to_use,
            'agent_id': agent_id,
            'session_id': self.current_session['session_id'],
            'temperature': temperature_to_use,
            'reasoning_params': reasoning_params
        }

        self.conductor_to_llm_queue.put(task)

        # 任务发出后,立即通知前端该Agent进入"思考中"状态.
        self.socketio.emit('agent_thinking_state_changed', {
            'agent_id': agent_id,
            'is_thinking': True
        })

    def handle_user_input(self, user_text: str, images: list = None):
        print(f"[Conductor] 处理用户输入: {user_text}, 附件数: {len(images) if images else 0}")
        
        session_id = self.current_session['session_id']
        attachments = []
        if images:
            attachments = self.session_manager.save_media(session_id, images)

        message_index_id = len(self.current_session['chat_history'])
        # 获取当前时间戳
        current_ts = datetime.now().astimezone().strftime('%H:%M')

        # UI 消息:保持 content 纯净,添加 timestamp 字段
        user_message_ui = {
            "role": "user", 
            "content": user_text, 
            "sender_id": "user", 
            "index_id": message_index_id,
            "attachments": attachments,
            "timestamp": current_ts
        }
        self.current_session['chat_history'].append(user_message_ui)

        # LLM 上下文:同样保持 content 纯净,添加 timestamp 字段
        user_message_llm = {
            "role": "user", 
            "name": "User", 
            "content": f"[User]: {user_text}", 
            "index_id": message_index_id,
            "attachments": attachments,
            "timestamp": current_ts
        }

        self.current_session['llm_context'].append(user_message_llm)
        
        self.current_session['metadata']['turn_count'] = self.current_session['metadata'].get('turn_count', 0) + 1
        
        if self.socketio:
            self.socketio.emit('new_message', user_message_ui)
            
        self.save_current_session()
        
        # 检查是否需要自动回复
        if self.auto_reply_enabled:
            res = self._get_next_random_speaker_id()
            if res:
                selected_id, debug_weights = res
                print(f"[Random Logistics] Auto-Reply Roll: {selected_id} | Weights: {debug_weights}")
                #self.socketio.emit('notification', {
                #    'message': f"[Auto] Next Speaker: {selected_id}\nWeights: {json.dumps(debug_weights)}"
                #})
                self.trigger_reply(selected_id)
        
        # 导演循环
        director_settings = self.current_session_settings.get('director', {})
        invocation_interval = director_settings.get('invocation_interval', 0)
        turn_count = self.current_session['metadata']['turn_count']

        if invocation_interval > 0 and turn_count % invocation_interval == 0:
            self._invoke_director()
        
        spawn(self._check_and_trigger_memory_compression)
        
    def _parse_llm_output(self, raw_response: str, task_label: str = "dialogue") -> dict:
        """
        [Protocol v5 Parser] 增强版:时间戳前置,确保文件浏览器中按时间线排序.
        """
        # --- Step 1: 记录原始响应 ---
        log_dir = "logs/raw_llm_responses"
        os.makedirs(log_dir, exist_ok=True)
        timestamp = datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S_%f')
        
        # 将时间戳放在最前面,这样默认排序下最新的就在最下面
        log_file_path = os.path.join(log_dir, f"{timestamp}_{task_label}.log")
        try:
            with open(log_file_path, 'w', encoding='utf-8') as f:
                f.write(f"--- Raw LLM Response ({task_label}) ---\n{raw_response}")
        except Exception as e:
            print(f"[Parser] CRITICAL: Failed to write raw LLM log: {e}")

        # --- Default return structure ---
        parsed_data = {
            "cognition_content": None,
            "metadata_json": None,
            "speech_content": None,
            "parsing_method": "plaintext_fallback" # Default assumption
        }

        # --- Step 2: Check for Envelope Protocol ---
        if "[[[" in raw_response and "]]]" in raw_response:
            parsed_data["parsing_method"] = "envelope"
            remaining_text = raw_response

            # 1. 剥离 COGNITION (使用 re.MULTILINE 处理行首锚点)
            cog_pattern = r'^\s*\[\[\[COGNITION\]\]\](.*?)^\s*\[\[\[[/\\]COGNITION\]\]\]'
            cog_matches = list(re.finditer(cog_pattern, remaining_text, flags=re.DOTALL | re.MULTILINE))
            if cog_matches:
                last_match = cog_matches[-1]
                parsed_data["cognition_content"] = last_match.group(1).strip()
                # 物理移除该块
                remaining_text = remaining_text[:last_match.start()] + remaining_text[last_match.end():]

            # 2. 剥离 METADATA
            meta_pattern = r'^\s*\[\[\[METADATA\]\]\](.*?)^\s*\[\[\[[/\\]METADATA\]\]\]'
            meta_matches = list(re.finditer(meta_pattern, remaining_text, flags=re.DOTALL | re.MULTILINE))
            if meta_matches:
                last_match = meta_matches[-1]
                metadata_str = last_match.group(1).strip()
                remaining_text = remaining_text[:last_match.start()] + remaining_text[last_match.end():]
                try:
                    json_block_match = re.search(r'```json\n(.*?)\n```', metadata_str, re.DOTALL)
                    json_to_parse = json_block_match.group(1).strip() if json_block_match else metadata_str
                    parsed_data["metadata_json"] = json.loads(json_to_parse)
                except json.JSONDecodeError as e:
                    print(f"[Parser] METADATA block JSON parsing failed: {e}")
                    parsed_data["metadata_json"] = {"error": str(e)}

            # 3. 提取 SPEECH (开始标签仍需行首约束,结束标签只在整体末尾兜底裁剪)
            speech_start_pattern = r'^\s*\[\[\[SPEECH\]\]\]'
            
            # 寻找最后一个行首开始标签
            start_matches = list(re.finditer(speech_start_pattern, remaining_text, flags=re.MULTILINE))

            if start_matches:
                last_start_match = start_matches[-1]
                content_start_idx = last_start_match.end()
                post_speech = remaining_text[content_start_idx:]
                
                # 为了容错,允许 2~4 个方括号及正/反斜杠,只要它出现在整体末尾就裁掉
                tail_match = re.search(r'\s*\[{2,4}[/\\]SPEECH\]{2,4}\s*$', post_speech)
                if tail_match:
                    parsed_data["speech_content"] = post_speech[:tail_match.start()].strip()
                else:
                    parsed_data["speech_content"] = post_speech.strip()
            else:
                # 兜底:如果剥离完其他块后没找到行首 SPEECH 标签,则将剩余文本全部视为回复
                parsed_data["speech_content"] = remaining_text.strip()

            
            # Fallback: 如果连开始标签都没找到,才使用全量响应
            if parsed_data["speech_content"] is None:
                parsed_data["speech_content"] = raw_response
            
            return parsed_data

        # --- Step 3: Fallback to legacy JSON parsing (for Director, Summary, etc.) ---
        try:
            json_block_match = re.search(r'```json\n(.*?)\n```', raw_response, re.DOTALL)
            json_to_parse = json_block_match.group(1).strip() if json_block_match else raw_response
            full_json = json.loads(json_to_parse)
            
            parsed_data["parsing_method"] = "legacy_json"
            parsed_data["cognition_content"] = json.dumps(full_json.get("cognition", {}), indent=2, ensure_ascii=False)
            
            output_block = full_json.get("output", {})
            parsed_data["speech_content"] = output_block.get("public_speech", "")
            
            metadata_from_json = output_block.copy()
            metadata_from_json.pop("public_speech", None)
            # Also include top-level keys from director/summary responses
            if "scene_analysis" in full_json: metadata_from_json["scene_analysis"] = full_json["scene_analysis"]
            if "directorial_notes" in full_json: metadata_from_json["directorial_notes"] = full_json["directorial_notes"]
            
            parsed_data["metadata_json"] = metadata_from_json
            
            return parsed_data
            
        except json.JSONDecodeError:
            # --- Step 4: If all else fails, treat as plain text ---
            parsed_data["speech_content"] = raw_response
            return parsed_data

    def handle_llm_output(self, llm_output: dict):
        output_type = llm_output.get('type')
        agent_id = llm_output.get('agent_id')
        response_session_id = llm_output.get('session_id')

        # --- Phase 1: Response Dispatch & Filtering (Largely Unchanged) ---
        is_active_session = self.current_session and self.current_session['session_id'] == response_session_id

        if output_type in ['full_response', 'error']:
            if agent_id:
                self.socketio.emit('agent_thinking_state_changed', {'agent_id': agent_id, 'is_thinking': False})

        if output_type == 'chunk' and not is_active_session:
            return

        if output_type in ['full_response', 'error'] and not is_active_session:
            if response_session_id not in self.pending_responses: self.pending_responses[response_session_id] = []
            self.pending_responses[response_session_id].append(llm_output)
            print(f"[Conductor] Stashed 1 response for inactive session {response_session_id}.")
            return

        # --- Phase 2: Content Processing (Streamlined) ---
        if output_type == 'full_response':
            raw_full_response = llm_output.get('content', '').strip()
            
            # 使用带标签的解析,方便区分不同 Agent 的日志
            parsed_data = self._parse_llm_output(raw_full_response, task_label=f"chat_{agent_id}")
            print(f"[Conductor] LLM response parsed via '{parsed_data['parsing_method']}' method.")
            
            effective_speech_content = parsed_data.get("speech_content")
            metadata = parsed_data.get("metadata_json")

            # --- Apply metadata if it exists and is valid ---
            if metadata and isinstance(metadata, dict):
                next_state = metadata.get("next_private_state")
                if next_state and agent_id in self.current_session['metadata']['agent_data']:
                    self.current_session['metadata']['agent_data'][agent_id]['private_state'] = next_state
                
                suggested_title = metadata.get("suggested_session_title")
                if suggested_title and self.current_session['title'] == 'New Chat':
                    self.current_session['title'] = suggested_title.strip().replace('"', '')
                    self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(self.current_session))
                    self.socketio.emit('session_list', {'sessions': self.session_manager.get_session_list(workspace=self.active_workspace)})

            # --- Process the speech content ---
            if effective_speech_content and effective_speech_content.strip():
                # 如果是中断的消息,在末尾加个视觉标记
                if llm_output.get('is_interrupted'):
                    effective_speech_content += " [Interrupted by User]"

                agent_data_from_cache = self.current_session_agents.get(agent_id)
                if not agent_data_from_cache:
                    print(f"[Conductor] [FATAL] Agent data cache miss for: {agent_id}")
                    return
                
                agent_display_name = agent_data_from_cache.get('name', agent_id)
                message_index_id = len(self.current_session['chat_history'])

                current_ts = datetime.now().astimezone().strftime('%H:%M')

                ai_message_llm = {
                    "role": "assistant", 
                    "name": agent_id, 
                    "content": f"[{agent_display_name}]: {effective_speech_content}", 
                    "index_id": message_index_id,
                    "timestamp": current_ts
                }
                self.current_session['llm_context'].append(ai_message_llm)
                
                ai_message_ui = {
                    "role": "assistant", 
                    "content": effective_speech_content, 
                    "agent_id": agent_id, 
                    "index_id": message_index_id,
                    "timestamp": current_ts
                }
                self.current_session['chat_history'].append(ai_message_ui)
                
                self.socketio.emit('new_message', ai_message_ui)

                if agent_data_from_cache.get('config', {}).get('enable_tts', True):
                    fragments = segment_text_into_id_tagged_fragments(effective_speech_content)
                    if fragments:
                        self.tts_task_queue.put({'segments': fragments, 'mode': 'chat'})
            else:
                print(f"[Conductor] LLM returned an empty or invalid response, ignored.")
                self.socketio.emit('system_error', {'message': f"Agent [{agent_id}] returned an empty response."})
                
            # --- Finalization (Unchanged) ---
            self.current_session['metadata']['turn_count'] += 1
            self.save_current_session()
            
            director_settings = self.current_session_settings.get('director', {})
            invocation_interval = director_settings.get('invocation_interval', 0)
            if invocation_interval > 0 and self.current_session['metadata']['turn_count'] % invocation_interval == 0:
                self._invoke_director()
                
            spawn(self._check_and_trigger_memory_compression)

        elif output_type == 'chunk':
            chunk_content = llm_output.get('content', '')
            if chunk_content:
                # 确保转发了 agent_id,前端好对应到具体的对话框
                self.socketio.emit('llm_chunk', {
                    'agent_id': agent_id, 
                    'content': chunk_content,
                    'session_id': response_session_id
                })



    def save_current_session(self):
        """
        [v2 修正] 保存当前会话.
        确保在保存前,内存中的 self.current_session 字典包含最新的 path 信息.
        """
        if not self.current_session:
            print("[Conductor] 警告: 尝试保存一个空的当前会话,已跳过.")
            return

        # [核心修复] 在保存前,确保 self.current_session['path'] 与 self.current_session_path 同步
        # 这是为了防止在 project 模式下,path 信息丢失
        if self.active_workspace == 'project' and self.current_session_path:
            self.current_session['path'] = self.current_session_path
        
        print(f"[Conductor] 正在保存当前会话 {self.current_session.get('session_id')} 到 workspace '{self.active_workspace}'")
        self.session_manager.save_session(self.current_session, workspace=self.active_workspace)
        
        
        
    def load_session(self, session_id: str = None, path: str = None) -> dict | None:
        print(f"[Conductor] 正在加载会话 (ID: {session_id}, Path: {path})")
        session_data = self.session_manager.load_session(session_id, workspace=self.active_workspace, path=path)
        
        if session_data:
            if path:
                session_data['path'] = path
            
            self.current_session = session_data
            self.current_session_path = session_data.get('path') 
            self.current_session_settings = self.current_session.get('settings', {})

            self.current_session_agents.clear()
            active_agent_ids = self.current_session.get('metadata', {}).get('active_agent_ids', [])
            all_agents_map = {agent['id']: agent for agent in self.session_manager.get_agent_list()}
            for agent_id in active_agent_ids:
                if agent_id in all_agents_map:
                    self.current_session_agents[agent_id] = all_agents_map[agent_id]
                else:
                    print(f"[Conductor] [WARN] 在所有工作空间中都找不到 agent_id '{agent_id}' 的配置.")

            print(f"[Conductor] 会话 {session_id or session_data.get('session_id')} 已设为当前会话.")

            # --- [核心修复] 在加载会话后,检查并处理待处理的响应 ---
            loaded_session_id = self.current_session['session_id']
            if loaded_session_id in self.pending_responses:
                pending = self.pending_responses.pop(loaded_session_id)
                print(f"[Conductor] 发现并处理 {len(pending)} 条为会话 {loaded_session_id} 暂存的响应.")
                for pending_output in pending:
                    # 重新调用 handle_llm_output,此时 is_active_session 会为 True
                    self.handle_llm_output(pending_output)
            # --- [修复结束] ---

            sync_data = self.get_atomic_sync_data()
            self.socketio.emit('force_sync_state', sync_data)
            
            return self.current_session
        else:
            print(f"[Conductor] 加载会话 {session_id or path} 失败.")
            self.current_session = None
            self.current_session_path = None
            sync_data = self.get_atomic_sync_data()
            self.socketio.emit('force_sync_state', sync_data)
            return None
        
        
    def create_new_session(self, workflow_id: str = 'simple_chat') -> dict:
        # ======================= 探针 =======================
        import traceback
        print("\n" + "="*20 + " PROBE: create_new_session CALLED " + "="*20)
        print(f"Timestamp: {datetime.now(timezone.utc).isoformat()}")
        print(f"Workspace context: {self.active_workspace}")
        print(f"Workflow ID: {workflow_id}")
        print("Call Stack:")
        traceback.print_stack()
        print("="*70 + "\n")
        # ===================== 探针结束 =====================

        print(f"[Conductor] 正在使用工作流 '{workflow_id}' 创建新会话")
        # 之前这里硬编码了 [self.default_agent_id],这是错误的根源.
        # 现在,我们加载工作流的配置,并使用其中定义的角色列表.
        workflow_config = self.session_manager.load_workflow_config(workflow_id)
        if not workflow_config:
             raise ValueError(f"创建新会话失败:无法加载工作流 '{workflow_id}' 的配置.")
         
        # 从工作流配置中获取默认的 agent ID 列表,如果未定义,则回退到全局默认值
        agent_ids_for_new_session = workflow_config.get('default_active_agent_ids', [self.default_agent_id])
         
         
        # 将 workflow_id 传递给 session_manager
        new_session_data = self.session_manager.create_new_session_data(
            agent_ids=agent_ids_for_new_session, 
            workspace='roleplay', # 这个方法被设计为只用于 roleplay
            workflow_id=workflow_id
        )
        if not new_session_data:
             raise ValueError("创建新会话数据失败.")
         
        # 先保存它
        self.session_manager.save_session(new_session_data, workspace='roleplay')
        print(f"[Conductor] 新会话 {new_session_data['session_id']} 已创建并保存.")
        
        # 然后再加载它
        self.load_session(new_session_data['session_id'])
        return self.current_session
    
    
    
    def join_greenlets(self):
        """Wait for all threads to complete."""
        joinall(self.greenlets)



    def stop(self):
        print("[Conductor] 发送停止信号")
        self.stop_event.set()
        if hasattr(self, 'rpc_server'):
            self.rpc_server.close()
        if hasattr(self, 'rpc_server_greenlet'):
            self.rpc_server_greenlet.join(timeout=1)
        joinall(self.greenlets, timeout=1)
        print("[Conductor] 所有 Greenlets 已停止.")
        
    def update_session_metadata(self, session_id, title, active_agent_ids):
        if self.current_session and self.current_session['session_id'] == session_id:
            # 1. 先更新内存中的 self.current_session
            if title:
                self.current_session['title'] = title
            if active_agent_ids is not None:
                self.current_session['metadata']['active_agent_ids'] = active_agent_ids
            
            print(f"会话 {session_id} 元数据已在内存中更新.")

            # 2. 将更新后的完整内存状态保存到磁盘
            self.save_current_session()

            # 3. 保存成功后,为了刷新 agent 缓存等内部状态,再重新加载一次
            #    这一步确保了 Conductor 的内部状态和磁盘上的真理之源完全同步
            self.load_session(session_id)
            
            # 4. 最后,向所有客户端广播最新的状态
            self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(self.current_session))
            self.socketio.emit('session_list', {'sessions': self.session_manager.get_session_list(workspace='roleplay')})
            
    def _invoke_director(self):
        """唤醒导演,现在改为向后台LLM执行器派发一个分析任务."""
        director_settings = self.current_session_settings.get('director', {})
        invocation_interval = director_settings.get('invocation_interval', 0)

        if invocation_interval <= 0: return
        
        current_turn_count = self.current_session['metadata'].get('turn_count', 0)
        if current_turn_count == 0 or current_turn_count % invocation_interval != 0: return

        workflow_id = self.current_session_settings.get('workflow_id')
        director_prompt_id = None
        if workflow_id:
            workflow_config = self.session_manager.load_workflow_config(workflow_id)
            if workflow_config: director_prompt_id = workflow_config.get('director_prompt_id')

        if not director_prompt_id:
            print("[Director] 警告: 当前工作流未指定 director_prompt_id,跳过调用.")
            return

        try:
            director_prompt_template = self.session_manager.get_prompt_content('directors', director_prompt_id)
        except FileNotFoundError:
            print(f"[Director] 警告: 未找到 director prompt '{director_prompt_id}.txt',跳过调用.")
            return

        recent_history = self.current_session['llm_context'][-20:]
        history_str = "\n".join([f"{msg['name']}: {msg['content']}" for msg in recent_history])
        
        active_speakers_in_chunk = sorted(list(set(
            msg['name'] for msg in recent_history 
            if msg.get('role') == 'assistant' and self.current_session_agents.get(msg.get('name'))
        )))
                
        agent_states_str = ""
        if self.current_session['metadata'].get('director_sees_private_states', False):
            states = []
            for aid in active_speakers_in_chunk:
                agent_json = self.current_session_agents.get(aid)
                if agent_json:
                    agent_data = self.current_session['metadata']['agent_data'].get(aid, {})
                    states.append(
                        f"--- {agent_json.get('display_name', aid)}'s Private State ---\n"
                        f"{json.dumps(agent_data.get('private_state', {}), ensure_ascii=False, indent=2)}"
                    )
            agent_states_str = "\n\n".join(states)

        final_prompt = director_prompt_template.replace('{{recent_chat_history}}', history_str)
        final_prompt = final_prompt.replace('{{all_agent_private_states}}', agent_states_str)

        director_context = [{"role": "user", "content": final_prompt}]
        director_model_to_use = director_settings.get('model', 'gemini-2.5-flash') # Poe: gpt-4.1-mini

        # --- 核心改造:将API调用改为派发任务 --- 
        director_task = {
            'task_type': 'director_analysis',
            'context': director_context,
            'model': director_model_to_use,
            'session_id': self.current_session['session_id']
        }

        self.conductor_to_background_llm_queue.put(director_task)
        print(f"[Director] 已向后台派发导演分析任务 (模型: {director_model_to_use}).")
        

    def _get_notes_for_agent(self, agent_id: str, current_turn_count: int) -> list[dict]:
        applicable_notes = []
        notes_in_session = self.current_session['metadata'].get('director_notes', [])
        
        for note in notes_in_session:
            if note.get('target_agent_id') == agent_id or note.get('target_agent_id') in ['GLOBAL', 'ALL']:
                created_at = note.get('created_at_turn', current_turn_count)
                note['turns_ago'] = current_turn_count - created_at
                applicable_notes.append(note)
        return applicable_notes

    """
    消耗被调用角色的笔记的duration.
    """
    def _consume_note_duration(self, agent_id_being_called: str):
        notes_in_session = self.current_session['metadata'].get('director_notes', [])
        if not notes_in_session: return
        
        original_note_count = len(notes_in_session)
        
        # 遍历并减少相关笔记的 duration
        for note in notes_in_session:
            target = note.get('target_agent_id')
            if target == agent_id_being_called or target in ['GLOBAL', 'ALL']:
                if 'duration' in note:
                    note['duration'] -= 1

        # 过滤掉 duration <= 0 的笔记
        active_notes = [note for note in notes_in_session if note.get('duration', 1) > 0]
        
        # 只有在笔记列表确实发生变化时才更新和保存
        if len(active_notes) != original_note_count:
            expired_count = original_note_count - len(active_notes)
            print(f"[Director] 消耗并清理了 {expired_count} 条导演笔记.")
            self.current_session['metadata']['director_notes'] = active_notes
            self.save_current_session()
            
    def update_director_settings(self, settings: dict):
        """更新导演的设置并广播."""
        interval = settings.get('interval')
        model = settings.get('model')

        if isinstance(interval, int) and 0 <= interval <= 20: # 加上范围检查
            self.director_invocation_interval = interval
            print(f"[Conductor] 导演调用间隔已更新为: {self.director_invocation_interval}")

        if model: # 未来可以更新模型
            self.director_model = model

        # 广播给所有客户端以同步UI
        if self.socketio:
            self.socketio.emit('director_settings_changed', {
                'interval': self.director_invocation_interval,
                'model': self.director_model
            })
            # 转换成前端需要的格式.这是之前我说过但没给具体实现的.
            
            
    def _prepare_session_data_for_frontend(self, session_data: dict) -> dict:
        if not session_data:
            return None
        
        response_data = session_data.copy()
        response_data['chat_history'] = session_data.get('chat_history', [])
        response_data.pop('llm_context', None)
        
        # [核心修复] 在准备数据时,计算并附加LOD信息
        if self.active_workspace == 'project':
            session_path_str = response_data.get('path')
            response_data['parent_lod_info'] = self._calculate_parent_lod_info(session_path_str)
        
        return response_data
    
    
    def handle_summary_result(self, result: dict):
        """
        [证据记录版] 记录总结任务全生命周期,并确保异常时释放死锁.
        """
        metadata = result.get('summary_metadata', {})
        job_id = metadata.get('job_id')
        agent_id = result.get('agent_id')
        summary_type = metadata.get('summary_type', 'unknown')

        # 1. 建立诊断日志
        diag_dir = "logs/memory_diagnostics"
        os.makedirs(diag_dir, exist_ok=True)
        diag_file = os.path.join(diag_dir, f"{job_id}.log")

        def log_diag(msg):
            with open(diag_file, 'a', encoding='utf-8') as f:
                f.write(f"[{datetime.now().isoformat()}] {msg}\n")

        log_diag(f">>> 收到任务回调 | Agent: {agent_id} | Type: {summary_type}")

        # 2. 任务归巢检查
        if not self.active_memory_compression_job or self.active_memory_compression_job['job_id'] != job_id:
            log_diag(f"!!! 忽略回调: Job ID 不匹配或作业已不存在.")
            return

        job = self.active_memory_compression_job
        log_diag(f"当前账本状态: tasks_outstanding = {job['tasks_outstanding']}")

        try:
            # 使用统一解析器
            parsed_data = self._parse_llm_output(result['content'], task_label=f"summary_{summary_type}")
            parsed_response = parsed_data.get("metadata_json")
            
            if not parsed_response:
                log_diag("!!! 解析失败: 无法从响应中提取 JSON.")
                raise ValueError("无法从响应中解析出有效的总结 JSON 数据.")
            
            # 提取总结内容
            if "version" in parsed_response:
                summary_output_obj = parsed_response
            else:
                summary_output_obj = parsed_response.get("output")

            if not isinstance(summary_output_obj, dict): 
                log_diag(f"!!! JSON结构错误.Method: {parsed_data['parsing_method']}")
                raise ValueError(f"解析出的JSON结构不正确.")

            # --- 结果应用 ---
            is_public_task = (agent_id == 'SYSTEM_SHARED_SUMMARY')
            
            if 'incremental' in summary_type:
                if is_public_task:
                    old_summary_str = self.current_session['metadata'].get('public_shared_summary', '')
                else:
                    old_summary_str = self.current_session['metadata']['agent_data'][agent_id].get('session_summary', '')
                
                new_increment_str = json.dumps(summary_output_obj, indent=2, ensure_ascii=False)
                updated_summary_str = (old_summary_str + "\n\n" + new_increment_str).strip()
            else: # consolidation
                updated_summary_str = json.dumps(summary_output_obj, indent=2, ensure_ascii=False)

            if is_public_task:
                self.current_session['metadata']['public_shared_summary'] = updated_summary_str
            else:
                self.current_session['metadata']['agent_data'][agent_id]['session_summary'] = updated_summary_str
            
            log_diag(f"已应用【{summary_type}】结果.")

            # --- 任务链决策点 (触发整合) ---
            if 'incremental' in summary_type:
                memory_settings = self.current_session_settings.get('memory', {})
                consolidation_threshold = memory_settings.get('consolidation_threshold', 4)
                target_version = metadata.get('target_version', 0.0)
                
                # 诊断:记录版本号计算
                minor_version_num = int(round((target_version - int(target_version)) * 10))
                log_diag(f"版本检查: target_version={target_version}, minor_num={minor_version_num}, threshold={consolidation_threshold}")

                if minor_version_num >= consolidation_threshold:
                    log_diag(f"!!! 触发整合逻辑 | 账本 tasks_outstanding +1")
                    job['tasks_outstanding'] += 1
                    
                    next_major_version = float(int(target_version) + 1)
                    mode_prefix = 'public' if is_public_task else 'private'
                    template_path = f'prompts/memory/{mode_prefix}_consolidate.txt'
                    prompt_vars = {'full_fragmented_summary_json_string': updated_summary_str, 'new_major_version': f"{next_major_version:.1f}"}
                    final_prompt = self._robust_format_prompt(template_path, prompt_vars)
                    
                    # 移除 SYSTEM_PROMPT_GLOBAL 注入
                    task_context = [{"role": "user", "content": final_prompt}]
                    
                    global_override_enabled = self.global_settings.get('global_llm_override', {}).get('enabled', False)
                    global_override_model = self.global_settings.get('global_llm_override', {}).get('model')
                    agent_json = self.current_session_agents.get(agent_id) if not is_public_task else {}
                    model_for_consolidation = global_override_model if global_override_enabled else agent_json.get('llm_model', next(iter(LLM_MODELS.keys())))

                    consolidation_task = {
                        'task_type': 'summarize', 'context': task_context,
                        'model': model_for_consolidation,
                        'agent_id': agent_id,
                        'summary_metadata': {'job_id': job_id, 'summary_type': f'{mode_prefix}_consolidation'},
                        'original_context_for_retry': task_context,
                        'session_id': self.current_session['session_id']
                    }
                    self.conductor_to_background_llm_queue.put(consolidation_task)
                    log_diag(f"整合任务已派发 -> v{next_major_version:.1f}")

            # --- 最终提交决策点 ---
            job['tasks_outstanding'] -= 1
            log_diag(f"任务处理完成,账本递减.剩余 tasks_outstanding: {job['tasks_outstanding']}")

            if job['tasks_outstanding'] == 0:
                log_diag(">>> 账本归零,执行原子提交.")
                prune_count = job['prune_count']
                
                if prune_count > 0 and len(self.current_session['llm_context']) >= prune_count:
                    last_msg = self.current_session['llm_context'][prune_count - 1]
                    self.current_session['metadata']['last_summarized_index'] = last_msg.get('index_id')

                if prune_count > 0:
                    self.current_session['llm_context'] = self.current_session['llm_context'][prune_count:]
                
                self.save_current_session()
                self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(self.current_session))
                self.active_memory_compression_job = None
                if self.memory_compression_lock.locked(): self.memory_compression_lock.release()
                self.is_summarizing = False
                self.socketio.emit('summarization_state_changed', {'is_summarizing': False})

        except Exception as e:
            # 核心修复:捕获所有异常,确保在任何错误路径下都能尝试释放死锁
            error_message = f"作业 {job_id}: 角色 {agent_id} 的总结任务处理失败: {e}"
            log_diag(f"!!! 捕获到异常: {type(e).__name__}: {e}")
            print(f"[Memory][FATAL] {error_message}")
            
            retry_count = metadata.get('retry_count', 0)
            
            # 保持原有的重试逻辑不动
            if retry_count < 1:
                log_diag(f"尝试发起重试 (retry_count: {retry_count})")
                original_context = result.get('original_context_for_retry')
                if original_context:
                    metadata['retry_count'] = retry_count + 1
                    retry_task = {
                        'task_type': 'summarize', 'context': original_context,
                        'model': result.get('model'), 'agent_id': agent_id,
                        'summary_metadata': metadata, 'original_context_for_retry': original_context,
                        'session_id': result.get('session_id')
                    }
                    self.conductor_to_background_llm_queue.put(retry_task)
                    return 

            # 如果重试也失败,强制释放锁
            log_diag(f"作业 {job_id} 彻底失败,强制释放锁以恢复系统.")
            self.active_memory_compression_job = None
            if self.memory_compression_lock.locked(): self.memory_compression_lock.release()
            self.is_summarizing = False
            self.socketio.emit('summarization_state_changed', {'is_summarizing': False})
            self.socketio.emit('system_error', {'message': error_message, 'sound': 'error'})

                    
    def _check_and_trigger_memory_compression(self):
        """
        检查是否需要压缩.使用锁来防止并发触发.现在由 Session Settings 驱动.
        """
        # 1. 从 Session Settings 读取记忆配置
        memory_settings = self.current_session_settings.get('memory', {})
        max_context = memory_settings.get('max_context', 60) # 提供默认值以防万一
        mode = memory_settings.get('mode', 'private_per_agent')
        
        # If memory mode is disabled, do nothing.
        if mode == 'disabled':
            return

        # 2. 使用读取到的配置进行判断
        if len(self.current_session['llm_context']) > max_context:
            if not self.memory_compression_lock.acquire(blocking=False):
                print(f"[Memory][THROTTLED] 拒绝触发新的记忆压缩,因为已有任务正在进行中.")
                return

            print(f"[Memory] 上下文长度 {len(self.current_session['llm_context'])} 超出阈值 {max_context},触发记忆压缩")
            self._execute_memory_compression()
            
    def _execute_memory_compression(self, force_prune_to=None):
        """
        [作业创建器 V5]
        决策中心:根据 memory.mode 决定调用私有或公共总结任务创建器.
        """
        self.is_summarizing = True
        self.socketio.emit('summarization_state_changed', {'is_summarizing': True})

        try:
            memory_settings = self.current_session_settings.get('memory', {})
            keep_context = memory_settings.get('keep_context', 15)
            mode = memory_settings.get('mode', 'private_per_agent')

            # 如果是手动触发,则覆盖保留上下文的设置
            if force_prune_to is not None:
                keep_context = force_prune_to

            prune_count = len(self.current_session['llm_context']) - keep_context
            if prune_count <= 0:
                print("[Memory] 计算后无需剪枝,中止压缩任务.")
                if self.memory_compression_lock.locked():
                    self.memory_compression_lock.release()
                self.is_summarizing = False
                self.socketio.emit('summarization_state_changed', {'is_summarizing': False})
                return

            chunk_to_summarize = self.current_session['llm_context'][:prune_count]
            
            # 记录总结水位线:找到被总结切片中的最后一条消息索引
            if chunk_to_summarize:
                last_summarized_msg = chunk_to_summarize[-1]
                self.current_session['metadata']['last_summarized_index'] = last_summarized_msg.get('index_id')
                print(f"[Memory] Marked last_summarized_index as: {self.current_session['metadata']['last_summarized_index']}")

            job_id = f"memjob-{datetime.now(timezone.utc).strftime('%H%M%S')}-{uuid.uuid4().hex[:4]}"
            self.active_memory_compression_job = {
                "job_id": job_id,
                "prune_count": prune_count,
                "tasks_outstanding": 0,
            }

            # 核心决策点:根据模式调用不同的任务创建函数
            if mode == 'public_shared':
                self._create_public_summary_task(job_id, chunk_to_summarize)
            else: # 'private_per_agent' or default
                self._create_private_summary_tasks(job_id, chunk_to_summarize)

        finally:
            # 这是一个安全网,确保在任务创建阶段就失败时,状态也能被重置
            if self.active_memory_compression_job and self.active_memory_compression_job['tasks_outstanding'] == 0:
                print("[Memory] 未能为任何角色创建任务,中止作业.")
                self.active_memory_compression_job = None
                if self.memory_compression_lock.locked():
                    self.memory_compression_lock.release()
                self.is_summarizing = False
                self.socketio.emit('summarization_state_changed', {'is_summarizing': False})
                
    # --- 公共总结任务创建器 ---
    def _create_public_summary_task(self, job_id, chunk_to_summarize):
        """为 public_shared 模式创建一个单一的、全局的总结任务."""
        print(f"[Memory] 作业 {job_id}: 创建公共共享总结任务")
        try:
            # 从 metadata 的顶层获取共享总结
            current_summary_str = self.current_session['metadata'].get('public_shared_summary', '')
            
            current_version = 0.0
            if current_summary_str:
                version_matches = re.findall(r'"version":\s*"([\d.]+)"', current_summary_str)
                if version_matches:
                    try: current_version = float(version_matches[-1])
                    except (ValueError, IndexError): pass

            minor_version_num = int(round((current_version - int(current_version)) * 10))
            next_version = float(int(current_version)) + (minor_version_num + 1) / 10.0

            # 使用公共总结的专用Prompt
            template_path = 'prompts/memory/public_incremental.txt'
            prompt_vars = {'previous_summary_json_string': current_summary_str, 'next_version': f"{next_version:.1f}", 'new_dialogue_chunk_json_string': json.dumps(chunk_to_summarize, ensure_ascii=False)}
            final_prompt = self._robust_format_prompt(template_path, prompt_vars)

            # 移除 SYSTEM_PROMPT_GLOBAL,总结任务不应受到全局对话指令干扰
            task_context = [{"role": "user", "content": final_prompt}]

            global_override_enabled = self.global_settings.get('global_llm_override', {}).get('enabled', False)
            global_override_model = self.global_settings.get('global_llm_override', {}).get('model')
            model_for_summary = global_override_model if global_override_enabled else next(iter(LLM_MODELS.keys()))

            task = {
                'task_type': 'summarize',
                'context': task_context,
                'model': model_for_summary,
                'agent_id': 'SYSTEM_SHARED_SUMMARY',
                'session_id': self.current_session['session_id'], # 补上 ID
                'summary_metadata': {'job_id': job_id, 'summary_type': 'public_incremental', 'target_version': next_version},
                'original_context_for_retry': task_context,
            }
            self.conductor_to_background_llm_queue.put(task)
            self.active_memory_compression_job['tasks_outstanding'] = 1
        except Exception as e:
            print(f"[Memory] 致命错误: 准备公共总结任务时发生未知错误: {e}.中止作业.")

    # --- 私有总结任务创建器 ---
    def _create_private_summary_tasks(self, job_id, chunk_to_summarize):
        """为 private_per_agent 模式中涉及的每个角色创建独立的总结任务."""
        print(f"[Memory] 作业 {job_id}: 创建私有角色总结任务")
        involved_agent_ids = set(msg['name'] for msg in chunk_to_summarize if msg.get('role') == 'assistant')
        if not involved_agent_ids:
            print("[Memory] 待总结的区块中没有角色发言,无需压缩.")
            return

        print(f"[Memory] 作业 {job_id},涉及角色: {involved_agent_ids}")
        
        global_override_enabled = self.global_settings.get('global_llm_override', {}).get('enabled', False)
        global_override_model = self.global_settings.get('global_llm_override', {}).get('model')

        for agent_id in involved_agent_ids:
            try:
                agent_json = self.current_session_agents.get(agent_id)
                if not agent_json:
                    print(f"[Memory] 警告: 在会话缓存中找不到 agent '{agent_id}' 的数据,跳过其总结任务.")
                    continue

                # 从每个 agent 自己的数据中获取私有总结
                current_summary_str = self.current_session['metadata']['agent_data'].get(agent_id, {}).get('session_summary', '')
                
                current_version = 0.0
                if current_summary_str:
                    version_matches = re.findall(r'"version":\s*"([\d.]+)"', current_summary_str)
                    if version_matches:
                        try: current_version = float(version_matches[-1])
                        except (ValueError, IndexError): pass
                
                minor_version_num = int(round((current_version - int(current_version)) * 10))
                next_version = float(int(current_version)) + (minor_version_num + 1) / 10.0

                # 使用私有总结的专用Prompt
                template_path = 'prompts/memory/private_incremental.txt'
                prompt_vars = {'previous_summary_json_string': current_summary_str, 'next_version': f"{next_version:.1f}", 'new_dialogue_chunk_json_string': json.dumps(chunk_to_summarize, ensure_ascii=False)}
                final_prompt = self._robust_format_prompt(template_path, prompt_vars)
                # 移除 SYSTEM_PROMPT_GLOBAL 注入
                task_context = [{"role": "user", "content": final_prompt}]
                
                model_for_summary = global_override_model if global_override_enabled else agent_json.get('config', {}).get('llm_model', next(iter(LLM_MODELS.keys())))

                task = {
                    'task_type': 'summarize',
                    'context': task_context,
                    'model': model_for_summary,
                    'agent_id': agent_id,
                    'session_id': self.current_session['session_id'], # 补上 ID
                    'summary_metadata': {'job_id': job_id, 'summary_type': 'private_incremental', 'target_version': next_version},
                    'original_context_for_retry': task_context,
                }
                
                print(f"[Memory] 作业 {job_id}: 为 {agent_json['name']} 打包增量任务 (目标 v{next_version:.1f}).")
                self.conductor_to_background_llm_queue.put(task)
                self.active_memory_compression_job['tasks_outstanding'] += 1

            except Exception as e:
                # 单个agent失败不应中断整个批次
                print(f"[Memory] 致命错误: 为 agent '{agent_id}' 准备私有总结任务时发生未知错误: {e}.")

    def request_main_restart(self):
        """由 socketio 事件调用,通过创建信号文件请求 run.py 重启 main 服务."""
        signal_path = os.path.abspath('RESTART_MAIN.signal')
        print(f"[Conductor] Writing timestamp to signal file at: {signal_path}")
        try:
            # 写入当前时间戳,确保文件内容一定会发生变化,强制触发 Watchdog 的 on_modified
            with open(signal_path, 'w') as f:
                f.write(str(datetime.now(timezone.utc)))
            print("[Conductor] Signal file updated with timestamp.")
            self.socketio.emit('notification', {'message': 'Restart signal sent to launcher.'})
        except Exception as e:
            error_message = f"Error creating signal file: {e}"
            print(f"[Conductor] {error_message}")
            self.socketio.emit('notification', {'message': error_message})
            
    # --- TTS 播放器控制相关方法 ---
    def get_tts_status(self) -> dict:
        return self.last_tts_status
    
    def report_tts_status(self, status_data: dict):
        """[RPC方法] 由 TTSService 调用,用于报告其状态."""
        # --- 缓存状态 ---
        self.last_tts_status = status_data
        
        print(f"[Conductor-DEBUG] 收到并缓存状态报告: {status_data}", flush=True)
        if self.socketio:
            self.socketio.emit('tts_status_changed', status_data)
        return "OK"
    
    def get_audio_settings(self) -> dict:
        """[RPC方法] 由 TTSService 调用,用于获取当前的全局音频设置."""
        print("[Conductor] TTSService 请求获取音频设置.", flush=True)
        return self.global_settings.get('audio', {})
    
    #  RPC 方法
    def report_tts_highlight(self, segment_id: str):
        """[RPC方法] 由 TTSService 调用,用于广播当前高亮的句子ID."""
        # --- 探针 1 ---
        print(f"[Conductor-DEBUG] 收到高亮报告: {segment_id}", flush=True)
        if self.socketio:
            self.socketio.emit('tts_highlight_update', {'segment_id': segment_id})
        return "OK"

    def start_reading(self, text: str):
        """
        处理前端的开始阅读请求.
        1. 对文本进行结构化分段.
        2. 将结构化数据发给前端渲染.
        3. 将扁平化的句子列表发给TTS执行器.
        """
        print(f"[Conductor] 'start_reading' method called. Text length: {len(text)}.", flush=True)
        
        # 1. 结构化分段
        fragments = segment_text_into_id_tagged_fragments(text)
        if not fragments:
            self.socketio.emit('system_error', {'message': '文本无法被有效分段.'})
            return

        # 简单地按换行符来组织给前端的数据
        structured_for_frontend = []
        current_paragraph = []
        for frag in fragments:
            current_paragraph.append(frag)
            if '\n' in frag['text']:
                structured_for_frontend.append(current_paragraph)
                current_paragraph = []
        if current_paragraph:
            structured_for_frontend.append(current_paragraph)

        # 发送给前端渲染 (带段落结构)
        self.socketio.emit('reader_content_ready', {'structured_segments': structured_for_frontend})

        # --- 抢占逻辑 (重写) ---
        # 1. 清空队列
        while not self.tts_task_queue.empty():
            try: self.tts_task_queue.get_nowait()
            except gevent_queue.Empty: break
        print("[Conductor-Reader] TTS 队列已清空.")

        # 2. 强制停止当前物理播放
        self.tts_executor.stop()
        
        # 3. 将新任务放入队列.处理器会自动处理.
        new_task = {'segments': fragments, 'mode': 'reader'}
        self.tts_task_queue.put(new_task)
        print(f"[Conductor-Reader] 将新的 READER 任务放入队列.")

        # 4. 手动将当前任务指向新任务,以确保中断检查能正确工作
        self.current_tts_task = new_task

    def pause_reading(self):
        """处理前端的暂停阅读请求."""
        print("[Conductor] 发送 'pause' 命令给 TTS Player.")
        self.tts_executor.pause()

    def resume_reading(self):
        """处理前端的继续阅读请求."""
        print("[Conductor] 发送 'resume' 命令给 TTS Player.")
        self.tts_executor.resume()

    def stop_reading(self):
        """处理前端的停止阅读请求."""
        print("[Conductor] 发送 'stop' 命令给 TTS Player.")
        self.tts_executor.stop()
        
        
    def get_atomic_sync_data(self):
        """
        [修改] 确保这个方法能将当前的 workspace 状态也打包进去.
        """
        
        # ================= PROBE: BACKEND STATE DUMP =================
        print("\n" + "="*20 + " PROBE: get_atomic_sync_data " + "="*20)
        print(f"Workspace to pack: {self.active_workspace}")
        if self.current_session:
            print(f"Session to pack: {self.current_session.get('session_id')} (Title: {self.current_session.get('title')})")
        else:
            print("Session to pack: None")
        print("="*68 + "\n")
        # =============================================================
        
        print('[Conductor] get_atomic_sync_data() called.', flush=True)

        current_session_data = self.current_session

        # [核心修改]
        # 1. 根据 active_workspace 获取正确的 sessions 列表(扁平或树状)
        sessions_for_workspace = self.session_manager.get_session_list(workspace=self.active_workspace)
        
        if hasattr(self, 'global_settings') and self.global_settings:
            print(f'[Conductor] self.global_settings exists before packing. Keys: {list(self.global_settings.keys())}', flush=True)
        else:
            print('[Conductor] [FATAL] self.global_settings is missing or empty before packing.', flush=True)
        
        # 2. 获取所有 agents 和 workflows 用于排序
        all_agents = self.session_manager.get_agent_list() # 应该返回所有
        all_workflows = self.session_manager.get_workflow_list() # 应该返回所有

        # [核心修改] 实现基于 MRU 的排序
        mru_list = self.global_settings.get('user_preferences', {}).get('mru_agents', {}).get(self.active_workspace, [])
        
        # 创建一个 agent_id -> agent 对象的映射以便快速查找
        all_agents_map = {agent['id']: agent for agent in all_agents}
        
        sorted_agents = []
        seen_ids = set()

        # 1. 按 MRU 顺序添加 agent
        for agent_id in mru_list:
            if agent_id in all_agents_map:
                sorted_agents.append(all_agents_map[agent_id])
                seen_ids.add(agent_id)
        
        # 2. 添加不在 MRU 列表中的新 agent
        for agent_id, agent_data in all_agents_map.items():
            if agent_id not in seen_ids:
                sorted_agents.append(agent_data)

        # sorted_agents = sorted(all_agents, key=lambda x: sort_key(x, 'agent'))
        # sorted_workflows = sorted(all_workflows, key=lambda x: sort_key(x, 'workflow'))
        # 排序逻辑暂时推迟,先确保能拿到所有数据
        sorted_agents = all_agents
        sorted_workflows = all_workflows


        sync_data = {
            'workspace': self.active_workspace,
            'current_session': self._prepare_session_data_for_frontend(self.current_session),
            'sessions': sessions_for_workspace,
            'agents': sorted_agents,
            'workflows': sorted_workflows,
            'global_settings': self.global_settings,
            'initial_states': {
                'auto_reply_enabled': self.auto_reply_enabled,
                'interaction_mode_enabled': self.interaction_mode == 'chat',
                # [核心修改] 发送完整的模型定义字典,包含 reasoning_config
                'models_metadata': LLM_MODELS, 
                'available_models': [{"id": k, "name": v["display_name"]} for k, v in LLM_MODELS.items()],
                'tts_status': self.get_tts_status()
            }
        }
        
        # [核心简化] 直接在 sync_data['current_session'] 中查找LOD信息
        # 因为 _prepare_session_data_for_frontend 现在会处理它
        # 我们不再需要在这里重复计算逻辑
        if sync_data.get('current_session'):
             sync_data['parent_lod_info'] = sync_data['current_session'].get('parent_lod_info', {})

        print(f'[Conductor] Data packet assembled for workspace "{self.active_workspace}". Top-level keys: {list(sync_data.keys())}', flush=True)
        return sync_data
        
        
    def load_global_settings(self):
        """从 settings.json 加载全局设置."""
        try:
            with open('settings.json', 'r', encoding='utf-8') as f:
                self.global_settings = json.load(f)
            print("[Conductor] 全局设置已从 settings.json 加载.")
        except (FileNotFoundError, json.JSONDecodeError):
            print("[Conductor] settings.json 未找到或格式错误,将使用并创建默认设置.")
            self.global_settings = {
                "stt_model": "large-v3",
                "tts_model": "kokoro",
                "global_llm_override": {
                    "enabled": False,
                    "model": next(iter(LLM_MODELS.keys()))
                },
                "director": {
                    "invocation_interval": 0,
                    "model": "gpt-4.1-mini"
                },
                "audio": {
                    "global_volume": 0.8,
                    "global_playback_rate": 1.0,
                    "synthesis_speeds": {
                        "zh": 1.26,
                        "en": 1.1,
                        "ja": 1.15
                    }
                }
            }
        if 'user_preferences' not in self.global_settings:
            self.global_settings['user_preferences'] = {
                "mru_agents": {
                    "roleplay": [],
                    "project": []
                }
            }
        
        if 'external_project_roots' not in self.global_settings:
            self.global_settings['external_project_roots'] = []
            
        self.save_global_settings()

    def save_global_settings(self):
        """将当前全局设置保存到 settings.json."""
        try:
            with open('settings.json', 'w', encoding='utf-8') as f:
                json.dump(self.global_settings, f, ensure_ascii=False, indent=4)
        except IOError as e:
            print(f"[Conductor] 无法写入 settings.json: {e}")

    def _update_nested_dict(self, d: dict, key: str, value):
        """使用点表示法更新嵌套字典."""
        keys = key.split('.')
        for k in keys[:-1]:
            d = d.setdefault(k, {})
        d[keys[-1]] = value
        
        
    def delete_and_load_next_session(self, session_id_to_delete: str, path: str = None):
        """
        [v3 修正] 健壮的删除逻辑,支持不同工作空间的删除策略.
        """
        # 1. 备份旧列表(仅用于 roleplay 模式寻找邻居)
        old_sessions = []
        if self.active_workspace == 'roleplay':
            old_sessions = self.session_manager.get_session_list(workspace='roleplay')

        # 2. 执行物理删除
        success = self.session_manager.delete_session(session_id_to_delete, workspace=self.active_workspace, path=path)
        if not success:
            self.socketio.emit('notification', {'message': '删除失败,请检查日志.', 'isError': True})
            return

        # 3. 根据工作空间执行不同的后续逻辑
        if self.active_workspace == 'project':
            # 工程模式:树状结构复杂,删除后直接刷新树,并清空当前会话(如果删的是当前的)
            print(f"[Conductor] Project node deleted: {path or session_id_to_delete}")
            self._trigger_workspace_refresh()
            
            if self.current_session and self.current_session.get('session_id') == session_id_to_delete:
                self.current_session = None
                self.current_session_path = None
                self.current_session_agents.clear()
                # 强制前端重置到占位状态
                self.socketio.emit('force_sync_state', self.get_atomic_sync_data())
            return

        else:
            # Roleplay 模式:扁平列表,尝试加载被删会话的"邻居"
            new_sessions = self.session_manager.get_session_list(workspace='roleplay')
            self.socketio.emit('session_list', {'sessions': new_sessions})

            next_session_id = None
            if new_sessions:
                # 找到被删会话在旧列表中的位置
                try:
                    deleted_index = 0
                    for i, s in enumerate(old_sessions):
                        if s.get('session_id') == session_id_to_delete:
                            deleted_index = i
                            break
                    
                    # 尝试选取相同索引的项,如果超限则选最后一项
                    if deleted_index < len(new_sessions):
                        next_session_id = new_sessions[deleted_index]['session_id']
                    else:
                        next_session_id = new_sessions[-1]['session_id']
                except Exception as e:
                    print(f"[Conductor] 寻找邻居会话时出错: {e}")
                    next_session_id = new_sessions[0]['session_id']

            # 执行加载或创建
            if next_session_id:
                self.load_session(next_session_id)
            else:
                self.create_new_session()
        
        
    def delete_message(self, message_index: int):
        """
        根据永久索引ID删除一条消息.
        - 在 chat_history 中用 None 占位.
        - 在 llm_context 中彻底移除.
        - [v2 修正] 在删除前,检查并取消其钉住状态.
        """
        if not self.current_session:
            return

        # 防止删除的消息作为一个"幽灵"钉住项残留.
        # 在执行任何删除操作前,先检查这条消息是否在钉住列表中.
        pinned_messages = self.current_session['metadata'].get('pinned_messages', [])
        is_pinned = any(msg.get('index_id') == message_index for msg in pinned_messages)
        if is_pinned:
            print(f"[Conductor-Delete] 消息 {message_index} 被钉住,将在删除前自动取消钉住.")
            self.unpin_message(message_index)
        

        # --- 操作 chat_history ---
        chat_history = self.current_session.get('chat_history', [])
        if not (0 <= message_index < len(chat_history) and chat_history[message_index] is not None):
            print(f"[Conductor] 删除失败:索引 {message_index} 无效或已被删除.")
            return

        print(f"[Conductor] 在 chat_history 中将索引 {message_index} 置为 None.")
        chat_history[message_index] = None

        # --- 操作 llm_context ---
        llm_context = self.current_session.get('llm_context', [])
        original_llm_context_len = len(llm_context)
        self.current_session['llm_context'] = [
            msg for msg in llm_context if msg.get('index_id') != message_index
        ]
        new_llm_context_len = len(self.current_session['llm_context'])

        if new_llm_context_len < original_llm_context_len:
            print(f"[Conductor] 从 llm_context 中移除了 index_id 为 {message_index} 的消息.")
        else:
            print(f"[Conductor] 警告:在 llm_context 中未找到 index_id 为 {message_index} 的消息.可能已被记忆压缩或钉住操作清除.")

        # --- 收尾工作 ---
        self.save_current_session()
        self.socketio.emit('message_deleted', {'index': message_index})
        
    def pin_message(self, message_index: int):
        """[v2 修正] 根据永久索引ID钉住一条消息,并将其从主对话流中移除."""
        if not self.current_session: return

        # 1. 在"会话档案"(chat_history)中寻找消息.
        chat_history = self.current_session.get('chat_history', [])
        if not (0 <= message_index < len(chat_history) and chat_history[message_index] is not None):
            print(f"[Conductor-Pin] 钉住失败:索引 {message_index} 无效或消息已被删除.")
            return

        message_from_history = chat_history[message_index]
        index_id = message_from_history.get('index_id')

        # 2. 检查是否已钉住
        pinned_messages = self.current_session['metadata'].get('pinned_messages', [])
        if any(msg.get('index_id') == index_id for msg in pinned_messages):
            print(f"[Conductor-Pin] 消息 {index_id} 已被钉住,无需操作.")
            return

        # 3. 从档案消息重建API格式的消息
        llm_formatted_message = None
        if message_from_history.get('role') == 'user':
            llm_formatted_message = {
                "role": "user", "name": "User", 
                "content": f"<pinned_messages>[User]: {message_from_history['content']}</pinned_messages>", 
                "index_id": index_id
            }
        elif message_from_history.get('role') == 'assistant':
            agent_id = message_from_history['agent_id']
            agent_json = self.current_session_agents.get(agent_id)
            agent_name = agent_json.get('display_name', agent_id) if agent_json else agent_id
            llm_formatted_message = {
                "role": "assistant", "name": agent_id, 
                "content": f"<pinned_messages>[{agent_name}]: {message_from_history['content']}</pinned_messages>", 
                "index_id": index_id
            }
        
        # 4. 存入钉住列表
        if llm_formatted_message:
            pinned_messages.append(llm_formatted_message)
            self.current_session['metadata']['pinned_messages'] = pinned_messages
            
            # --- [核心修复] 从主对话流 llm_context 中移除此消息 ---
            llm_context = self.current_session.get('llm_context', [])
            self.current_session['llm_context'] = [
                msg for msg in llm_context if msg.get('index_id') != index_id
            ]
            print(f"[Conductor-Pin] 消息 {index_id} 已从 llm_context 移至 pinned_messages.")
            # --- 修复结束 ---

            self.save_current_session()
            self.socketio.emit('message_state_updated', {'index_id': index_id, 'is_pinned': True})


    def unpin_message(self, message_index: int):
        """[v2 修正] 根据永久索引ID取消钉住一条消息,并将其插回主对话流的正确位置."""
        if not self.current_session: return

        pinned_messages = self.current_session['metadata'].get('pinned_messages', [])
        message_to_unpin = None
        
        # 1. 寻找并分离要取消钉住的消息
        for msg in pinned_messages:
            if msg.get('index_id') == message_index:
                message_to_unpin = msg
                break
        
        if not message_to_unpin:
            print(f"[Conductor-Pin] 取消钉住失败:在已钉住列表中未找到消息 {message_index}.")
            return

        # 2. 从钉住列表中移除
        self.current_session['metadata']['pinned_messages'] = [
            msg for msg in pinned_messages if msg.get('index_id') != message_index
        ]

        # 3. 清理消息内容,移除 <pinned_messages> 标签
        original_content = message_to_unpin.get('content', '')
        cleaned_content = re.sub(r'</?pinned_messages>', '', original_content)
        message_to_unpin['content'] = cleaned_content

        # 4. 将消息插回主对话流并重新排序以保证时间线正确
        llm_context = self.current_session.get('llm_context', [])
        llm_context.append(message_to_unpin)
        llm_context.sort(key=lambda m: m.get('index_id', float('inf')))
        self.current_session['llm_context'] = llm_context
        print(f"[Conductor-Pin] 消息 {message_index} 已移回 llm_context 并排序.")

        # 5. 持久化并广播
        self.save_current_session()
        self.socketio.emit('message_state_updated', {'index_id': message_index, 'is_pinned': False})
            
            
    def edit_message(self, message_index: int, new_content: str):
        """根据永久索引ID编辑一条消息."""
        if not self.current_session: return

        # 1. 更新 chat_history
        chat_history = self.current_session.get('chat_history', [])
        if not (0 <= message_index < len(chat_history) and chat_history[message_index] is not None):
            print(f"[Conductor-Edit] 编辑失败:索引 {message_index} 无效或消息已被删除.")
            return
        
        target_message_ui = chat_history[message_index]
        print(f"[Conductor-Edit] 正在更新 chat_history 中索引为 {message_index} 的消息.")
        target_message_ui['content'] = new_content

        # 2. 更新 llm_context
        llm_context = self.current_session.get('llm_context', [])
        message_found_in_llm_context = False
        for msg in llm_context:
            if msg.get('index_id') == message_index:
                # 重建 content 字段
                if msg.get('role') == 'user':
                    msg['content'] = f"[User]: {new_content}"
                elif msg.get('role') == 'assistant':
                    agent_id = msg.get('name')
                    # --- 核心修复 #3:从缓存获取 agent_json ---
                    agent_json = self.current_session_agents.get(agent_id)
                    agent_name = agent_json.get('display_name', agent_id) if agent_json else agent_id
                    msg['content'] = f"[{agent_name}]: {new_content}"
                message_found_in_llm_context = True
                print(f"[Conductor-Edit] 已更新 llm_context 中对应的消息.")
                break # 找到就停止
        
        if not message_found_in_llm_context:
            print(f"[Conductor-Edit] 警告:在 llm_context 中未找到要编辑的消息,可能已被压缩.")

        # 3. 更新 pinned_messages (核心修复)
        pinned_messages = self.current_session['metadata'].get('pinned_messages', [])
        for msg in pinned_messages:
            if msg.get('index_id') == message_index:
                # 同样需要重建 content,并保留 pinned 标签
                if msg.get('role') == 'user':
                    msg['content'] = f"<pinned_messages>[User]: {new_content}</pinned_messages>"
                elif msg.get('role') == 'assistant':
                    agent_id = msg.get('name')
                    agent_json = self.current_session_agents.get(agent_id)
                    agent_name = agent_json.get('display_name', agent_id) if agent_json else agent_id
                    msg['content'] = f"<pinned_messages>[{agent_name}]: {new_content}</pinned_messages>"
                print(f"[Conductor-Edit] 已更新 pinned_messages 中对应的消息.")
                break

        # 4. 持久化并广播
        self.save_current_session()
        self.socketio.emit('message_edited', {
            'index_id': message_index,
            'message': target_message_ui # 发送完整的 UI 消息对象,包含附件
        })
        
        
    
    def handle_read_aloud_request(self, text: str):
        """
        [新方法] 处理来自前端的单条消息朗读请求.
        """
        if not text or not text.strip():
            return

        print(f"[Conductor] 收到朗读请求: '{text[:50]}...'")
        fragments = segment_text_into_id_tagged_fragments(text)
        if fragments:
            # 使用 'chat' 模式,这样新的聊天回复可以正常打断它
            self.tts_task_queue.put({'segments': fragments, 'mode': 'chat'})
        

    def _assemble_agent_package(self, agent_id: str) -> dict | None:
        """
        [v2 修正] 实时组装一个 Agent 的完整上下文包.
        现在它不仅查找户籍,还会确保中央缓存 self.current_session_agents 被原子化地更新.
        """
        # 1. 尝试从中央缓存获取
        agent_full_data = self.current_session_agents.get(agent_id)

        # 2. 如果缓存中没有,或者缓存的是不完整的旧数据,则执行"户籍查询与登记"
        if not agent_full_data or 'config' not in agent_full_data:
            print(f"[Conductor-Package] Agent '{agent_id}' 不在或不完整于会话缓存中.执行全局查找")
            all_agents_map = {agent['id']: agent for agent in self.session_manager.get_agent_list()}
            agent_full_data = all_agents_map.get(agent_id)
            
            if not agent_full_data:
                print(f"[Conductor] [FATAL] 全局查找后仍然找不到 agent_id '{agent_id}'.")
                self.socketio.emit('system_error', {'message': f"Agent '{agent_id}' definition not found."})
                return None
            
            # [关键修复] 将查到的完整户籍信息,登记到中央缓存中
            print(f"[Conductor-Package] 已找到并更新 Agent '{agent_id}' 的缓存.")
            self.current_session_agents[agent_id] = agent_full_data

        # 3. 从现在保证有效的缓存中提取信息
        agent_config = agent_full_data.get('config')
        if not agent_config:
            # 这一步现在是双重保险
            print(f"[Conductor] [FATAL] Agent '{agent_id}' 的缓存数据中缺少 'config' 字段.")
            return None

        # 4. 组装 package
        package = agent_config.copy()
        package['agent_id'] = agent_id
        package['display_name'] = agent_full_data.get('name', agent_id)

        # 5. 安全地获取 prompt IDs
        persona_id = agent_config.get('persona_id')
        role_id = agent_config.get('role_id')
        schema_id = agent_config.get('schema_id')

        if not all([persona_id, role_id, schema_id]):
            print(f"[Conductor] [FATAL] Agent '{agent_id}' 的 agent.json 配置不完整.缺少 persona_id, role_id, 或 schema_id.")
            return None

        # 6. 加载 prompt 内容
        package['persona_prompt_content'] = self.session_manager.get_prompt_content(
            'agents/personas', persona_id
        )
        package['role_prompt_content'] = self.session_manager.get_prompt_content(
            'agents/roles', role_id
        )
        package['schema_prompt_content'] = self.session_manager.get_prompt_content(
            'agents/schemas', schema_id
        )
        
        return package
        
    def update_session_settings(self, data: dict):
        """
        [v2 修正] 处理来自前端的会话设置更新请求.
        这个版本移除了破坏性的 load_session 调用,以提供更流畅的UX,
        并根据当前工作空间调用正确的刷新逻辑.
        """
        session_id = data.get('session_id')
        updates = data.get('updates', {})

        if not self.current_session or self.current_session['session_id'] != session_id:
            print(f"[Conductor] 警告: 收到非当前会话 ({session_id}) 的设置更新请求,已忽略.", flush=True)
            return

        print(f"[Conductor] 收到会话 {session_id} 的设置更新: {json.dumps(updates, ensure_ascii=False, indent=2)}", flush=True)

        # 1. 更新内存中的 self.current_session
        
        # 特殊处理 active_agent_ids,因为它需要刷新内部缓存
        if 'active_agent_ids' in updates:
            self.current_session['metadata']['active_agent_ids'] = updates.pop('active_agent_ids')
            
            # --- 手动刷新 agent 缓存 ---
            self.current_session_agents.clear()
            active_agent_ids = self.current_session.get('metadata', {}).get('active_agent_ids', [])
            all_agents_map = {agent['id']: agent for agent in self.session_manager.get_agent_list()}
            for agent_id in active_agent_ids:
                if agent_id in all_agents_map:
                    self.current_session_agents[agent_id] = all_agents_map[agent_id]
            print("[Conductor] 因 active_agent_ids 变更,已手动刷新内部 agent 缓存.")

        # 特殊处理顶层字段 (如 title)
        if 'title' in updates:
            self.current_session['title'] = updates.pop('title')

        # 使用 _update_nested_dict 处理所有嵌套字段 (这些字段应该在 settings 字典内部)
        for key, value in updates.items():
            if key.startswith('context_injection.parent_lod_selections.'):
                # 【核心修复】特殊处理:路径中可能包含点(如 v4.3),不能使用 _update_nested_dict 分割
                path_key = key.replace('context_injection.parent_lod_selections.', '')
                lod_dict = self.current_session['settings'].setdefault('context_injection', {}).setdefault('parent_lod_selections', {})
                lod_dict[path_key] = value
            else:
                self._update_nested_dict(self.current_session['settings'], key, value)

        # 2. 保存到磁盘
        self.save_current_session()

        # 3. 广播更新给所有客户端 (非破坏性)
        # session_updated 会让所有客户端的右侧面板同步
        self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(self.current_session))
        
        # 根据工作空间,调用正确的列表/导航器刷新逻辑
        if self.active_workspace == 'project':
            self._trigger_workspace_refresh()
        else: # roleplay
            self.socketio.emit('session_list', {'sessions': self.session_manager.get_session_list(workspace='roleplay')})
        
    #--- 工作空间和文件管理相关方法 ---
    def _trigger_workspace_refresh(self):
        """[新私有方法] 触发工作空间导航栏的刷新."""
        if self.socketio:
            print(f"[Conductor] 触发工作空间 '{self.active_workspace}' 刷新")
            sessions_data = self.session_manager.get_session_list(workspace=self.active_workspace)
            self.socketio.emit('workspace_updated', {'sessions': sessions_data})


    def create_project(self, project_name: str):
        """[新方法] 创建一个新项目(即一个顶级文件夹)."""
        # 在这里可以添加对 project_name 的合法性校验
        path = os.path.join('projects', project_name)
        success = self.session_manager.create_folder(path)
        if success:
            self._trigger_workspace_refresh()
        else:
            self.socketio.emit('system_error', {'message': f"创建项目 '{project_name}' 失败."})
            

    def handle_open_document(self, data: dict):
        """响应前端请求,读取并发送项目文件内容(Document 或 Manifest)."""
        path = data.get('path')
        file_type = data.get('file_type', 'summary') # 内部逻辑仍对应 summary.md 文件
        if not path: return

        file_data = self.session_manager.read_project_file(path, file_type=file_type)
        if file_data is not None:
            content_to_send = file_data.get('content', '')
            # 发送给前端的事件名保持 summary_content 以兼容现有前端监听,但逻辑已归类为 Document
            self.socketio.emit('summary_content', {
                'path': path, 
                'content': content_to_send, 
                'file_type': file_type
            })
        else:
            display_name = "Document" if file_type == 'summary' else "Manifest"
            self.socketio.emit('system_error', {'message': f"Could not read {display_name} for '{path}'.", 'sound': 'error'})


    def handle_save_document(self, data: dict):
        """处理保存项目文件(Document 或 Manifest)的请求."""
        path = data.get('path')
        content = data.get('content')
        file_type = data.get('file_type', 'summary')
        
        if path is None or content is None: return

        success = self.session_manager.write_project_file(path, content, file_type=file_type)

        if success:
            display_name = "Document" if file_type == 'summary' else "Manifest"
            self.socketio.emit('notification', {'message': f"{display_name} for '{os.path.basename(path)}' saved."})
        else:
            display_name = "Document" if file_type == 'summary' else "Manifest"
            self.socketio.emit('system_error', {'message': f"Failed to save {display_name} for '{path}'.", 'sound': 'error'})



    def handle_delete_project_file(self, data: dict):
        """处理删除项目文件的请求"""
        path = data.get('path')
        file_type = data.get('file_type')
        if not path or not file_type: return

        success = self.session_manager.delete_project_file(path, file_type)
        if success:
            display_name = "Document" if file_type == 'summary' else "Manifest"
            self.socketio.emit('notification', {'message': f"{display_name} deleted."})
            # 删除后,重新触发一次读取,让前端回归默认模板状态
            self.handle_open_document({'path': path, 'file_type': file_type})
        else:
            display_name = "Document" if file_type == 'summary' else "Manifest"
            self.socketio.emit('system_error', {'message': f"Failed to delete {display_name}."})


    def create_folder_in_path(self, parent_path: str, folder_name: str):
        """[新方法] 在指定路径下创建新文件夹."""
        # parent_path 是相对于 'sessions/' 的路径
        new_folder_path = os.path.join(parent_path, folder_name)
        success = self.session_manager.create_folder(new_folder_path)
        if success:
            self._trigger_workspace_refresh()
        else:
            self.socketio.emit('system_error', {'message': f"在 '{parent_path}' 下创建文件夹 '{folder_name}' 失败."})


    def create_session_in_path(self, dir_path: str, workflow_id: str):
        """[新方法] 在指定目录下创建新会话."""
        try:
            # --- 从工作流配置中动态获取 Agent 列表,而不是硬编码 ---
            workflow_config = self.session_manager.load_workflow_config(workflow_id)
            if not workflow_config:
                 raise ValueError(f"创建新会话失败:无法加载工作流 '{workflow_id}' 的配置.")
            
            agent_ids = workflow_config.get('default_active_agent_ids', [self.default_agent_id])
            # 假设默认 agent 总是可用的
            new_session_data = self.session_manager.create_new_session_data(
                agent_ids=agent_ids,
                workspace='project',
                workflow_id=workflow_id,
                target_dir_path=dir_path
            )
            
            if new_session_data:
                self.session_manager.save_session(new_session_data, workspace='project')
                self._trigger_workspace_refresh()
                # 自动加载这个新会话.load_session 内部会发送 force_sync_state,这是唯一需要的事件.
                self.load_session(session_id=new_session_data['session_id'], path=new_session_data['path'])
                # [修复] 删除下面这两行多余的代码
                # response_data = self._prepare_session_data_for_frontend(self.current_session)
                # self.socketio.emit('session_loaded', response_data)
            else:
                raise ValueError("create_new_session_data 返回 None")
        except Exception as e:
            error_message = f"在 '{dir_path}' 创建会话失败: {e}"
            print(f"[Conductor] {error_message}")
            self.socketio.emit('system_error', {'message': error_message})


    def delete_node(self, path: str):
        """[新方法] 删除一个节点(文件或文件夹)."""
        success = self.session_manager.delete_node(path)
        if success:
            # 如果删除的是当前会话,需要加载下一个
            if hasattr(self, 'current_session_path') and self.current_session_path == path:
                self.current_session = None
                self.current_session_path = None
                # 这里的逻辑可以复用 delete_and_load_next_session 的一部分,但更简单的是先只刷新列表
            self._trigger_workspace_refresh()
        else:
            self.socketio.emit('system_error', {'message': f"删除节点 '{path}' 失败."})
            
            
    def rename_node(self, data: dict):
        """[新方法] 处理节点重命名请求."""
        success = self.session_manager.rename_node(data, workspace=self.active_workspace)
        if success:
            # 重命名成功后,最可靠的方式是强制刷新整个工作区
            self._trigger_workspace_refresh()
            # 如果重命名的是当前会话,还需要更新当前会话的标题
            if self.current_session and data.get('session_id') == self.current_session.get('session_id'):
                self.current_session['title'] = data.get('new_name')
                self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(self.current_session))
        else:
            self.socketio.emit('system_error', {'message': f"重命名失败: {data}"})
            
            
    def switch_workspace(self, workspace_id: str):
        """
        [新方法] 处理工作空间切换的核心逻辑.
        """
        if self.active_workspace == workspace_id:
            print(f"[Conductor] Workspace is already '{workspace_id}'. No action taken.")
            return

        print(f"[Conductor] Switching workspace from '{self.active_workspace}' to '{workspace_id}'")
        self.active_workspace = workspace_id

        # 关键:切换工作空间意味着当前会话上下文失效.必须清空.
        self.current_session = None
        self.current_session_path = None
        self.current_session_agents.clear()

        # 使用 get_atomic_sync_data 生成一个全新的、基于新工作空间的状态包.
        # 这个方法现在会因为 self.active_workspace 的改变而返回完全不同的数据.
        sync_data = self.get_atomic_sync_data()

        # 通过 force_sync_state 将这个权威状态包强制推送给前端.
        # 前端监听到这个事件后,会用 renderUIFromState() 重绘整个界面.
        self.socketio.emit('force_sync_state', sync_data)
        print(f"[Conductor] Emitted force_sync_state for new workspace '{workspace_id}'.")
        
        
    def _update_mru_list(self, agent_id: str):
        """将指定的 agent_id 移动到当前工作空间 MRU 列表的顶部."""
        prefs = self.global_settings.setdefault('user_preferences', {})
        mru_agents = prefs.setdefault('mru_agents', {})
        workspace_mru = mru_agents.setdefault(self.active_workspace, [])
        
        # 移除已存在的项
        if agent_id in workspace_mru:
            workspace_mru.remove(agent_id)
        
        # 添加到列表顶部
        workspace_mru.insert(0, agent_id)
        
        # 保持列表长度,例如最多20个
        mru_agents[self.active_workspace] = workspace_mru[:20]
        
        self.save_global_settings()
        
    def add_agent_to_session(self, agent_id: str):
        if not self.current_session or not agent_id: return
        
        active_ids = self.current_session['metadata'].get('active_agent_ids', [])
        if agent_id not in active_ids:
            active_ids.append(agent_id)
            self.current_session['metadata']['active_agent_ids'] = active_ids

            # 之前这里只修改了 active_ids 列表,忘记了初始化 agent_data.
            # 现在,我们为新加入的 agent 创建它的初始状态.
            agent_data_map = self.current_session['metadata'].get('agent_data', {})
            if agent_id not in agent_data_map:
                # 1. 查找该 agent 的完整定义
                all_agents_map = {agent['id']: agent for agent in self.session_manager.get_agent_list()}
                agent_full_data = all_agents_map.get(agent_id)
                
                # 默认初始化为空,除非 agent.json 明确定义了初始状态
                initial_state = ""  # You have just joined the conversation...
                if agent_full_data and agent_full_data.get('config'):
                    initial_state = agent_full_data['config'].get("initial_private_state", "")

                # 2. 在 agent_data 中创建它的条目
                agent_data_map[agent_id] = {
                    "private_state": initial_state,
                    "session_summary": ""
                }
                self.current_session['metadata']['agent_data'] = agent_data_map
                print(f"[Conductor] 已为新加入的 agent '{agent_id}' 初始化了记忆块.")

            self.save_current_session()
            self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(self.current_session))

    def remove_agent_from_session(self, agent_id: str):
        if not self.current_session or not agent_id: return

        active_ids = self.current_session['metadata'].get('active_agent_ids', [])
        if agent_id in active_ids:
            active_ids.remove(agent_id)
            self.current_session['metadata']['active_agent_ids'] = active_ids
            self.save_current_session()
            self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(self.current_session))

    def _get_next_random_speaker_id(self):
        """后勤部核心算法:根据历史衰减和基础权重决定下一个发言者"""
        active_agents = self.current_session['metadata'].get('active_agent_ids', [])
        if not active_agents: return None

        decay_factor = float(self.current_session_settings.get('random_decay', 1.0))
        base_weights = self.current_session_settings.get('random_weights', {})
        
        # --- 核心修复:只考虑 Base Weight > 0 的合格角色 ---
        eligible_agents = [aid for aid in active_agents if float(base_weights.get(aid, 1.0)) > 0]
        if not eligible_agents: return None

        n = len(eligible_agents)
        role_replies = [msg for msg in self.current_session['llm_context'] if msg.get('role') == 'assistant']
        
        # 只关注合格角色在历史中的出现情况
        recent_replies = role_replies[-(n-1):] if n > 1 else []
        recent_ids = [msg.get('name') for msg in recent_replies]

        candidates = []
        final_weights = []
        for aid in eligible_agents:
            bw = float(base_weights.get(aid, 1.0))
            # 计算衰减:仅针对合格角色计算其在 N-1 窗口内的出现次数
            k = recent_ids.count(aid)
            decay = max(0.0, 1.0 - (k * decay_factor))
            
            candidates.append(aid)
            final_weights.append(bw * decay)

        import random
        # 如果合格角色全部被衰减为 0(例如轮流完了一圈),则在合格角色中平权随机
        if not candidates or sum(final_weights) <= 0:
            selected_id = random.choice(eligible_agents)
            debug_info = {aid: "Fallback (Equal among Eligible)" for aid in eligible_agents}
        else:
            selected_id = random.choices(candidates, weights=final_weights, k=1)[0]
            debug_info = dict(zip(candidates, [round(w, 2) for w in final_weights]))
        
        return selected_id, debug_info

    def handle_execute_random_speaker(self, data):
        """手动触发随机调度的入口"""
        if not self.current_session: return
        res = self._get_next_random_speaker_id()
        if not res: return
        
        selected_id, debug_weights = res
        print(f"[Random Logistics] Manual Debug Roll: {selected_id} | Weights: {debug_weights}")
        #self.socketio.emit('notification', {
        #    'message': f"[Manual] Roll Result: {selected_id}\nWeights: {json.dumps(debug_weights)}"
        #})
        self.trigger_reply(selected_id)
            
            
    def _calculate_parent_lod_info(self, session_path_str: str) -> dict:
        """
        [v4 Fix] 封装了计算父级LOD信息的逻辑,现在能同时处理内部(相对)和外部(绝对)路径,并正确显示顶级项目名.
        """
        if not session_path_str:
            return {}

        parent_lod_info = {}
        try:
            session_full_path = Path(self.session_manager._get_full_path(session_path_str)).resolve()

            # --- 确定扫描的终点 ---
            stop_at_path = None
            if os.path.isabs(session_path_str):
                try:
                    ai_hub_index = session_full_path.parts.index('.ai_hub')
                    stop_at_path = Path(*session_full_path.parts[:ai_hub_index])
                except ValueError:
                    return {}
            else:
                sessions_root_path = Path(self.session_manager.sessions_dir).resolve()
                stop_at_path = sessions_root_path / 'projects'

            # --- 开始向上遍历 ---
            current_path = session_full_path.parent
            while current_path and current_path != stop_at_path.parent and stop_at_path in current_path.parents:
                path_key = str(current_path).replace('\\', '/')
                
                summary_data = self.session_manager.read_project_file(path_key, file_type='summary')
                if summary_data and summary_data.get('metadata'):
                    lod_map = summary_data['metadata'].get('lod_map')
                    if lod_map:
                        # [BUG FIX] 如果当前文件夹是 .ai_hub,就用它爹的名字
                        display_name = current_path.name
                        if display_name == '.ai_hub':
                            display_name = current_path.parent.name

                        parent_lod_info[path_key] = {
                            "name": display_name,
                            "lod_map": lod_map
                        }
                current_path = current_path.parent
        except Exception as e:
            print(f"[Conductor-LOD] Error calculating parent LOD info for '{session_path_str}': {e}")
        
        return parent_lod_info
    
    def force_summarize_session(self):
        """手动强制触发一次记忆压缩."""
        if not self.current_session:
            self.socketio.emit('notification', {'message': 'No active session to summarize.'})
            return

        if not self.memory_compression_lock.acquire(blocking=False):
            self.socketio.emit('notification', {'message': 'A summarization job is already in progress.'})
            return
        
        print("[Memory] 收到手动触发总结请求.")
        self.socketio.emit('notification', {'message': 'Manual summarization triggered...'}) 
        # 强制剪枝到只剩1条消息(通常是系统初始消息)
        self._execute_memory_compression(force_prune_to=1)

    def clear_session_context(self):
        """
        彻底清空当前会话的逻辑上下文,但保留 UI 历史和 Pinned Messages.
        """
        if not self.current_session:
            return

        print(f"[Conductor] 执行 ClearContext: Session {self.current_session['session_id']}")

        # 1. 重置 LLM 对话上下文 (只保留最开始的系统提示)
        self.current_session['llm_context'] = [
            {"role": "user", "name": "System", "content": "*** The conversation begins here. ***"}
        ]

        # 2. 清理总结 (Summary)
        self.current_session['metadata']['public_shared_summary'] = ""
        
        # 3. 重置 Agent 状态和私有总结
        for agent_id, data in self.current_session['metadata']['agent_data'].items():
            data['session_summary'] = ""
            agent_package = self._assemble_agent_package(agent_id)
            if agent_package:
                data['private_state'] = agent_package.get("initial_private_state", "")
            else:
                data['private_state'] = ""

        # 4. 重置计数器与导演笔记
        self.current_session['metadata']['turn_count'] = 0
        self.current_session['metadata']['director_notes'] = []

        # 5. 在 UI 历史中插入分界线消息
        message_index_id = len(self.current_session['chat_history'])
        current_ts = datetime.now().astimezone().strftime('%H:%M')
        divider_msg = {
            "role": "system_event",
            "content": "Context Cleared - New Start",
            "type": "divider", 
            "index_id": message_index_id,
            "timestamp": current_ts
        }
        self.current_session['chat_history'].append(divider_msg)

        # 6. 保存并发送增量更新
        self.save_current_session()
        # 发送 session_updated 刷新右侧面板,发送 new_message 渲染分界线
        self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(self.current_session))
        self.socketio.emit('new_message', divider_msg)

        
    def handle_director_result(self, result: dict):
        """处理导演分析结果,使用统一解析器并记录日志."""
        response_session_id = result.get('session_id')
        if not self.current_session or self.current_session['session_id'] != response_session_id:
            return

        response_text = result.get('content', '')
        current_turn_count = self.current_session['metadata'].get('turn_count', 0)
        # 恢复被我删掉的定义
        invocation_interval = self.current_session_settings.get('director', {}).get('invocation_interval', 1)

        # 使用统一解析器,并打上 director 标签
        parsed_data = self._parse_llm_output(response_text, task_label="director")
        clapperboard = parsed_data.get("metadata_json")

        if clapperboard:
            try:
                notes = clapperboard.get("directorial_notes", [])
                
                for note in notes:
                    note['created_at_turn'] = current_turn_count
                    # 强制转换 duration 为 int,防止 LLM 返回字符串导致后续计算崩溃
                    try:
                        raw_duration = note.get('duration', invocation_interval)
                        note['duration'] = int(raw_duration)
                    except (ValueError, TypeError):
                        note['duration'] = invocation_interval
                    
                    # ttl (Time To Live) 同样需要确保是整数
                    note['ttl'] = note['duration']

                
                self.current_session['metadata']['director_notes'] = notes
                
                print("-" * 30, flush=True)
                print(f"ACTION: Stored {len(notes)} new directorial notes.", flush=True)

                self.save_current_session()
            except json.JSONDecodeError as e:
                print(f"[Director] 解析导演响应JSON时失败: {e}", flush=True)
                
        else:
            print("[Director] WARNING: No valid JSON block found in director's response.", flush=True)
            print("--- RAW DIRECTOR RESPONSE ---", flush=True)
            print(response_text, flush=True)
            print("--- END RAW RESPONSE ---", flush=True)

        print("=" * 70 + "\n", flush=True)
        
        
    def move_node(self, data: dict):
        """[新方法] 处理节点移动请求,并触发刷新."""
        success = self.session_manager.move_node(data)
        if success:
            self._trigger_workspace_refresh()
        else:
            self.socketio.emit('system_error', {'message': f"Failed to move node: {data.get('source_path')}", 'sound': 'error'})
            
            
                
    def add_external_project(self, data):
        """SocketIO handler: 接收前端发来的文本路径并进行处理."""
        path = data.get('path')
        if not path:
            self.socketio.emit('system_error', {'message': 'Path cannot be empty.', 'sound': 'error'})
            return

        print(f"[Conductor] Received request to add external project path: {path}")

        # 核心验证:检查路径是否存在且为文件夹
        if not os.path.isdir(path):
            self.socketio.emit('system_error', {'message': f'Invalid path: Not a directory or does not exist.\nPath: {path}', 'sound': 'error'})
            return

        roots = self.global_settings.get('external_project_roots', [])
        
        # 路径标准化并查重
        normalized_path = os.path.normpath(path)
        if normalized_path in roots:
            self.socketio.emit('notification', {'message': f'Path already exists: {normalized_path}'})
            return

        # 检查或创建 .ai_hub 文件夹
        ai_hub_path = os.path.join(normalized_path, '.ai_hub')
        self.session_manager.create_folder(ai_hub_path, is_absolute_path=True)

        # 更新设置并保存
        roots.append(normalized_path)
        self.global_settings['external_project_roots'] = roots
        self.save_global_settings()
        
        # 广播更新,让前端的模态框刷新
        self.socketio.emit('global_settings_changed', self.global_settings)
        self.socketio.emit('notification', {'message': f'Successfully mounted {normalized_path}'})
        
    def remove_external_project(self, data):
        path_to_remove = data.get('path')
        print(f"\n[DEBUG-BACKEND] remove_external_project CALLED with path: {path_to_remove}")
        
        if not path_to_remove: 
            print("[DEBUG-BACKEND] Path is empty, aborting.")
            return

        roots = self.global_settings.get('external_project_roots', [])
        print(f"[DEBUG-BACKEND] Current roots in settings: {roots}")
        
        if path_to_remove in roots:
            roots.remove(path_to_remove)
            self.global_settings['external_project_roots'] = roots
            self.save_global_settings()
            self.socketio.emit('global_settings_changed', self.global_settings)
            self.socketio.emit('notification', {'message': f'Unmounted {path_to_remove}'})
            print(f"[DEBUG-BACKEND] Successfully removed and saved.")
        else:
            print(f"[DEBUG-BACKEND] Path {path_to_remove} not found in roots.")
            self.socketio.emit('notification', {'message': f'Path not found: {path_to_remove}', 'isError': True})
            
            
    def parse_llm_output(raw_response: str) -> dict:
        """
        一个健壮的解析器,用于处理新的信封协议和旧的JSON格式.
        """
        # --- 关键:为原始输出创建一个专门的日志文件 ---
        # 这样可以避免控制台截断问题
        log_dir = "logs/raw_llm_responses"
        os.makedirs(log_dir, exist_ok=True)
        timestamp = datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S_%f')
        log_file_path = os.path.join(log_dir, f"{timestamp}.log")
        with open(log_file_path, 'w', encoding='utf-8') as f:
            f.write(raw_response)
        
        # --- 默认返回值,确保在任何失败情况下都有一个基本结构 ---
        parsed_data = {
            "cognition_content": None,
            "metadata_json": None,
            "speech_content": None,
            "parsing_method": "none"
        }

        # --- 检查是否是信封协议 ---
        if "[[[" in raw_response and "]]]" in raw_response:
            parsed_data["parsing_method"] = "envelope"
            
            # 独立提取每个块
            cognition_match = re.search(r'\[\[\[COGNITION\]\]\](.*?)\[\[\[/COGNITION\]\]\]', raw_response, re.DOTALL)
            if cognition_match:
                parsed_data["cognition_content"] = cognition_match.group(1).strip()

            metadata_match = re.search(r'\[\[\[METADATA\]\]\](.*?)\[\[\[/METADATA\]\]\]', raw_response, re.DOTALL)
            if metadata_match:
                metadata_str = metadata_match.group(1).strip()
                # 只有在METADATA块内部才尝试解析JSON
                try:
                    # 寻找被```json ... ```包裹的代码块
                    json_block_match = re.search(r'```json\n(.*?)\n```', metadata_str, re.DOTALL)
                    if json_block_match:
                        json_to_parse = json_block_match.group(1).strip()
                        parsed_data["metadata_json"] = json.loads(json_to_parse)
                    else:
                        # 如果没有代码块,直接尝试解析整个内容
                        parsed_data["metadata_json"] = json.loads(metadata_str)
                except json.JSONDecodeError as e:
                    print(f"[Parser] METADATA块JSON解析失败: {e}. METADATA将被忽略.")
                    # 失败了也没关系,其他部分不受影响
                    parsed_data["metadata_json"] = {"error": f"JSON parse failed: {e}"}


            speech_match = re.search(r'\[\[\[SPEECH\]\]\](.*?)\[\[\[/SPEECH\]\]\]', raw_response, re.DOTALL)
            if speech_match:
                parsed_data["speech_content"] = speech_match.group(1).strip()
            
            # 如果没有SPEECH块,但有其他内容,将整个原始响应作为兜底
            if parsed_data["speech_content"] is None:
                parsed_data["speech_content"] = raw_response
                
            return parsed_data

        # --- Step 3: Fallback to legacy JSON parsing (for Director, Summary, etc.) ---
        try:
            json_block_match = re.search(r'```json\n(.*?)\n```', raw_response, re.DOTALL)
            json_to_parse = json_block_match.group(1).strip() if json_block_match else raw_response
            full_json = json.loads(json_to_parse)
            
            # 只有当 JSON 包含特定的系统键时,才认为它是 legacy_json
            # 否则它可能只是用户消息里的一个普通代码块
            is_system_json = isinstance(full_json, dict) and any(k in full_json for k in ["output", "scene_analysis", "directorial_notes"])
            
            if not is_system_json:
                raise ValueError("Not a system protocol JSON")

            parsed_data["parsing_method"] = "legacy_json"
            parsed_data["cognition_content"] = json.dumps(full_json.get("cognition", {}), indent=2, ensure_ascii=False)
            
            output_block = full_json.get("output", {})
            parsed_data["speech_content"] = output_block.get("public_speech", "")
            
            metadata_from_json = output_block.copy()
            metadata_from_json.pop("public_speech", None)
            if "scene_analysis" in full_json: metadata_from_json["scene_analysis"] = full_json["scene_analysis"]
            if "directorial_notes" in full_json: metadata_from_json["directorial_notes"] = full_json["directorial_notes"]
            
            parsed_data["metadata_json"] = metadata_from_json
            return parsed_data
            
        except (json.JSONDecodeError, ValueError, AttributeError):
            # --- Step 4: If all else fails, treat as plain text ---
            parsed_data["parsing_method"] = "plaintext_fallback"
            parsed_data["speech_content"] = raw_response
            return parsed_data
        
        
    def handle_inject_context_from_manifest(self, data):
        """
        [Context Manifest 自动化]
        聚合内容并作为 Pinned Message 注入.
        """
        try:
            if not self.current_session or self.active_workspace != 'project':
                self.socketio.emit('notification', {'message': 'Injection only available in Project workspace.', 'isError': True})
                return

            # 1. 确定搜索范围
            session_file_abs = Path(self.session_manager._get_full_path(self.current_session_path)).resolve()
            sessions_root = Path(self.session_manager.sessions_dir).resolve()
            stop_at = sessions_root / 'projects'
            
            if not session_file_abs.is_relative_to(stop_at):
                for parent in session_file_abs.parents:
                    if (parent / '.ai_hub').exists():
                        stop_at = parent
                        break

            # 2. 寻找 Manifest
            from .utils.context_aggregator import find_manifest_upwards, aggregate_context_from_manifest
            manifest_path = find_manifest_upwards(session_file_abs.parent, stop_at)
            
            if not manifest_path:
                self.socketio.emit('system_error', {'message': 'No context.manifest found in path hierarchy.'})
                return

            # 3. 聚合内容
            aggregated_text, success_files, failed_files = aggregate_context_from_manifest(manifest_path)
            
            if not success_files and not failed_files:
                self.socketio.emit('system_error', {'message': 'Manifest is empty or unreadable.'})
                return

            # 4. 组装 UI 报告内容 (无表情符号,强化 Count)
            error_details = ""
            if failed_files:
                error_details = "\n\nFAILED FILES:\n" + "\n".join([f"- {f}" for f in failed_files])

            ui_report = (
                f"** Context Injected from Manifest **\n\n"
                f"SUCCESS: {len(success_files)} files\n\n"
                f"FAILED:  {len(failed_files)} files\n\n"
                f"SOURCE: {os.path.relpath(manifest_path, stop_at.parent)}\n\n"
                f"{error_details}\n\n"
                "Delete this message to clear context, don't repin or edit it."
            )

            # 5. 创建消息对象
            message_index_id = len(self.current_session['chat_history'])
            
            current_ts = datetime.now().astimezone().strftime('%H:%M')
            user_message_ui = {
                "role": "user", 
                "content": ui_report, 
                "sender_id": "system_conductor", 
                "index_id": message_index_id,
                "is_context_snapshot": True,
                "timestamp": current_ts
            }
            
            full_llm_content = f"<pinned_messages>[Context Manifest]:\n{aggregated_text}</pinned_messages>"
            llm_message = {
                "role": "user", 
                "name": "SystemConductor", 
                "content": full_llm_content, 
                "index_id": message_index_id,
                "timestamp": current_ts
            }

            # 6. 更新状态并发送
            self.current_session['chat_history'].append(user_message_ui)
            pinned_list = self.current_session['metadata'].setdefault('pinned_messages', [])
            pinned_list.append(llm_message)
            
            self.save_current_session()
            self.socketio.emit('new_message', user_message_ui)
            self.socketio.emit('message_state_updated', {'index_id': message_index_id, 'is_pinned': True})
            
            # 最后的 Toast 提醒
            self.socketio.emit('notification', {
                'message': f"Injected: {len(success_files)} | Failed: {len(failed_files)}",
                'isError': len(failed_files) > 0
            })

        except Exception as e:
            import traceback
            print(f"[Conductor] Injection Critical Error: {e}")
            traceback.print_exc()
            self.socketio.emit('system_error', {'message': f"Injection failed: {str(e)}"})
