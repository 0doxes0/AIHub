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
from .utils.context_prefix import build_context_prefix, parse_lod_from_content
from .utils.context_exporter import render_invoke_context_text

from .executors.stt_executor import STTExecutor
from .executors.tts_executor import TTSExecutor
from .session_manager import SessionManager

from pathlib import Path
import os
import sys
sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))

from .executors.llm_executor import LLMExecutor
from .utils.envelope_patterns import METADATA_BLOCK
from .response_processor import parse_envelope_response, extract_output_from_reasoning
from config import (
    LLM_MODELS,
    resolve_model_key,
    get_model_id_from_key,
    get_default_llm_profiles,
    resolve_llm_task_config,
)

from .utils.template_formatter import robust_format_prompt
from .memory_compressor import MemoryCompressor # memory task分为incremental和consolidate 其中前者直接等于在当前对话历史之后直接要求总结以触发当前模型的cache

from .tool_executor import execute_tool_calls
from .diff_engine import DiffEngine

# ── Non-yolo bash 安全分类 ──
# 保守策略：宁可多拦不可漏放。仅用于减少确认频率的 UX 优化，不是安全边界。
_BASH_SAFE_COMMANDS = frozenset({
    'ls', 'cat', 'head', 'tail', 'grep', 'find', 'wc', 'file', 'stat',
    'pwd', 'which', 'echo', 'env', 'date', 'uname', 'hostname', 'whoami',
    'df', 'du', 'tree', 'rg', 'type', 'less', 'more', 'sort', 'uniq',
    'cut', 'tr', 'diff', 'md5sum', 'sha256sum', 'basename', 'dirname',
    'realpath', 'readlink', 'test', 'true', 'false', 'printf',
})
# 无条件拦截的操作符（写操作、命令链接、子shell）
_BASH_UNSAFE_OPERATORS = ('>', '>>', '&&', ';', '`', '$(', '\n', '||', '&')
# 语义安全的重定向模式：不写文件，仅合并/丢弃 stderr
_SAFE_REDIRECT_PATTERNS = ('2>&1', '2>/dev/null')


def _strip_safe_redirects(command: str) -> str:
    """剥离已知安全的 stderr 重定向，使 > 检查不会误报。"""
    for pattern in _SAFE_REDIRECT_PATTERNS:
        command = command.replace(pattern, '')
    return command


def _is_single_command_safe(segment: str) -> bool:
    """判断单个命令（不含管道）是否安全。"""
    segment = segment.strip()
    if not segment:
        return True
    first_token = segment.split()[0]
    first_token = first_token.rsplit('/', 1)[-1].rsplit('\\', 1)[-1]
    if first_token == 'git':
        parts = segment.split()
        subcmd = parts[1] if len(parts) > 1 else ''
        return subcmd in ('status', 'log', 'diff', 'show', 'branch', 'tag', 'remote', 'rev-parse')
    return first_token in _BASH_SAFE_COMMANDS


def _is_bash_safe(command: str) -> bool:
    """判断 bash 命令是否为只读/安全。
    管道允许通过，但每个 segment 必须独立安全。
    写操作符（>、>>）、命令链接（&&、;、||）、子shell（`、$(）无条件拦截。
    2>&1 和 2>/dev/null 视为安全（不写文件）。
    """
    if not command or not command.strip():
        return True
    # 剥离语义安全的 stderr 重定向，避免 > 检查误报
    cleaned = _strip_safe_redirects(command)
    # 无条件拦截的操作符
    for op in _BASH_UNSAFE_OPERATORS:
        if op in cleaned:
            return False
    # 管道：分段检查，每段首 token 必须安全
    segments = cleaned.split('|')
    return all(_is_single_command_safe(seg) for seg in segments)


def _batch_has_unsafe_bash(tool_calls: list) -> bool:
    """检查 tool_calls 列表中是否含不安全的 bash 调用。"""
    for tc in tool_calls:
        if tc.get('tool') == 'bash':
            cmd = tc.get('args', {}).get('command', '')
            if not _is_bash_safe(cmd):
                return True
    return False
from .utils.tool_prompt import generate_tool_prompt
from .mcp_client import MCPManager

class Conductor:
    # 方法已迁移至 src/utils/template_formatter.py
    

    def __init__(self, socketio_instance=None, command_queue=None):
        # --- 第一阶段:基础属性和服务的初始化 ---
        self.socketio = socketio_instance
        self.command_queue = command_queue
        self.stop_event = threading.Event()
        
        self.rpc_server = zerorpc.Server(self)
        self.rpc_server.bind("tcp://127.0.0.1:4244")

        self.session_manager = SessionManager()
        self.diff_engine = DiffEngine(self.session_manager, self.socketio)
        
        # [关键修正] 将所有属性定义提前
        self.active_workspace = 'roleplay'
        self.default_agent_id = 'kokoro'
        self.current_session = None
        self.current_session_path = None
        self.current_session_agents = {}
        self.current_session_settings = {}
        
        self.auto_reply_enabled = False
        self.interaction_mode = 'dictation'
        self.tool_auto_recall = True
        # 瞬态控制标志：per-session 的"完成后暂停"。不持久化，重启后消失（正确行为）。
        # 存在 conductor 级别而非 session metadata 中，避免 session save/load 竞态和对象引用断裂。
        self.pause_after_completion_flags = {}  # {session_id: True}

        # 工具执行 greenlet 按 session_id 索引，供 kill_current_generation 直接 terminate
        self._tool_greenlets: dict[str, gevent.Greenlet] = {}

        # [关键修正] 先加载设置,再使用它们
        self.global_settings = {}
        self.load_global_settings()

        # MCP server 管理器：lazy-start，按需连接
        self.mcp_manager = MCPManager()
        self.mcp_manager.load_config(self.global_settings.get('mcp_servers', {}))

        self.global_model_override = self.global_settings.get('global_llm_override', {}).get('enabled', False)
        raw_model = self.global_settings.get('global_llm_override', {}).get('model', '')
        self.global_llm_model = resolve_model_key(raw_model) if raw_model else ''
        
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
        
        # 已迁移至 MemoryCompressor
        
        self.last_tts_status = {'state': 'IDLE', 'current_index': -1, 'total_sentences': 0}
        
        self.tts_task_queue = gevent_queue.Queue()
        self.tts_lock = Semaphore(1)
        self.current_tts_task = None

        # per-session 写锁：所有后台写路径（tool greenlet、memory_compressor、director）
        # 在 "resolve → 修改 → save" 全程持目标 session 的锁，防止 load-modify-save 交叠导致 lost update。
        # 主循环对 current_session 的用户操作不取锁（主循环是串行的）。
        self.session_locks = {}

        # per-session 在途任务引用计数（dialogue 任务 + 工具执行）。
        # 0↔1 跃迁时广播 session_activity_changed；force_sync_state 携带完整列表作为地面真相。
        # 前端据此渲染 per-session "运行中" 指示和 stop 按钮（stop 按钮只对当前 session 生效）。
        self.session_activity = {}

        # per-session chunk buffer：后台 session 的流式 chunk 累积于此，
        # 用户切回时通过 stream_catchup 事件一次性发送给前端。
        # key: session_id, value: {'content': str, 'reasoning': str, 'agent_id': str}
        self._chunk_buffers = {}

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

        # --- 实例化 MemoryCompressor ---
        self.memory_compressor = MemoryCompressor(
            session_manager=self.session_manager,
            socketio=self.socketio,
            task_queue=self.conductor_to_background_llm_queue,
            global_settings=self.global_settings,
            workspace=self.active_workspace
        )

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
        self.background_llm_executor = LLMExecutor(
            self.conductor_to_background_llm_queue, 
            self.background_llm_to_conductor_queue, 
            self.stop_event, 
            self.socketio
        )
        self.greenlets.append(spawn(self.background_llm_executor.run))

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

        # 5. 处理 Silero sensitivity 变更 -> 重启录音机子进程以应用新值
        if key == 'audio.silero_sensitivity' and self.stt_executor:
            self.stt_executor.restart_recorder()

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
            

    def _assemble_context(self, agent_package: dict, session: dict, workspace: str) -> tuple[list, str]:
        # settings 取自 session 自身：后台路径（为非当前 session 触发回复）时
        # self.current_session_settings 指向前台 session，不可用。
        session_settings = session.get('settings', {})
        llm_config = resolve_llm_task_config(self.global_settings, agent_package)
        model_key = llm_config['model_key']
        model_info = LLM_MODELS[model_key]
        model_specific_prompt = model_info.get("model_specific_prompt", "")

        # 信封格式开关：per-agent 设置，默认 True（兼容所有现有 agent）
        use_envelope = agent_package.get('envelope', True)

        # ── 1. 使用共用层组装前缀（system + summary + pinned）──
        final_api_context = build_context_prefix(
            self.session_manager, session, session_settings,
            self.global_settings, workspace,
            use_envelope=use_envelope
        )

        # ── 2. 注入 model_specific_prompt 到 system message（在 <Context> 之前，与原代码顺序一致）──
        if model_specific_prompt and final_api_context and final_api_context[0]['role'] == 'system':
            sys_content = final_api_context[0]['content']
            # 在 <Context> 标签之前插入 model_specific_prompt
            context_tag_pos = sys_content.find('<Context>')
            if context_tag_pos != -1:
                sys_content = (
                    sys_content[:context_tag_pos]
                    + f"{model_specific_prompt}\n\n"
                    + sys_content[context_tag_pos:]
                )
            else:
                sys_content += f"\n\n{model_specific_prompt}"
            final_api_context[0]['content'] = sys_content

        # ── 3. Agent 相关 Prompt ──
        persona_prompt_content = agent_package.get('persona_prompt_content', '')
        role_prompt_content = agent_package.get('role_prompt_content', '')
        schema_prompt_content = agent_package.get('schema_prompt_content', '')

        # ── 4. 私有模式的 summary（public 模式已在共用层处理）──
        agent_id = agent_package['agent_id']
        agent_data_map = session['metadata']['agent_data']
        memory_settings = session_settings.get('memory', {})
        memory_mode = memory_settings.get('mode', 'private_per_agent')

        if memory_mode != 'public_shared':
            if agent_id not in agent_data_map:
                agent_data_map[agent_id] = {"private_state": agent_package.get("initial_private_state", ""), "session_summary": ""}
            session_summary_str = agent_data_map[agent_id].get('session_summary', '')
            if session_summary_str:
                final_api_context.append({
                    "role": "user",
                    "name": "SystemConductor",
                    "content": f"<会话总结>\n{session_summary_str}\n</会话总结>"
                })

        # ── 5. 获取当前活跃角色数量 ──
        active_agent_ids = session['metadata'].get('active_agent_ids', [])
        is_single_agent = len(active_agent_ids) <= 1

        # ── 6. 预准备角色指令块 ──
        agent_model_prompts = agent_package.get('model_specific_prompt')
        agent_model_extra = ""
        if isinstance(agent_model_prompts, dict) and model_key in agent_model_prompts:
            agent_model_extra = agent_model_prompts[model_key]
        
        # ── 6b/6c. 工具 prompt（内置 + MCP）──
        # max_tool_rounds=0 时工具完全禁用：不注入任何工具教学，仅告知无可用工具
        agent_tools = agent_package.get('tools', [])
        agent_mcp_servers = agent_package.get('mcp_servers', [])
        max_tool_rounds = int(session_settings.get('max_tool_rounds', 10))
        has_any_tools = bool(agent_tools) or bool(agent_mcp_servers)

        if max_tool_rounds == 0 and has_any_tools:
            tool_prompt = "你当前没有可用工具，不要尝试调用任何工具，直接回复。"
        elif max_tool_rounds > 0:
            tool_prompt = generate_tool_prompt(agent_tools, use_envelope=use_envelope) if agent_tools else ""
            # MCP 工具 prompt（per-agent mcp_servers 配置）
            if agent_mcp_servers and self.mcp_manager:
                mcp_prompt_parts = []
                for server_cfg in agent_mcp_servers:
                    # 支持两种格式: "server_name" 或 {"name": "server_name", "categories": [...]}
                    if isinstance(server_cfg, str):
                        server_name, categories = server_cfg, None
                    else:
                        server_name = server_cfg.get('name', '')
                        categories = server_cfg.get('categories')
                    if server_name:
                        mcp_text = self.mcp_manager.format_tools_as_prompt(server_name, categories)
                        if mcp_text:
                            mcp_prompt_parts.append(mcp_text)
                if mcp_prompt_parts:
                    tool_prompt = (tool_prompt + "\n\n" + "\n\n".join(mcp_prompt_parts)) if tool_prompt else "\n\n".join(mcp_prompt_parts)
        else:
            tool_prompt = ""

        agent_instruction = (
            f"*** 你的角色设定 ***\n 注意下面不是目前对话历史的一部分而是系统自动注入的\n 最后一个时间戳消息才是对话历史, 你永远只应该回应最后一个消息 \n"
            f"你现在的身份是: {agent_package['display_name']}\n"
            f"<你的角色设定>:\n{persona_prompt_content}\n</你的角色设定>\n"
            f"<你的任务>:\n{role_prompt_content}\n</你的任务>\n"
            f"<你的回应格式要求>:\n{schema_prompt_content}\n</你的回应格式要求>\n"
            + (f"<你的可用工具>:\n{tool_prompt}\n</你的可用工具>\n" if tool_prompt else "")
            + (f"{agent_model_extra}\n" if agent_model_extra else "")
            + f"*** 你的角色设定结束 ***"
        )

        # ── 7. 根据 session setting 决定角色设定位置 ──
        # 缓存一致性关键：agent_instruction 可置顶（拼入 system message）或置底（独立 user message）。
        # MemoryCompressor 的总结任务复用此前缀时，必须使用相同的放置策略，否则缓存命中失败。
        # 修改此逻辑时，务必同步更新 memory_compressor.py 中 _create_private_tasks / _create_public_task。
        prompt_position = session_settings.get('agent_prompt_position', 'auto')
        place_in_system = (
            prompt_position == 'top' or 
            (prompt_position == 'auto' and is_single_agent)
        )
        if place_in_system:
            final_api_context[0]['content'] += f"{agent_instruction}\n\n"

        # ── 8. 历史记录层 (动态注入 ID 和可选时间戳) ──
        # 注：Context Manifest Metadata 已由 build_context_prefix 共用层处理
        inject_ts = session_settings.get('inject_timestamp', False)
        # 双轨制：reasoning 回传 LLM 由 show_native_reasoning 门控
        inject_reasoning = session_settings.get('show_native_reasoning', False)
        for msg in session['llm_context']:
            processed_msg = msg.copy()
            if not inject_reasoning:
                processed_msg.pop('reasoning', None)
            content = msg.get('content', '')
            idx = msg.get('index_id', '?')
            
            ts_suffix = f"({msg['timestamp']})" if inject_ts and 'timestamp' in msg else ""
            meta_suffix = f"(ID: {idx}){ts_suffix}"

            if content.startswith('['):
                bracket_end = content.find(']: ')
                if bracket_end != -1:
                    name_part = content[:bracket_end+1]
                    body_part = content[bracket_end+1:]
                    processed_msg['content'] = f"{name_part}{meta_suffix}{body_part}"
                else:
                    processed_msg['content'] = f"{meta_suffix} {content}"
            else:
                processed_msg['content'] = f"{meta_suffix} {content}"
            
            final_api_context.append(processed_msg)

        # ── 10. 动态指令层 ──
        local_now = datetime.now().astimezone()
        time_str = local_now.strftime("%Y-%m-%d %H:%M:%S %Z (UTC%z)")
        time_injection = f"Local time: {time_str}"

        private_state = agent_data_map[agent_id].get('private_state', '')
        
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

        # locate_info：多人模式始终注入定位+身份提醒，不依赖 place_in_system
        if not is_single_agent:
            locate_info = self._generate_locate_info(agent_id, session, workspace=workspace, display_name=agent_package.get('display_name', agent_id))
        else:
            locate_info = ""

        notes_injection = ""
        current_turn_count = session['metadata'].get('turn_count', 0)
        notes_for_agent = self._get_notes_for_agent(agent_id, current_turn_count, session)
        expiring_notes = []
        if notes_for_agent:
            notes_str_list = []
            for note in notes_for_agent:
                sender = note.get('from', 'unknown')
                note_id = note.get('id', '')
                note_title = note.get('title', '')
                turns_ago = note.get('turns_ago', 0)
                remaining = note.get('duration', 0)
                instruction = note.get('instruction', '')
                notes_str_list.append(
                    f"- [来自: {sender}] (id: {note_id}, title: {note_title}) ({turns_ago} turns ago, 剩余 {remaining} 回合) {instruction}"
                )
                # 收集这回合到期的note（duration为1表示只剩这回合）
                if remaining <= 1 and sender != 'System':
                    expiring_notes.append((note_id, note_title))
            notes_injection = f"*** 笔记:\n" + "\n".join(notes_str_list) + "\n***\n\n"
        
        # 如果有这回合到期的note，添加提醒
        expiring_reminder = ""
        if expiring_notes:
            expire_list = "\n".join([f"  - id: {nid}, title: {ntitle}" for nid, ntitle in expiring_notes])
            expiring_reminder = f"*** 注意：以下note将在本回合结束后过期并丢失：\n{expire_list}\n如果你仍需记住它们，请在本回合重新发送（设定新的duration），否则它们将永久丢失。***"
        
        naming_instruction = ""
        if session['title'] == 'New Chat' and session['metadata'].get('turn_count', 0) > 6:
            naming_instruction = "\n\n*** PRIVATE TASK: Suggest a concise title (max 5 words) for this session. Put it in the 'suggested_session_title' field within the json in the METADATA envelope. ***"

        dynamic_blocks = []
        inject_sys_time = self.global_settings.get('inject_system_time', True)
        if inject_sys_time:
            dynamic_blocks.append(time_injection)
        if notes_injection.strip(): dynamic_blocks.append(notes_injection.strip())
        if expiring_reminder.strip(): dynamic_blocks.append(expiring_reminder.strip())
        if private_state_block.strip(): dynamic_blocks.append(private_state_block.strip())
        if locate_info: dynamic_blocks.append(locate_info)
        if naming_instruction.strip(): dynamic_blocks.append(naming_instruction.strip())

        # Autonomy level 注入：仅在工具可用时注入（max_tool_rounds > 0）
        max_tool_rounds = int(session_settings.get('max_tool_rounds', 10))
        if max_tool_rounds > 0:
            autonomy_level = int(session_settings.get('autonomy_level', 50))
            autonomy_prompt = self._get_autonomy_prompt(autonomy_level)
            if autonomy_prompt:
                dynamic_blocks.append(autonomy_prompt)

        # 底部 reminder：信封 agent 置顶时注入格式提醒，非信封 agent 始终注入 plain 提醒
        try:
            if use_envelope and place_in_system:
                with open('prompts/buttom_reminder/envelop_buttom_reminder.txt', 'r', encoding='utf-8') as f:
                    dynamic_blocks.append(f.read().strip())
            elif not use_envelope:
                with open('prompts/buttom_reminder/plain_buttom_reminder.txt', 'r', encoding='utf-8') as f:
                    dynamic_blocks.append(f.read().strip())
        except FileNotFoundError:
            pass

        if not place_in_system:
            dynamic_blocks.insert(0, agent_instruction)

        dynamic_content_str = "\n\n".join(dynamic_blocks)
        final_user_content = (
            f"{dynamic_content_str}\n\n" if dynamic_content_str else ""
        ) + "请基于对话记录和对你的角色指示,生成回应"
        
        final_api_context.append({
            "role": "user",
            "name": "SystemConductor",
            "content": final_user_content
        })

        return final_api_context, llm_config

    # ── Autonomy Level 注册表（进程生命周期缓存）──
    _autonomy_registry = None
    _autonomy_prompts = {}  # tier -> prompt text

    @classmethod
    def _load_autonomy_registry(cls) -> list:
        """加载 autonomy 注册表并缓存。返回 levels 列表。"""
        if cls._autonomy_registry is None:
            import json as _json
            registry_path = os.path.join('blueprints', 'autonomy', 'registry.json')
            try:
                with open(registry_path, 'r', encoding='utf-8') as f:
                    data = _json.load(f)
                cls._autonomy_registry = data.get('levels', [])
            except (FileNotFoundError, _json.JSONDecodeError) as e:
                print(f"[Conductor] WARNING: Failed to load autonomy registry: {e}")
                cls._autonomy_registry = []
            # 预加载所有 prompt 文件
            prompts_dir = os.path.join('prompts', 'autonomy')
            for entry in cls._autonomy_registry:
                prompt_file = entry.get('prompt_file', '')
                filepath = os.path.join(prompts_dir, prompt_file)
                try:
                    with open(filepath, 'r', encoding='utf-8') as f:
                        cls._autonomy_prompts[entry['tier']] = f.read().strip()
                except FileNotFoundError:
                    print(f"[Conductor] WARNING: Missing autonomy prompt file: {filepath}")
                    cls._autonomy_prompts[entry['tier']] = ""
        return cls._autonomy_registry

    @classmethod
    def get_autonomy_levels_for_api(cls) -> list:
        """返回完整的 autonomy levels 数据（含 prompt 文本），供 API 端点使用。"""
        levels = cls._load_autonomy_registry()
        result = []
        for entry in levels:
            result.append({
                'tier': entry['tier'],
                'label': entry['label'],
                'range': entry['range'],
                'prompt': cls._autonomy_prompts.get(entry['tier'], '')
            })
        return result

    def _get_autonomy_prompt(self, level: int) -> str:
        """根据 autonomy_level (0-100) 从注册表查找对应档位并返回注入文本。"""
        levels = self._load_autonomy_registry()
        for entry in levels:
            lo, hi = entry['range']
            if lo <= level <= hi:
                prompt_text = self._autonomy_prompts.get(entry['tier'], '')
                if prompt_text:
                    return f"[Autonomy: {level}]\n{prompt_text}"
                return ""
        # fallback: 超出所有 range（不应发生）
        return f"[Autonomy: {level}]"

    def _get_session_lock(self, session_id: str):
        """获取/创建指定 session 的写锁（Semaphore(1)）。
        greenlet 间 dict 操作在无 yield 点时是原子的，懒创建无需额外保护。
        """
        if session_id not in self.session_locks:
            self.session_locks[session_id] = Semaphore(1)
        return self.session_locks[session_id]

    def _bump_session_activity(self, session_id: str, delta: int):
        """调整 session 的在途任务引用计数，在 active↔inactive 跃迁时广播。
        引用计数（而非布尔）覆盖 auto-reply 链、用户在途再触发等叠加情形。
        """
        if not session_id:
            return
        was_active = self.session_activity.get(session_id, 0) > 0
        count = max(0, self.session_activity.get(session_id, 0) + delta)
        if count > 0:
            self.session_activity[session_id] = count
        else:
            self.session_activity.pop(session_id, None)
        is_active = count > 0
        if is_active != was_active:
            self.socketio.emit('session_activity_changed', {
                'session_id': session_id,
                'is_active': is_active
            })

    def _save_session_target(self, session: dict, workspace: str):
        """统一保存入口。
        目标是当前 session 时走 save_current_session（含 project 模式的 path 同步）；
        否则按目标 workspace 直接保存（session['path'] 在历次保存时已被写回，始终有效）。
        """
        if self.current_session is not None and session is self.current_session:
            self.save_current_session()
        else:
            self.session_manager.save_session(session, workspace=workspace)

    def _resolve_target_session(self, result: dict) -> tuple[dict, str]:
        """后台任务结果回来时，解析它应该写入的 session 及保存用的 workspace。
        返回 (session, workspace)。保证返回有效 session，否则抛出 ValueError。
        所有后台 worker（memory_compressor、director、tool_executor）
        的结果都必须经过此方法，不得直接使用 self.current_session。
        任务应携带 'workspace' 字段；缺失时退回当前 workspace（向后兼容，不应再出现）。
        """
        task_session_id = result.get('session_id')
        task_workspace = result.get('workspace', self.active_workspace)
        # 没有 session_id 的任务（向后兼容，不应再出现）
        if not task_session_id:
            return self.current_session, self.active_workspace
        # 就是当前 session，快路径
        if self.current_session and self.current_session['session_id'] == task_session_id:
            return self.current_session, self.active_workspace
        # 用户已切走，从磁盘加载目标 session。
        # 必须优先用任务携带的 path：project session 的文件在任意目录深度，
        # 仅凭 session_id+workspace 只会拼出 sessions/{workspace}/{id}.json（roleplay 布局），
        # 对 project session 永远找不到。
        target = self.session_manager.load_session(
            session_id=task_session_id,
            workspace=task_workspace,
            path=result.get('path')
        )
        if target:
            print(f"[Conductor] Session switched during background task. "
                  f"Resolved target session '{task_session_id}' from disk (workspace={task_workspace}).")
            return target, task_workspace
        # 磁盘上也找不到——严重错误，不允许静默丢弃
        raise ValueError(
            f"Background task result targets session '{task_session_id}' "
            f"but it cannot be found in memory or on disk. "
            f"Task type: {result.get('type')}, agent: {result.get('agent_id')}"
        )

    def run(self):
        """Conductor的主循环,负责协调"""
        while not self.stop_event.is_set():
            try:
                # 优先处理LLM的返回
                try:
                    llm_output = self.llm_to_conductor_queue.get(block=False)
                    output_type = llm_output.get('type')
                    if output_type in ['chunk', 'reasoning_chunk', 'full_response', 'error']:
                        self.handle_llm_output(llm_output)
                    elif output_type == 'summary_result':
                        try:
                            target_session, target_workspace = self._resolve_target_session(llm_output)
                            with self._get_session_lock(target_session['session_id']):
                                self.memory_compressor.handle_result(llm_output, target_session, target_workspace)
                        except ValueError as e:
                            print(f"[Conductor] FATAL: {e}")
                            self.socketio.emit('system_error', {'message': str(e), 'sound': 'error'})
                            self.memory_compressor.reset_state(reason=str(e))
                except gevent_queue.Empty:
                    pass
                
                # 处理后台LLM的返回
                try:
                    background_llm_output = self.background_llm_to_conductor_queue.get(block=False)
                    output_type = background_llm_output.get('type')
                    if output_type == 'summary_result':
                        try:
                            target_session, target_workspace = self._resolve_target_session(background_llm_output)
                            with self._get_session_lock(target_session['session_id']):
                                self.memory_compressor.handle_result(background_llm_output, target_session, target_workspace)
                        except ValueError as e:
                            print(f"[Conductor] FATAL: {e}")
                            self.socketio.emit('system_error', {'message': str(e), 'sound': 'error'})
                            self.memory_compressor.reset_state(reason=str(e))
                    elif output_type == 'director_result':
                        try:
                            target_session, target_workspace = self._resolve_target_session(background_llm_output)
                            with self._get_session_lock(target_session['session_id']):
                                self.handle_director_result(background_llm_output, target_session, target_workspace)
                        except ValueError as e:
                            print(f"[Conductor] FATAL: {e}")
                            self.socketio.emit('system_error', {'message': str(e), 'sound': 'error'})
                    elif output_type == 'advice_result':
                        if background_llm_output.get('inspiration_id'):
                            self.handle_inpiration_result(background_llm_output)
                        else:
                            self.handle_advice_result(background_llm_output)
                    elif output_type == 'error':
                        error_content = background_llm_output.get('content', '未知错误')
                        print(f"[Conductor-Background] 后台任务执行出错: {error_content}")
                        self.memory_compressor.reset_state(reason=error_content)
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
            role = data.get('role')  # 获取前端当前选中的角色
            impersonating_agent_id = data.get('impersonating_agent_id')  # [Impersonation] Agent 代发言
            if text_to_send and text_to_send.strip():
                # 复用已有的 handle_user_input 逻辑
                self.handle_user_input(text_to_send, sender_name=role, impersonating_agent_id=impersonating_agent_id)
                # handle_user_input 不会清空输入框,所以我们在这里命令清空
                self.socketio.emit('clear_input_box')
        self.socketio.emit('request_input_box_text', callback=on_response)

    def kill_current_generation(self, session_id: str):
        """由 main.py 调用,下达物理中断指令.
        直接 kill 对应 session 的任务 greenlet,不再依赖流式循环轮询标记.
        覆盖前台和后台两个 executor."""
        # 幂等: 重复 Stop 不再打印日志
        already_killed = False
        if hasattr(self, 'llm_executor_instance'):
            active = self.llm_executor_instance.active_greenlets.get(session_id)
            if active is not None and not active.dead:
                print(f"[Conductor] 正在下达中断指令给执行器.Session: {session_id}")
                self.llm_executor_instance.kill_session(session_id)
                already_killed = True
        if hasattr(self, 'background_llm_executor'):
            bg_active = self.background_llm_executor.active_greenlets.get(session_id)
            if bg_active is not None and not bg_active.dead:
                if not already_killed:
                    print(f"[Conductor] 正在下达中断指令给后台执行器.Session: {session_id}")
                self.background_llm_executor.kill_session(session_id)

        # 杀死正在执行工具调用的 greenlet（如果有）
        if hasattr(self, '_tool_greenlets'):
            tool_gl = self._tool_greenlets.get(session_id)
            if tool_gl is not None and not tool_gl.dead:
                print(f"[Conductor] 正在下达中断指令给工具执行器.Session: {session_id}")
                tool_gl.kill()
                self._tool_greenlets.pop(session_id, None)

        # 广播给前端,立刻停止转圈
        self.socketio.emit('agent_thinking_state_changed', {
            'agent_id': 'ALL',
            'is_thinking': False
        })

    def toggle_pause_after_completion(self, session_id: str):
        """切换"完成后暂停"标志。当标志为 True 时，agent loop 在当前轮次结束后不再 auto-recall。
        标志存在 conductor 级别 dict 中，所有 greenlet 立即可见，不受 session save/load 影响。
        """
        current = self.pause_after_completion_flags.get(session_id, False)
        new_state = not current
        if new_state:
            self.pause_after_completion_flags[session_id] = True
        else:
            self.pause_after_completion_flags.pop(session_id, None)
        print(f"[Conductor] Pause-after-completion for session '{session_id}': {new_state}")
        self.socketio.emit('pause_after_completion_state', {
            'armed': new_state,
            'session_id': session_id
        })

    def _is_session_busy(self, session_id: str) -> bool:
        """判断指定 session 是否有在途任务（LLM 调用或工具执行）。
        为后续"用户消息排队"功能提供基础设施。
        """
        return self.session_activity.get(session_id, 0) > 0

    def trigger_reply(self, agent_id: str):
        """前台入口：为当前 session 触发回复。"""
        self._dispatch_dialogue_task(
            agent_id,
            self.current_session,
            self.current_session_agents,
            self.active_workspace
        )

    def _dispatch_dialogue_task(self, agent_id: str, session: dict, agents_map: dict, workspace: str):
        """为指定 session 组装并派发对话任务。
        所有 session 相关输入来自参数而非 self.current_session*，
        因此后台路径可以安全地为非当前 session 调用。
        agents_map 是目标 session 的 agent 缓存（前台传 current_session_agents，
        后台传即时构建的 map）；_assemble_agent_package 的查找与写回都在其中进行。
        """
        print(f"[Conductor] 触发 agent {agent_id} 进行回复 (session={session.get('session_id')})")
        
        self._update_mru_list(agent_id)

        agent_package = self._assemble_agent_package(agent_id, agents_cache=agents_map)
        if not agent_package:
            print(f"[Conductor] 错误:无法组装 agent_id {agent_id} 的包.")
            return

        final_context, llm_config = self._assemble_context(agent_package, session, workspace)

        self._consume_note_duration(agent_id, session, workspace)

        model_key = llm_config['model_key']
        model_id = llm_config['model']
        temperature_to_use = llm_config['temperature']
        max_tokens_to_use = llm_config['max_tokens']
        reasoning_params = llm_config['reasoning_params']

        # 构造任务
        task = {
            'task_type': 'dialogue',
            'context': final_context,
            'model_key': model_key,
            'model': model_id,
            'agent_id': agent_id,
            'session_id': session['session_id'],
            'workspace': workspace,
            'path': session.get('path'),
            'temperature': temperature_to_use,
            'max_tokens': max_tokens_to_use,
            'reasoning_params': reasoning_params
        }

        print(f"[Conductor-Decision] Dispatching dialogue task for Agent '{agent_id}' | Key: {model_key} | API Model: {model_id} | Temperature: {temperature_to_use} | MaxTokens: {max_tokens_to_use}", flush=True)
        self.conductor_to_llm_queue.put(task)

        # 任务发出后,立即通知前端该Agent进入"思考中"状态.
        # 携带 session_id,前端只渲染当前显示 session 的指示器.
        self.socketio.emit('agent_thinking_state_changed', {
            'agent_id': agent_id,
            'is_thinking': True,
            'session_id': session['session_id']
        })
        self._bump_session_activity(session['session_id'], +1)

    def handle_user_input(self, user_text: str, images: list = None, sender_name: str = None, impersonating_agent_id: str = None):
        """
        处理用户输入。
        
        [Impersonation] 当 impersonating_agent_id 非空时，代表用户在代替该 Agent 发言。
        此时消息被写入 chat_history 和 llm_context 的 role 均为 "assistant"，
        在前端显示为该 Agent 的消息，在 LLM 上下文中也被视为该 Agent 的发言。
        """
        print(f"[Conductor] 处理用户输入: {user_text}, 附件数: {len(images) if images else 0}, "
              f"impersonating: {impersonating_agent_id or 'None'}")
        
        session_id = self.current_session['session_id']
        attachments = []
        if images:
            attachments = self.session_manager.save_media(session_id, images)

        message_index_id = len(self.current_session['chat_history'])
        # 获取当前时间戳
        current_ts = datetime.now().astimezone().strftime('%H:%M')

        # --- [Impersonation] 代替 AI 发言的分支 ---
        if impersonating_agent_id and impersonating_agent_id in self.current_session_agents:
            agent_info = self.current_session_agents[impersonating_agent_id]
            agent_display_name = agent_info.get('name', impersonating_agent_id)

            print(f"[Conductor-Impersonate] User is speaking as agent '{agent_display_name}' ({impersonating_agent_id})")

            # chat_history: role=assistant, 带 agent_id 供前端渲染头像和名称
            ai_message_ui = {
                "role": "assistant",
                "content": user_text,
                "agent_id": impersonating_agent_id,
                "index_id": message_index_id,
                "attachments": attachments,
                "timestamp": current_ts
            }
            self.current_session['chat_history'].append(ai_message_ui)

            # llm_context: role=assistant, name=agent_id, content 带 [AgentName] 前缀
            ai_message_llm = {
                "role": "assistant",
                "name": impersonating_agent_id,
                "content": f"[{agent_display_name}]: {user_text}",
                "index_id": message_index_id,
                "attachments": attachments,
                "timestamp": current_ts
            }
            self.current_session['llm_context'].append(ai_message_llm)

            if self.socketio:
                self.socketio.emit('new_message', ai_message_ui)

        else:
            # --- 普通用户发言（原逻辑） ---
            # 确定用户角色名：如果未提供则使用默认角色
            if not sender_name:
                user_roles = self.current_session_settings.get('user_roles', ['User'])
                sender_name = user_roles[0] if user_roles else 'User'

            user_message_ui = {
                "role": "user",
                "content": user_text,
                "sender_id": sender_name,
                "index_id": message_index_id,
                "attachments": attachments,
                "timestamp": current_ts
            }
            self.current_session['chat_history'].append(user_message_ui)

            user_message_llm = {
                "role": "user",
                "name": sender_name,
                "content": f"[{sender_name}]: {user_text}",
                "index_id": message_index_id,
                "attachments": attachments,
                "timestamp": current_ts
            }
            self.current_session['llm_context'].append(user_message_llm)

            if self.socketio:
                self.socketio.emit('new_message', user_message_ui)
        
        self.current_session['metadata']['turn_count'] = self.current_session['metadata'].get('turn_count', 0) + 1
        
        self.save_current_session()

        # ── User-initiated tool execution ──
        # 用户消息中若含 METADATA 信封且携带 tool_calls，直接执行。
        # 用户自己写的命令不需要安全确认——显式输入即确认。
        # 结果以 tool 消息 append 到 chat_history（前端渲染为工具卡片），
        # 以 user/System 消息 append 到 llm_context（agent 下轮可见）。
        user_parsed = parse_envelope_response(user_text)
        user_metadata = user_parsed.get("metadata_json")
        user_tool_calls = user_metadata.get("tool_calls") if isinstance(user_metadata, dict) else None

        if user_tool_calls and isinstance(user_tool_calls, list) and len(user_tool_calls) > 0:
            # 通知前端工具开始执行（与 AI 发起的 tool_call_started 格式一致）
            user_call_id = str(uuid.uuid4())[:8]
            if self.socketio:
                for call in user_tool_calls:
                    self.socketio.emit('tool_call_started', {
                        'agent_id': sender_name or 'User',
                        'call_id': user_call_id,
                        'tool': call.get('tool', 'unknown'),
                        'args': call.get('args', {}),
                        'session_id': session_id,
                    })
            working_dir = self._resolve_working_dir(self.current_session, self.active_workspace)
            user_tool_result = execute_tool_calls(user_tool_calls, working_dir)
            user_tool_ts = datetime.now().astimezone().strftime('%H:%M')
            user_tool_index = len(self.current_session['chat_history'])

            # llm_context: agent 下轮调用时看到执行结果
            self.current_session['llm_context'].append({
                "role": "user",
                "name": "System",
                "content": f"[Tool Result — User Initiated]\n{user_tool_result}",
                "index_id": user_tool_index,
                "timestamp": user_tool_ts
            })

            # chat_history: 前端渲染为工具卡片（与 AI 发起的格式一致）
            user_tool_ui = {
                "role": "tool",
                "content": user_tool_result,
                "tool_info": {
                    "call_id": f"user_{user_tool_index}",
                    "tools": [c.get('tool', 'unknown') for c in user_tool_calls],
                    "args": [c.get('args', {}) for c in user_tool_calls],
                    "status": "done",
                    "char_count": len(user_tool_result),
                    "token_estimate": "",
                },
                "index_id": user_tool_index,
                "timestamp": user_tool_ts,
                "session_id": session_id
            }
            self.current_session['chat_history'].append(user_tool_ui)

            if self.socketio:
                self.socketio.emit('new_message', user_tool_ui)

            self.save_current_session()
            # 通知前端工具执行完毕，移除运行指示器
            if self.socketio:
                self.socketio.emit('tool_call_finished', {
                    'call_id': user_call_id, 'status': 'done',
                    'output': '', 'truncated': False, 'session_id': session_id
                })
            print(f"[Conductor] User-initiated tool execution done. {len(user_tool_calls)} call(s), result: {len(user_tool_result)} chars.")

        # 检查是否需要自动回复
        # Impersonation 不触发：用户代替 agent 发言时不应引发其他 agent 接话
        if self.auto_reply_enabled and not impersonating_agent_id:
            res = self._get_next_random_speaker_id()
            if res:
                selected_id, debug_weights = res
                print(f"[Random Logistics] Auto-Reply Roll: {selected_id} | Weights: {debug_weights}")
                self.trigger_reply(selected_id)
        
        # 导演循环
        director_settings = self.current_session_settings.get('director', {})
        invocation_interval = director_settings.get('invocation_interval', 0)
        turn_count = self.current_session['metadata']['turn_count']

        if invocation_interval > 0 and turn_count % invocation_interval == 0:
            self._invoke_director()
        
        # agents_map 传浅拷贝快照：中央缓存会被 load_session clear+refill，
        # greenlet 延迟执行时引用会看到错误 session 的 agents
        spawn(self.memory_compressor.check_and_trigger, self.current_session, self.current_session_settings,
              dict(self.current_session_agents), self.active_workspace)
        
    def handle_log_inpiration(self, prompt: str, context_messages: list = None):
        """
        处理 Log Inspiration 请求。
        不污染 chat_history/llm_context。
        1. 扫描 llm_context 找最近发言的 agent (sensible_servant > kokoro > 最后发言的)
        2. 构造上下文，派发 advice_analysis 任务到后台 LLM
        3. 等待结果，解析 JSON，打包成 inspiration pack 返回前端
        """
        if not self.current_session:
            print("[LogInspiration] No active session, aborting.")
            return

        session_id = self.current_session['session_id']

        # --- Step 1: 查找目标 agent ---
        # 扫描 llm_context，找最后一个发言的 agent，以及是否有优先级 agent
        target_agent_id = None
        last_speaking_agent_id = None
        sensible_servant_spoken = False
        kokoro_spoken = False
        llm_context = self.current_session.get('llm_context', [])

        for msg in llm_context:
            if msg.get('role') == 'assistant':
                aid = msg.get('name')
                if aid:
                    last_speaking_agent_id = aid
                    if aid == 'sensible_servant':
                        sensible_servant_spoken = True
                    elif aid == 'kokoro':
                        kokoro_spoken = True

        # 优先级: sensible_servant > kokoro > 最后发言的
        if sensible_servant_spoken:
            target_agent_id = 'sensible_servant'
        elif kokoro_spoken:
            target_agent_id = 'kokoro'
        elif last_speaking_agent_id:
            target_agent_id = last_speaking_agent_id

        # Fallback: 用最后一个发言的 agent（只用最近说过话的，避免浪费 context cache）
        if not target_agent_id and last_speaking_agent_id:
            target_agent_id = last_speaking_agent_id

        if not target_agent_id:
            print("[LogInspiration] No agent found, aborting.")
            self.socketio.emit('inspiration_result', {
                'success': False,
                'error': 'No agent found in this session.'
            })
            return

        agent_data = self.current_session_agents.get(target_agent_id, {})
        agent_display_name = agent_data.get('name', target_agent_id)
        print(f"[LogInspiration] Target agent: {agent_display_name} ({target_agent_id})")

        # --- Step 2: 构造 context ---
        # 附带上下文给 agent 参考
        message_content = prompt
        if context_messages:
            context_block = "\n\n".join(context_messages)
            message_content = f"[上下文]\n{context_block}\n\n---\n\n{prompt}"

        task_context = [{"role": "user", "content": message_content}]

        # --- Step 3: 确定完整调用配置 ---
        llm_config = resolve_llm_task_config(
            self.global_settings,
            agent_data.get('config', {}),
        )
        model_key = llm_config['model_key']
        model_id = llm_config['model']

        # --- Step 4: 派发后台任务 ---
        inspiration_id = f"{int(datetime.now().timestamp() * 1000)}_{target_agent_id}"

        # 存储 pending 数据，等结果回来时合并
        if not hasattr(self, '_pending_inspirations'):
            self._pending_inspirations = {}
        self._pending_inspirations[inspiration_id] = {
            'selected_text': prompt.split('用户选中的文字: ')[1].split('\n\n用户comment:')[0] if '用户选中的文字:' in prompt else '',
            'user_comment': prompt.split('用户comment: ')[1].split('\n\n输出格式')[0] if '用户comment:' in prompt else '',
            'context_messages': context_messages or [],
            'agent_name': agent_display_name,
            'agent_id': target_agent_id,
            'timestamp': datetime.now().isoformat()
        }

        advice_task = {
            'task_type': 'advice_analysis',
            'context': task_context,
            'model_key': model_key,
            'model': model_id,
            'agent_id': target_agent_id,
            'session_id': session_id,
            'inspiration_id': inspiration_id,
            'temperature': llm_config['temperature'],
            'max_tokens': llm_config['max_tokens'],
            'reasoning_params': llm_config['reasoning_params'],
        }

        self.conductor_to_background_llm_queue.put(advice_task)
        print(f"[LogInspiration] Dispatched background task (id: {inspiration_id}, key: {model_key}, model: {model_id})")
        
    def _parse_llm_output(self, raw_response: str, task_label: str = "dialogue", reasoning: str = "") -> dict:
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
                if reasoning:
                    f.write(f"--- Native Reasoning ({task_label}) ---\n{reasoning}\n\n")
                f.write(f"--- Raw LLM Response ({task_label}) ---\n{raw_response}")
        except Exception as e:
            print(f"[Parser] CRITICAL: Failed to write raw LLM log: {e}")

        # --- 委托给统一解析器（src/response_processor.py）---
        # 返回 dict 是老接口的超集：额外包含 raw_minus_cognition, duplicate_metadata
        parsed_data = parse_envelope_response(raw_response)

        if parsed_data.get("duplicate_metadata"):
            print(f"[Parser] Multiple complete METADATA blocks detected. Using first.")

        return parsed_data

    def handle_llm_output(self, llm_output: dict):
        """Dispatch 层：按响应类型和 session 归属路由。
        - chunk: 前台专属。非当前 session 的 chunk 丢弃（流式是前台 UX，完整性由 full_response 保证）。
        - error: 仅清除 thinking 状态。
        - full_response: resolve 目标 session 后就地处理并写回。
          非当前 session 同样立即处理（Step 0：不再 stash——后台 session 的
          agentic loop 在用户切走后继续运行，结果写入目标 session）。
        """
        output_type = llm_output.get('type')
        agent_id = llm_output.get('agent_id')
        response_session_id = llm_output.get('session_id')

        is_active_session = self.current_session and self.current_session['session_id'] == response_session_id

        if output_type in ['full_response', 'error']:
            # error 立即清除 thinking 状态；
            # full_response 延迟到确认 agent loop 结束后再清除（避免 tool loop 中间误触铃声）
            if output_type == 'error' and agent_id:
                self.socketio.emit('agent_thinking_state_changed', {
                    'agent_id': agent_id,
                    'is_thinking': False,
                    'session_id': response_session_id
                })
            # 对话任务终结（完成或出错），活动计数 -1。
            # 无论后续 resolve 是否成功都要执行——任务本身已经不在了。
            self._bump_session_activity(response_session_id, -1)

        if output_type == 'chunk':
            chunk_content = llm_output.get('content', '')
            if not chunk_content:
                return
            if not is_active_session:
                # 后台 session：累积到 buffer，用户切回时 catch-up
                buf = self._chunk_buffers.setdefault(response_session_id, {'content': '', 'reasoning': '', 'agent_id': agent_id})
                buf['content'] += chunk_content
                print(f"[PROBE-CHUNK] Buffered content chunk for session {response_session_id}, buffer len={len(buf['content'])}")
                return
            # 确保转发了 agent_id,前端好对应到具体的对话框
            self.socketio.emit('llm_chunk', {
                'agent_id': agent_id,
                'content': chunk_content,
                'session_id': response_session_id
            })
            return

        if output_type == 'reasoning_chunk':
            # 设计决策（反复确认）：reasoning 始终实时推送前台，不受 show_native_reasoning 门控。
            # 原因：用户在生成期间需要实时视觉反馈，否则界面完全无响应。
            # show_native_reasoning 只控制持久化消息中 reasoning 的展示，与流式推送无关。
            # 不要将 show_native_reasoning 映射到此处。
            chunk_content = llm_output.get('content', '')
            if not chunk_content:
                return
            if not is_active_session:
                buf = self._chunk_buffers.setdefault(response_session_id, {'content': '', 'reasoning': '', 'agent_id': agent_id})
                buf['reasoning'] += chunk_content
                return
            self.socketio.emit('reasoning_chunk', {
                'agent_id': agent_id,
                'content': chunk_content,
                'session_id': response_session_id
            })
            return

        if output_type == 'error':
            return

        # --- full_response: resolve 目标 session 后处理 ---
        if output_type == 'full_response':
            # 生成完毕，清理该 session 的 chunk buffer（内容已落盘到 chat_history）
            self._chunk_buffers.pop(response_session_id, None)
            try:
                target_session, target_workspace = self._resolve_target_session(llm_output)
            except ValueError as e:
                print(f"[Conductor] FATAL: {e}")
                self.socketio.emit('system_error', {'message': str(e), 'sound': 'error'})
                return
            if not target_session:
                print(f"[Conductor] FATAL: resolved target session is None for response of agent '{agent_id}'. Dropping.")
                return

            # 前台用中央 agent 缓存；后台为目标 session 即时构建 agent map（不触碰中央缓存）
            if is_active_session:
                agents_map = self.current_session_agents
            else:
                all_agents = {a['id']: a for a in self.session_manager.get_agent_list()}
                agents_map = {
                    aid: all_agents[aid]
                    for aid in target_session.get('metadata', {}).get('active_agent_ids', [])
                    if aid in all_agents
                }
            target_settings = target_session.get('settings', {})
            raw_full_response = llm_output.get('content', '').strip()
            raw_reasoning = llm_output.get('reasoning', '')
            original_reasoning = raw_reasoning  # 日志记录用，保留 API 原始 reasoning

            # 恢复路径：content 为空但 reasoning 有内容时，从 reasoning 中提取预期输出，
            # raw_reasoning 截断为分隔符之前的真正思考部分，避免提取走的文字重复出现。
            if not raw_full_response and raw_reasoning.strip():
                extracted, remaining = extract_output_from_reasoning(raw_reasoning)
                if extracted:
                    print(f"[Conductor] Empty content for agent '{agent_id}', recovering from reasoning stream.")
                    raw_full_response = extracted
                    raw_reasoning = remaining

            # 使用带标签的解析,方便区分不同 Agent 的日志
            parsed_data = self._parse_llm_output(raw_full_response, task_label=f"chat_{agent_id}", reasoning=original_reasoning)
            print(f"[Conductor] LLM response parsed via '{parsed_data['parsing_method']}' method.")
            
            effective_speech_content = parsed_data.get("speech_content")
            # LLM 可能在 SPEECH 标签内部输出 [Name](ID: #): 前缀。
            # 上面的 remaining_text strip 无法覆盖此情况（prefix 不在 remaining_text 开头，
            # 而是在 SPEECH 标签内部），需要在提取后单独处理。
            if effective_speech_content:
                effective_speech_content = re.sub(
                    r'^\[.*?\]\(ID:\s*\d+\):\s*',
                    '',
                    effective_speech_content
                )
            metadata = parsed_data.get("metadata_json")
            # duplicate_metadata 主信号来自 executor 流式层（通过 result dict 传递）；
            # parser 的 len(meta_matches)>1 是兜底（两个完整块都到达的极端情况）。
            duplicate_metadata = llm_output.get('duplicate_metadata', False) or parsed_data.get("duplicate_metadata", False)
            blacklisted_tool_format = llm_output.get('blacklisted_tool_format')  # str | None
            duplicate_think = llm_output.get('duplicate_think', False)  # bool
            pending_tool_calls = None  # tool_calls 检测结果，finalization 后处理
            metadata_parse_error = None  # METADATA JSON 解析失败标志

            # --- Apply metadata if it exists and is valid ---
            # JSON 解析失败时 metadata 为 {"error": ..., "_raw_json": ...}，
            # 跳过正常处理，在 finalization 阶段反馈给模型并重试。
            if metadata and isinstance(metadata, dict) and "error" in metadata and "_raw_json" in metadata:
                metadata_parse_error = metadata
            else:
                # 任何有效解析（含 plaintext fallback）都意味着上次失败的 rewrite 已结束：
                # 重写输出一旦合法，状态位统一在这里复位，避免下游分支各自清理。
                target_session['metadata'].pop('_metadata_parse_retry_pending', None)

            if metadata and isinstance(metadata, dict) and "error" not in metadata and "_raw_json" not in metadata:
                # 提前获取 agent 信息，供 send_notes 处理使用
                agent_data_from_cache = agents_map.get(agent_id, {})
                
                next_state = metadata.get("next_private_state")
                if next_state is not None and agent_id in target_session['metadata']['agent_data']:
                    target_session['metadata']['agent_data'][agent_id]['private_state'] = next_state
                    self.socketio.emit('private_state_changed', {
                        'session_id': target_session['session_id'],
                        'agent_id': agent_id,
                        'private_state': next_state,
                    })

                suggested_title = metadata.get("suggested_session_title")
                if suggested_title and target_session['title'] == 'New Chat':
                    target_session['title'] = suggested_title.strip().replace('"', '')
                    self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(target_session))
                    self.socketio.emit('session_list', {'sessions': self.session_manager.get_session_list(workspace=target_workspace)})
                
                # 处理 agent 间纸条转发
                send_notes = metadata.get("send_notes")
                if send_notes and isinstance(send_notes, list):
                    sender_display_name = agent_data_from_cache.get('name', agent_id)
                    user_roles = target_settings.get('user_roles', ['User'])
                    current_turn = target_session['metadata'].get('turn_count', 0)
                    
                    for note_data in send_notes:
                        target_name = note_data.get("to", "").strip()
                        note_content = note_data.get("note", "")
                        note_duration = note_data.get("duration")

                        if not target_name or not note_content:
                            continue
                        
                        # 尝试匹配 agent
                        matched_agent_id = None
                        for aid, agent_info in agents_map.items():
                            if agent_info.get('name', '') == target_name:
                                matched_agent_id = aid
                                break
                        
                        if matched_agent_id:
                            # 发给其他 agent 时 duration 强制为 1
                            if matched_agent_id != agent_id:
                                note_duration = 1
                            else:
                                raw_duration = note_duration
                                valid_duration, note_duration = self._validate_note_duration(raw_duration)
                                if not valid_duration:
                                    print(f"[Note] Agent '{sender_display_name}' sent note to '{target_name}' with invalid duration {raw_duration!r}, note discarded.")
                                    continue

                            note_obj = {
                                "id": str(uuid.uuid4())[:8],  # 8位短uuid
                                "title": note_data.get("title", ""),  # 从note_data获取title
                                "from": sender_display_name,
                                "instruction": note_content,
                                "duration": note_duration,
                                "created_at_turn": current_turn
                            }
                            notes_dict = target_session['metadata'].setdefault('notes', {})
                            notes_dict.setdefault(matched_agent_id, []).append(note_obj)
                            print(f"[Note] Agent '{sender_display_name}' sent note to '{target_name}' (duration: {note_duration})")
                        elif target_name in user_roles:
                            # 发给用户：不存 notes，通过专门事件推送到前端弹窗
                            self.socketio.emit('note_to_user', {
                                "from": sender_display_name,
                                "to": target_name,
                                "note": note_content
                            })
                            print(f"[Note] Agent '{sender_display_name}' sent note to user role '{target_name}'")
                        else:
                            print(f"[Note] WARNING: Cannot find target '{target_name}' for note from '{sender_display_name}'")
                
                # 处理 agent 删除自己的 notes
                delete_notes = metadata.get("delete_notes")
                if delete_notes and isinstance(delete_notes, list):
                    notes_dict = target_session['metadata'].get('notes', {})
                    agent_notes = notes_dict.get(agent_id, [])
                    original_count = len(agent_notes)
                    current_turn = target_session['metadata'].get('turn_count', 0)
                    
                    for delete_req in delete_notes:
                        note_id = delete_req.get("id", "").strip()
                        note_title = delete_req.get("title", "").strip()
                        
                        if not note_id or not note_title:
                            # 发系统note告知参数不完整
                            system_note = {
                                "id": str(uuid.uuid4())[:8],
                                "title": "Delete failed",
                                "from": "System",
                                "instruction": f"删除操作失败：缺少id或title参数。你必须同时提供id和title。",
                                "duration": 1,
                                "created_at_turn": current_turn
                            }
                            agent_notes.append(system_note)
                            print(f"[Note] WARNING: delete_notes entry missing 'id' or 'title'")
                            continue
                        
                        # 记录删除前的状态，用于判断失败原因
                        found_by_id = any(n.get('id') == note_id for n in agent_notes)
                        found_by_title = any(note_title.lower() in (n.get('title', '') or '').lower() for n in agent_notes)
                        
                        # id + title 同时匹配才删除
                        agent_notes = [n for n in agent_notes if not (n.get('id') == note_id and note_title.lower() in (n.get('title', '') or '').lower())]
                        
                        # 如果没删除成功，发系统note告知失败原因
                        if len(agent_notes) == original_count:
                            fail_reasons = []
                            if not found_by_id:
                                fail_reasons.append(f"id '{note_id}' 不存在")
                            if not found_by_title:
                                fail_reasons.append(f"title '{note_title}' 不匹配")
                            if not fail_reasons:
                                fail_reasons.append("id和title分别匹配了不同的note，没有同时匹配的note")
                            
                            system_note = {
                                "id": str(uuid.uuid4())[:8],
                                "title": "Delete failed",
                                "from": "System",
                                "instruction": f"你上回合的删除请求（id: {note_id}, title: {note_title}）失败了：{'; '.join(fail_reasons)}。",
                                "duration": 1,
                                "created_at_turn": current_turn
                            }
                            agent_notes.append(system_note)
                            print(f"[Note] Delete failed for agent '{agent_id}': {'; '.join(fail_reasons)}")
                    
                    if len(agent_notes) != original_count:
                        notes_dict[agent_id] = agent_notes
                        deleted_count = original_count - len([n for n in agent_notes if n.get('from') == 'System'])
                        print(f"[Note] Agent '{agent_id}' deleted {deleted_count} note(s)")

                # 检测 tool_calls（工具调用快速通道）
                tool_calls = metadata.get("tool_calls")
                if tool_calls and isinstance(tool_calls, list):
                    pending_tool_calls = tool_calls

            # --- 存储：chat_history = llm_context = raw_minus_cognition ---
            # raw_minus_cognition 已由 parser sanitize（METADATA 信封归一化为 <<<METADATA>>> canonical form）
            # llm_context 额外带 [Name]: 前缀供模型识别发言者。
            raw_minus_cognition = parsed_data.get("raw_minus_cognition", "")
            # 首次 METADATA 解析失败的错误输出不入存储——rewrite 机制会处理它的重写。
            # retry 置位后的第二次失败则必须保存，否则用户不知道问题出在哪里、怎么办。
            suppress_store = (
                metadata_parse_error is not None
                and not target_session['metadata'].get('_metadata_parse_retry_pending')
            )
            if suppress_store:
                print("[Conductor] METADATA parse failure suppressed from storage — waiting for rewrite.")
            elif raw_minus_cognition and raw_minus_cognition.strip():
                # 中断标记
                if llm_output.get('is_interrupted'):
                    raw_minus_cognition += " [Interrupted by User]"

                agent_data_from_cache = agents_map.get(agent_id)
                if not agent_data_from_cache:
                    print(f"[Conductor] [FATAL] Agent data cache miss for: {agent_id}")
                    return

                agent_display_name = agent_data_from_cache.get('name', agent_id)
                if agent_display_name == agent_id:
                    print(f"[Conductor-DISPLAYNAME] WARNING: agent '{agent_id}' has no 'name' field in cache. Cache keys: {list(agent_data_from_cache.keys())}")
                message_index_id = len(target_session['chat_history'])

                current_ts = datetime.now().astimezone().strftime('%H:%M')

                # llm_context：带 [Name]: 前缀（供模型在历史中识别发言者）
                ai_message_llm = {
                    "role": "assistant",
                    "name": agent_id,
                    "content": f"[{agent_display_name}]: {raw_minus_cognition}",
                    "index_id": message_index_id,
                    "timestamp": current_ts
                }
                if raw_reasoning:
                    ai_message_llm["reasoning"] = raw_reasoning
                target_session['llm_context'].append(ai_message_llm)

                # chat_history：同一份内容，无前缀（前端渲染用）
                ai_message_ui = {
                    "role": "assistant",
                    "content": raw_minus_cognition,
                    "agent_id": agent_id,
                    "index_id": message_index_id,
                    "timestamp": current_ts,
                    "session_id": target_session['session_id']
                }
                if raw_reasoning:
                    ai_message_ui["reasoning"] = raw_reasoning
                target_session['chat_history'].append(ai_message_ui)

                self.socketio.emit('new_message', ai_message_ui)

                # TTS 用 speech_content（结构性块已替换为标签，不朗读 METADATA/代码）
                if is_active_session and agent_data_from_cache.get('config', {}).get('enable_tts', True):
                    tts_text = effective_speech_content or ""
                    clean_speech = tts_text.replace('$', '')
                    fragments = segment_text_into_id_tagged_fragments(clean_speech)
                    if fragments:
                        self.tts_task_queue.put({'segments': fragments, 'mode': 'chat'})
            else:
                print(f"[Conductor] LLM returned an empty or invalid response, ignored.")
                if is_active_session:
                    self.socketio.emit('system_error', {'message': f"Agent [{agent_id}] returned an empty response."})
                
            # --- Emit token usage to frontend ---
            usage = llm_output.get('usage')
            if usage:
                token_usage_data = {
                    'prompt_tokens': usage.get('prompt_tokens', 0),
                    'cached_tokens': usage.get('cached_tokens', 0),
                    'completion_tokens': usage.get('completion_tokens', 0),
                    'total_tokens': usage.get('total_tokens', 0),
                    'session_id': target_session['session_id']
                }
                # 持久化到 session metadata，前端刷新后可从 session 数据恢复 bar 状态
                target_session['metadata']['last_token_usage'] = token_usage_data
                self.socketio.emit('token_usage_update', token_usage_data)

            # --- Finalization ---
            target_session['metadata']['turn_count'] += 1
            
            if pending_tool_calls:
                # 工具调用路径：执行工具，跳过导演和记忆压缩
                max_tool_rounds = int(target_settings.get('max_tool_rounds', 10))
                tool_depth = target_session['metadata'].get('_tool_loop_depth', 0)

                if max_tool_rounds == 0:
                    # 工具完全禁用：拦截、警告前端、要求 agent 直接回复
                    print(f"[ToolExec] Agent '{agent_id}' attempted tool call but tools are disabled (max_tool_rounds=0).")
                    self.socketio.emit('system_error', {
                        'message': f"Agent [{agent_id}] attempted to use tools, but tool calls are disabled in this session (max_tool_rounds=0).",
                        'sound': 'error'
                    })
                    target_session['metadata']['_tool_loop_depth'] = 0
                    target_session['llm_context'].append({
                        "role": "user", "name": "System",
                        "content": "[System] Tool calls are disabled in this session (max_tool_rounds=0). You must respond directly without using any tools.",
                        "index_id": len(target_session['chat_history']),
                        "timestamp": datetime.now().astimezone().strftime('%H:%M')
                    })
                    self._save_session_target(target_session, target_workspace)
                    if self.pause_after_completion_flags.pop(target_session['session_id'], False):
                        self.socketio.emit('pause_after_completion_state', {'armed': False, 'session_id': target_session['session_id']})
                        self.socketio.emit('agent_thinking_state_changed', {'agent_id': agent_id, 'is_thinking': False, 'session_id': target_session['session_id']})
                    else:
                        self._dispatch_dialogue_task(agent_id, target_session, agents_map, target_workspace)
                elif tool_depth >= max_tool_rounds:
                    # 熔断：不再执行，告知 agent 直接回复
                    print(f"[ToolExec] Depth limit reached ({tool_depth}/{max_tool_rounds}), forcing direct response.")
                    target_session['metadata']['_tool_loop_depth'] = 0
                    target_session['llm_context'].append({
                        "role": "user", "name": "System",
                        "content": f"[System] Tool call limit reached ({max_tool_rounds} rounds). You now should first report your progress and understanding to the user. This does not mean you have met the standard of retrieving / coding.",
                        "index_id": len(target_session['chat_history']),
                        "timestamp": datetime.now().astimezone().strftime('%H:%M')
                    })
                    self._save_session_target(target_session, target_workspace)
                    if self.pause_after_completion_flags.pop(target_session['session_id'], False):
                        self.socketio.emit('pause_after_completion_state', {'armed': False, 'session_id': target_session['session_id']})
                        self.socketio.emit('agent_thinking_state_changed', {'agent_id': agent_id, 'is_thinking': False, 'session_id': target_session['session_id']})
                    else:
                        self._dispatch_dialogue_task(agent_id, target_session, agents_map, target_workspace)
                else:
                    # ── Non-yolo 拦截 ──
                    # yolo_mode 默认 True（YOLO 开启，不安全 bash 自动执行）。显式设为 false 恢复拦截。
                    # 不安全 bash 存在时：整批不执行，不递增 depth，不 auto-recall。
                    # 用户看到系统消息后自行复制 AI 的 METADATA 发送以执行（走 user-initiated 路径）。
                    if not target_settings.get('yolo_mode', True) and _batch_has_unsafe_bash(pending_tool_calls):
                        held_ts = datetime.now().astimezone().strftime('%H:%M')
                        held_index = len(target_session['chat_history'])
                        held_content = "Waiting for user confirmation (non-yolo mode). User will copy the METADATA and send to executor if they deem it's safe"
                        target_session['llm_context'].append({
                            "role": "user", "name": "System",
                            "content": f"[System] {held_content}",
                            "index_id": held_index,
                            "timestamp": held_ts
                        })
                        held_ui = {
                            "role": "user",
                            "sender_id": "System",
                            "content": held_content,
                            "index_id": held_index,
                            "timestamp": held_ts
                        }
                        target_session['chat_history'].append(held_ui)
                        self._save_session_target(target_session, target_workspace)
                        if self.socketio:
                            self.socketio.emit('new_message', held_ui)
                            self.socketio.emit('agent_thinking_state_changed', {
                                'agent_id': agent_id, 'is_thinking': False,
                                'session_id': target_session['session_id']
                            })
                        print(f"[ToolExec] Non-yolo intercept: held {len(pending_tool_calls)} tool call(s).")
                    else:
                        target_session['metadata']['_tool_loop_depth'] = tool_depth + 1
                        print(f"[ToolExec] Tool depth: {tool_depth + 1}/{max_tool_rounds}")
                        self._save_session_target(target_session, target_workspace)
                        # 在 spawn 点（同步）捕获工具执行所需的一切上下文，
                        # 消除 greenlet 延迟启动期间用户切换 session/workspace 造成的 race
                        # ai_msg_index_id: 声明 tool_calls 的 AI 消息，apply_diffs 必须精确定位到它
                        ai_msg_index_id = target_session['chat_history'][-1].get('index_id')
                        self._tool_greenlets[target_session['session_id']] = spawn(self._execute_tools_and_continue,
                              agent_id, pending_tool_calls,
                              target_session['session_id'], target_workspace,
                              target_session.get('path'),
                              self._resolve_working_dir(target_session, target_workspace),
                              self.tool_auto_recall,
                              ai_msg_index_id,
                              duplicate_metadata,
                              blacklisted_tool_format,
                              duplicate_think)
            elif duplicate_think:
                # Think/Thinking 标签重复：与 duplicate METADATA 同一类格式违规。
                # 首次自动召回一次；连续第二次违反时停止 agent loop，避免模型原地纠错循环。
                agent_data_from_cache = agents_map.get(agent_id, {})
                agent_display_name = agent_data_from_cache.get('name', agent_id)
                current_ts = datetime.now().astimezone().strftime('%H:%M')

                if target_session['metadata'].get('_think_format_retry_pending'):
                    target_session['metadata'].pop('_think_format_retry_pending', None)
                    self.socketio.emit('system_error', {
                        'message': (
                            f"Agent [{agent_display_name}] repeated Think/Thinking tags again. "
                            "The agent loop has stopped. The failed response is stored for inspection."
                        ),
                        'sound': 'error'
                    })
                    self.socketio.emit('agent_thinking_state_changed', {
                        'agent_id': agent_id,
                        'is_thinking': False,
                        'session_id': target_session['session_id']
                    })
                    self._save_session_target(target_session, target_workspace)
                else:
                    target_session['metadata']['_think_format_retry_pending'] = True
                    violation_msg = (
                        "[System] We detected something strange. Theoretically your output should only have "
                        "two parts: reasoning and reply. Any extra parts are wrong and misleading. Do not "
                        "repeat them. Respond now with a normal reply. If you need to mention the literal "
                        "text 'think' or 'thinking', wrap it in quotes or backticks."
                    )
                    violation_index = len(target_session['chat_history'])
                    target_session['llm_context'].append({
                        "role": "user",
                        "name": "System",
                        "content": violation_msg,
                        "index_id": violation_index,
                        "timestamp": current_ts
                    })
                    violation_ui = {
                        "role": "user",
                        "name": "System",
                        "content": violation_msg,
                        "index_id": violation_index,
                        "timestamp": current_ts,
                        "session_id": target_session['session_id']
                    }
                    target_session['chat_history'].append(violation_ui)
                    self.socketio.emit('new_message', violation_ui)
                    self._save_session_target(target_session, target_workspace)
                    self._dispatch_dialogue_task(agent_id, target_session, agents_map, target_workspace)
            elif metadata_parse_error:
                # ── METADATA 解析失败：rewrite-once 机制 ──
                # 独立特殊逻辑，不占 tool_loop_depth。状态位 _metadata_parse_retry_pending
                # 只表达"已给过一次重写机会"。
                #
                # 第一次失败：错误输出已在存储阶段被抑制（见上方 suppress_store），
                #   这里构造 llm_context-only 重写指令 + 10 回合 note + toast，然后重发一次。
                # 第二次失败：pending 置位，说明这是重写后仍失败。存储阶段已保存该输出
                #   （用户需要看到问题出在哪），这里清状态位 + toast + 停止 agent loop。
                raw_json = metadata_parse_error.get("_raw_json", "")
                error_msg = metadata_parse_error.get("error", "Unknown parse error")
                agent_data_from_cache = agents_map.get(agent_id, {})
                agent_display_name = agent_data_from_cache.get('name', agent_id)
                current_ts = datetime.now().astimezone().strftime('%H:%M')

                if target_session['metadata'].get('_metadata_parse_retry_pending'):
                    # 第二次仍 invalid：一次重写机会已耗尽。
                    target_session['metadata'].pop('_metadata_parse_retry_pending', None)
                    self.socketio.emit('system_error', {
                        'message': (
                            f"Agent [{agent_display_name}] produced an invalid METADATA envelope "
                            f"again after one rewrite attempt. The agent loop has stopped. "
                            f"The failed response is stored so you can inspect it."
                        ),
                        'sound': 'error'
                    })
                    if self.pause_after_completion_flags.pop(target_session['session_id'], False):
                        self.socketio.emit('pause_after_completion_state', {
                            'armed': False,
                            'session_id': target_session['session_id']
                        })
                    self.socketio.emit('agent_thinking_state_changed', {
                        'agent_id': agent_id,
                        'is_thinking': False,
                        'session_id': target_session['session_id']
                    })
                    self._save_session_target(target_session, target_workspace)
                else:
                    # 第一次失败：置位 retry，注入完整原文 + 错误原因，要求整条重写。
                    target_session['metadata']['_metadata_parse_retry_pending'] = True
                    original_reply = parsed_data.get("raw_minus_cognition") or raw_json
                    rewrite_msg = (
                        "[System] Your METADATA envelope contained malformed JSON that the system "
                        "could not parse, so your reply was NOT stored.\n\n"
                        f"Parse error: {error_msg}\n\n"
                        "Your full original reply was:\n"
                        "```\n"
                        f"{original_reply}\n"
                        "```\n\n"
                        "Rewrite your ENTIRE reply exactly as above. Keep all non-METADATA text "
                        "identical; ONLY fix the METADATA JSON so it is valid. Do not output only "
                        "the METADATA — output the complete reply again."
                    )
                    target_session['llm_context'].append({
                        "role": "user",
                        "name": "System",
                        "content": rewrite_msg,
                        "index_id": len(target_session['chat_history']),
                        "timestamp": current_ts
                    })

                    # 10 回合 note：提醒该 agent 别再犯同样的 METADATA 解析错误。
                    notes_dict = target_session['metadata'].setdefault('notes', {})
                    notes_dict.setdefault(agent_id, []).append({
                        "id": str(uuid.uuid4())[:8],
                        "title": "METADATA parse failure",
                        "from": "System",
                        "instruction": (
                            f"Your last reply had an unparseable METADATA envelope. "
                            f"Parse error: {error_msg}. "
                            "When writing METADATA, ensure the JSON is valid — no trailing commas, "
                            "no unquoted keys, no comments. Double-check before sending."
                        ),
                        "duration": 10,
                        "created_at_turn": target_session['metadata'].get('turn_count', 0)
                    })

                    self.socketio.emit('system_error', {
                        'message': (
                            f"Agent [{agent_display_name}] produced an invalid METADATA envelope. "
                            f"The system is asking for one rewrite."
                        ),
                        'sound': 'error'
                    })
                    self._save_session_target(target_session, target_workspace)
                    self._dispatch_dialogue_task(agent_id, target_session, agents_map, target_workspace)
            else:
                # 正常路径（无 pending tool calls）：agent loop 结束，清除 thinking 状态
                if agent_id:
                    self.socketio.emit('agent_thinking_state_changed', {
                        'agent_id': agent_id,
                        'is_thinking': False,
                        'session_id': target_session['session_id']
                    })
                # 重置工具深度和 apply_diffs 熔断器，导演，记忆压缩
                target_session['metadata']['_tool_loop_depth'] = 0
                target_session['metadata']['_apply_diffs_fail_streak'] = 0
                # Think/Thinking 违规重试状态：下一条正常回复到达即复位
                target_session['metadata'].pop('_think_format_retry_pending', None)
                # 清除 pause 标志（loop 自然结束，标志已无意义）
                if self.pause_after_completion_flags.pop(target_session['session_id'], False):
                    self.socketio.emit('pause_after_completion_state', {
                        'armed': False,
                        'session_id': target_session['session_id']
                    })
                self._save_session_target(target_session, target_workspace)
                
                # 导演仅前台触发：_invoke_director 与 current_session 深耦合，
                # 且导演是周期性元控制器、不是 agentic loop 的一部分，
                # 后台运行期间少触发几次无害（Step 1 再参数化）
                if is_active_session:
                    director_settings = target_settings.get('director', {})
                    invocation_interval = director_settings.get('invocation_interval', 0)
                    if invocation_interval > 0 and target_session['metadata']['turn_count'] % invocation_interval == 0:
                        self._invoke_director()
                    
                spawn(self.memory_compressor.check_and_trigger, target_session, target_settings,
                      agents_map, target_workspace)

    def _resolve_working_dir(self, session: dict, workspace: str) -> str:
        """解析工具执行目录：project 模式用项目根目录（.ai_hub 的父目录），否则用 AI Hub 根目录。
        在 spawn 点同步调用（而非 greenlet 内部），避免 greenlet 延迟启动期间
        用户切换 session/workspace 造成 working_dir 解析到错误的 session。
        """
        from pathlib import Path
        if workspace == 'project' and session.get('path'):
            try:
                session_full_path = Path(self.session_manager._get_full_path(session['path'])).resolve()
                ai_hub_index = session_full_path.parts.index('.ai_hub')
                return str(Path(*session_full_path.parts[:ai_hub_index]))
            except (ValueError, Exception) as e:
                print(f"[ToolExec] Failed to resolve project root, using cwd: {e}")
        return os.getcwd()

    def _separate_and_execute_mcp(self, calls: list, agent_mcp_servers: list = None) -> tuple:
        """Separate MCP tool calls from regular ones, execute MCP calls immediately.
        Returns (mcp_result_text, remaining_regular_calls).
        If no MCP tools are configured or no calls match, returns ("", original_calls).

        Args:
            calls: list of tool call dicts
            agent_mcp_servers: MCP server names this agent has access to.
                None = all servers (backward compat). Empty list = skip MCP entirely.
        """
        if not hasattr(self, 'mcp_manager') or not self.mcp_manager or not calls:
            return "", calls

        # 当前 agent 没有 MCP 权限 — 直接跳过，不触发任何连接
        if agent_mcp_servers is not None and not agent_mcp_servers:
            return "", calls

        tool_map = self.mcp_manager.build_tool_name_map(servers=agent_mcp_servers)
        if not tool_map:
            return "", calls

        mcp_calls = []
        regular_calls = []
        for call in calls:
            if call.get('tool') in tool_map:
                mcp_calls.append(call)
            else:
                regular_calls.append(call)

        if not mcp_calls:
            return "", calls

        results = []
        for call in mcp_calls:
            tool_name = call['tool']
            server_name = tool_map[tool_name]
            args = call.get('args', {})
            print(f"[MCP] Routing tool '{tool_name}' to server '{server_name}'")
            result = self.mcp_manager.call_tool(server_name, tool_name, args)

            # Format MCP result content blocks as text
            content_parts = []
            for block in result.get('content', []):
                if block.get('type') == 'text':
                    content_parts.append(block.get('text', ''))
                elif block.get('type') == 'image':
                    content_parts.append(f"[Image: {block.get('mimeType', 'unknown')}, {len(block.get('data', ''))} bytes base64]")
                else:
                    content_parts.append(str(block))
            output = '\n'.join(content_parts) if content_parts else "(no content)"
            if not result.get('success'):
                output = f"[ERROR] {result.get('error', 'Unknown error')}\n{output}"
            results.append(f"=== {tool_name} (MCP:{server_name}) ===\n{output}")

        return "\n\n".join(results), regular_calls

    def _execute_tools_and_continue(self, agent_id: str, tool_calls: list, captured_session_id: str,
                                      workspace: str, session_path: str, working_dir: str, tool_auto_recall: bool,
                                      ai_msg_index_id: int, duplicate_metadata: bool = False,
                                      blacklisted_tool_format: str = None,
                                      duplicate_think: bool = False):
        """在独立 greenlet 中执行工具调用，完成后将结果写回目标 session 并触发 agent 再次响应。
        所有上下文（session_id / workspace / path / working_dir / auto_recall / ai_msg_index_id）在 spawn 点捕获，
        greenlet 内部不读 self.current_session*——用户执行期间切换 session/workspace
        不影响结果归属，结果写回它所属的 session（Step 0：不再丢弃）。
        工具执行期间该 session 计为"运行中"（活动计数 +1），任何退出路径都保证 -1。
        """
        self._bump_session_activity(captured_session_id, +1)
        try:
            self._execute_tools_and_continue_inner(
                agent_id, tool_calls, captured_session_id,
                workspace, session_path, working_dir, tool_auto_recall,
                ai_msg_index_id, duplicate_metadata,
                blacklisted_tool_format, duplicate_think)
        finally:
            self._bump_session_activity(captured_session_id, -1)
            self._tool_greenlets.pop(captured_session_id, None)

    def _execute_tools_and_continue_inner(self, agent_id: str, tool_calls: list, captured_session_id: str,
                                          workspace: str, session_path: str, working_dir: str, tool_auto_recall: bool,
                                          ai_msg_index_id: int, duplicate_metadata: bool = False,
                                          blacklisted_tool_format: str = None,
                                          duplicate_think: bool = False):
        """工具执行与写回的实际逻辑。见 _execute_tools_and_continue 的 docstring。
        按 tool_calls 声明顺序执行（apply_diffs 最多出现一次）。
        三段式：pre-apply 常规工具（锁外）→ apply_diffs + post-apply 常规工具 + 写回（锁内）。
        """
        # 获取当前 agent 的 MCP server 白名单（来自 agent.json 的 mcp_servers 字段）
        agent_mcp_servers = []
        try:
            agent_data = self.current_session_agents.get(agent_id, {})
            agent_mcp_servers = agent_data.get('config', {}).get('mcp_servers', []) or []
        except Exception:
            pass

        # 按声明顺序分三段：apply_diffs 之前 / apply_diffs 本身 / 之后
        apply_diffs_call = None
        pre_calls = []
        post_calls = []
        seen_apply = False
        for call in tool_calls:
            if call.get('tool') == 'apply_diffs':
                apply_diffs_call = call
                seen_apply = True
            elif not seen_apply:
                pre_calls.append(call)
            else:
                post_calls.append(call)

        # 通知前端：工具开始执行（携带 session_id，前端只为当前显示 session 渲染）
        call_id = str(uuid.uuid4())[:8]
        for call in tool_calls:
            self.socketio.emit('tool_call_started', {
                'agent_id': agent_id,
                'call_id': call_id,
                'tool': call.get('tool', 'unknown'),
                'args': call.get('args', {}),
                'session_id': captured_session_id,
            })

        print(f"[ToolExec] Executing {len(tool_calls)} tool call(s) for agent '{agent_id}' in {working_dir}")

        # 段 1：apply_diffs 之前的常规工具（锁外，可能耗时数秒至数十秒）
        result_parts = []
        if pre_calls:
            mcp_result, pre_calls_regular = self._separate_and_execute_mcp(pre_calls, agent_mcp_servers)
            if mcp_result:
                result_parts.append(mcp_result)
            if pre_calls_regular:
                result_parts.append(execute_tool_calls(pre_calls_regular, working_dir))

        # 段 2 + 3 + 写回：持目标 session 写锁
        with self._get_session_lock(captured_session_id):
            # 解析目标 session：仍是当前 session 时用内存副本，否则从磁盘加载。
            # path 必须传入：project session 仅凭 session_id+workspace 无法定位文件
            if self.current_session and self.current_session['session_id'] == captured_session_id:
                target_session = self.current_session
            else:
                target_session = self.session_manager.load_session(
                    session_id=captured_session_id, workspace=workspace, path=session_path)
                if not target_session:
                    # 响亮失败：工具副作用（文件修改）已发生但结果无法落库
                    print(f"[ToolExec] FATAL: cannot load target session '{captured_session_id}' "
                          f"from disk (workspace={workspace}). Tool results lost.")
                    self.socketio.emit('system_error', {
                        'message': f"Tool results for session '{captured_session_id}' lost: session not found.",
                        'sound': 'error'})
                    self.socketio.emit('tool_call_finished', {
                        'call_id': call_id, 'status': 'error', 'output': '',
                        'truncated': False, 'session_id': captured_session_id})
                    return

            # 段 2：apply_diffs 走 conductor 内部逻辑（try-all + 熔断器），精确定位到声明它的 AI 消息
            apply_final = False
            apply_all_succeeded = True
            circuit_breaker_fired = False

            if apply_diffs_call:
                apply_args = apply_diffs_call.get('args', {})
                apply_final = bool(apply_args.get('final', False))

                streak = target_session['metadata'].get('_apply_diffs_fail_streak', 0)
                if streak >= 3:
                    # 熔断：不执行，不触发 AI，交给用户
                    circuit_breaker_fired = True
                    target_session['metadata']['_apply_diffs_fail_streak'] = 0
                    result_parts.append(
                        "=== apply_diffs ===\n"
                        "⛔ 连续 3 次 apply 失败，已自动停止。请检查代码状态并手动介入。"
                    )
                    print(f"[ApplyDiffs] Circuit breaker fired (streak={streak}), handing to user.")
                else:
                    stop_on_failure = bool(apply_args.get('stop_on_failure', False))
                    apply_result_text, apply_all_succeeded = self.diff_engine.handle_apply_diffs(
                        target_session, target_session.get('path'), ai_msg_index_id,
                        stop_on_failure=stop_on_failure)
                    result_parts.append(apply_result_text)
                    if apply_all_succeeded:
                        target_session['metadata']['_apply_diffs_fail_streak'] = 0
                    else:
                        target_session['metadata']['_apply_diffs_fail_streak'] = streak + 1
                        print(f"[ApplyDiffs] Fail streak: {streak} -> {streak + 1}")

            # 段 3：apply_diffs 之后的常规工具（锁内，保证看到 apply 的文件副作用）
            if post_calls:
                mcp_result_post, post_calls_regular = self._separate_and_execute_mcp(post_calls, agent_mcp_servers)
                if mcp_result_post:
                    result_parts.append(mcp_result_post)
                if post_calls_regular:
                    result_parts.append(execute_tool_calls(post_calls_regular, working_dir))

            result_text = "\n\n".join(result_parts) if result_parts else "(no output)"

            current_ts = datetime.now().astimezone().strftime('%H:%M')
            tool_index_id = len(target_session['chat_history'])

            # 塞回 llm_context（agent 下一轮可见）
            result_char_count = len(result_text)
            target_session['llm_context'].append({
                "role": "user",
                "name": "System",
                "content": f"[Tool Result — {result_char_count:,} chars]\n{result_text}",
                "index_id": tool_index_id,
                "timestamp": current_ts
            })

            # 塞入 chat_history（用户可见，前端渲染为工具卡片）
            # 附带字符数和 token 估算，前端工具卡片显示
            token_estimate_str = ""
            try:
                import tiktoken
                enc = tiktoken.get_encoding("o200k_base")
                token_count = len(enc.encode(result_text))
                token_estimate_str = f"~{token_count:,} tokens"
            except Exception:
                pass
            tool_message_ui = {
                "role": "tool",
                "content": result_text,
                "tool_info": {
                    "call_id": call_id,
                    "tools": [c.get('tool', 'unknown') for c in tool_calls],
                    "args": [c.get('args', {}) for c in tool_calls],
                    "status": "done",
                    "char_count": result_char_count,
                    "token_estimate": token_estimate_str,
                },
                "index_id": tool_index_id,
                "timestamp": current_ts,
                "session_id": captured_session_id
            }
            target_session['chat_history'].append(tool_message_ui)

            # 双 METADATA 早退解释：模型在一条消息中产出了多个 METADATA 块（非法），
            # 系统只执行了第一个。此消息告知模型发生了什么、系统做了什么、下一步该怎么做。
            # 同时写入 llm_context 和 chat_history（前端和后端一致，用户可见）。
            if duplicate_metadata:
                dup_msg_content = (
                    "[System] Your response was truncated. This system assumes exactly ONE METADATA envelope "
                    "per message. You produced more than one, so generation was stopped early.\n\n"
                    "Your FIRST METADATA envelope has been parsed and its tool_calls are being executed "
                    "(results above).\n\n"
                    "- If this is what you intended, continue normally with the tool results.\n"
                    "- If you are certain your task requires two separate METADATA envelopes and cannot be "
                    "restructured into one, STOP the tool loop and explain the situation to the user so they "
                    "can handle it manually.\n"
                    "- Otherwise, try a different approach that fits within a single METADATA envelope."
                )
                dup_msg_index = len(target_session['chat_history'])
                target_session['llm_context'].append({
                    "role": "user",
                    "name": "System",
                    "content": dup_msg_content,
                    "index_id": dup_msg_index,
                    "timestamp": current_ts
                })
                dup_msg_ui = {
                    "role": "user",
                    "name": "System",
                    "content": dup_msg_content,
                    "index_id": dup_msg_index,
                    "timestamp": current_ts,
                    "session_id": captured_session_id
                }
                target_session['chat_history'].append(dup_msg_ui)
                self.socketio.emit('new_message', dup_msg_ui)

            # 黑名单工具格式早退解释：模型使用了非法 XML/DSML 风格的工具调用格式（幻觉），
            # 不是本系统的合法通道。此消息告知模型正确格式并让它重试。
            if blacklisted_tool_format:
                bl_msg_content = (
                    f"[System] We detected uninspected format: `{blacklisted_tool_format}`. "
                    "This is not the correct way to invoke tools. "
                    "Please use METADATA envelope format instead."
                )
                bl_msg_index = len(target_session['chat_history'])
                target_session['llm_context'].append({
                    "role": "user",
                    "name": "System",
                    "content": bl_msg_content,
                    "index_id": bl_msg_index,
                    "timestamp": current_ts
                })
                bl_msg_ui = {
                    "role": "user",
                    "name": "System",
                    "content": bl_msg_content,
                    "index_id": bl_msg_index,
                    "timestamp": current_ts,
                    "session_id": captured_session_id
                }
                target_session['chat_history'].append(bl_msg_ui)
                self.socketio.emit('new_message', bl_msg_ui)

            # Think/Thinking 标签重复：与 duplicate METADATA 走同一写回路径，
            # 仅反馈文案区分。工具结果已在上方可见，消息放在保存前。
            if duplicate_think:
                think_msg_content = (
                    "[System] We detected something strange: repeated Think/Thinking tags in your last "
                    "response. Theoretically your output should only have two parts: reasoning and reply. "
                    "Any extra parts are wrong and misleading. Do not repeat them. Continue now normally. "
                    "If you need to mention the literal text 'think' or 'thinking', wrap it in quotes or backticks."
                )
                think_msg_index = len(target_session['chat_history'])
                target_session['llm_context'].append({
                    "role": "user",
                    "name": "System",
                    "content": think_msg_content,
                    "index_id": think_msg_index,
                    "timestamp": current_ts
                })
                think_msg_ui = {
                    "role": "user",
                    "name": "System",
                    "content": think_msg_content,
                    "index_id": think_msg_index,
                    "timestamp": current_ts,
                    "session_id": captured_session_id
                }
                target_session['chat_history'].append(think_msg_ui)
                self.socketio.emit('new_message', think_msg_ui)

            self._save_session_target(target_session, workspace)

            # 通知前端：工具执行完成 + 工具卡片（均携带 session_id，前端按当前 session 过滤）
            self.socketio.emit('tool_call_finished', {
                'call_id': call_id,
                'status': 'done',
                'output': result_text[:2000],  # 前端预览用，截断
                'truncated': len(result_text) > 2000,
                'session_id': captured_session_id,
            })
            self.socketio.emit('new_message', tool_message_ui)

            # 触发决策：
            # - 熔断器触发 → 不触发 AI，交给用户
            # - apply_diffs + final + 全部成功 → 不触发 AI，交给用户
            # - apply_diffs + (有失败 或 final=false) → 触发 AI 继续
            # - bash/read_file/webfetch 超限 → 不触发 AI，通知用户
            # - 常规工具 → 走 Tool Auto-Recall（spawn 点捕获的开关，不受前台切换污染）
            should_trigger = False
            # 检测大工具（bash/read_file/webfetch）是否超限
            # 默认限额 60000 chars，超过则停止 agent loop 并通知用户
            _BIG_TOOLS = {'bash', 'read_file', 'webfetch'}
            _BIG_TOOL_LIMIT = 60000
            big_tool_truncated = any(
                c.get('tool') in _BIG_TOOLS
                for c in tool_calls
            ) and len(result_text) > _BIG_TOOL_LIMIT

            if circuit_breaker_fired:
                print(f"[ToolExec] Circuit breaker fired. Handing to user.")
            elif big_tool_truncated:
                print(f"[ToolExec] Big tool output truncated. Stopping agent loop, notifying user.")
                self.socketio.emit('notification', {
                    'message': f"Tool output exceeded limit and was truncated ({result_char_count:,} chars). Agent paused — review the result and continue manually.",
                    'isError': False
                })
            elif apply_diffs_call:
                if apply_final and apply_all_succeeded:
                    print(f"[ToolExec] apply_diffs final + all succeeded. Handing to user.")
                else:
                    print(f"[ToolExec] apply_diffs done (final={apply_final}, all_ok={apply_all_succeeded}). Triggering agent '{agent_id}'.")
                    should_trigger = True
            else:
                if tool_auto_recall:
                    print(f"[ToolExec] Tools done. Auto-recall ON, triggering agent '{agent_id}'.")
                    should_trigger = True
                else:
                    print(f"[ToolExec] Tools done. Auto-recall OFF, waiting for user to trigger agent '{agent_id}'.")

            # Pause-after-completion：工具已执行完毕，如果标志为真则不触发下一轮
            if should_trigger and self.pause_after_completion_flags.pop(captured_session_id, False):
                should_trigger = False
                print(f"[ToolExec] Pause-after-completion consumed. Agent loop stopped after tool execution.")
                self.socketio.emit('pause_after_completion_state', {
                    'armed': False,
                    'session_id': captured_session_id
                })

            if should_trigger:
                # 构建目标 session 的 agent map（前台用中央缓存，后台即时构建）
                if self.current_session is not None and self.current_session['session_id'] == captured_session_id:
                    agents_map = self.current_session_agents
                else:
                    all_agents = {a['id']: a for a in self.session_manager.get_agent_list()}
                    agents_map = {
                        aid: all_agents[aid]
                        for aid in target_session.get('metadata', {}).get('active_agent_ids', [])
                        if aid in all_agents
                    }
                self._dispatch_dialogue_task(agent_id, target_session, agents_map, workspace)
            else:
                # Agent loop 终止（熔断/超限/auto-recall off/final apply 成功），清除 thinking 状态
                self.socketio.emit('agent_thinking_state_changed', {
                    'agent_id': agent_id,
                    'is_thinking': False,
                    'session_id': captured_session_id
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
        
        # 切换会话时重置所有"看用户心情"的瞬态开关，不跨 Session 保存
        self.auto_reply_enabled = False
        self.interaction_mode = 'dictation'
        self.tool_auto_recall = True
        
        # 按 session_id 加载时，若该 session 有后台写入进行中（如工具写回），
        # 等其完成再加载，保证加载到最新版本（等待时长为写回临界区，毫秒级）。
        # 按 path 加载（project 树）时加载前不知道 id，无法加锁——窗口极小，记为已知限制。
        load_lock = self._get_session_lock(session_id) if session_id else None
        if load_lock is not None:
            load_lock.acquire()
        try:
            session_data = self.session_manager.load_session(session_id, workspace=self.active_workspace, path=path)
        finally:
            if load_lock is not None:
                load_lock.release()
        
        if session_data:
            if path:
                session_data['path'] = path
            
            self.current_session = session_data
            self.current_session_path = session_data.get('path') 
            self.current_session_settings = self.current_session.get('settings', {})

            self.current_session_agents.clear()
            active_agent_ids = self.current_session.get('metadata', {}).get('active_agent_ids', [])
            # get_agent_list() 搜索 AGENTS_DIR 下所有子目录 (project/ 和 roleplay/),
            # 因此 roleplay 定义的 agent (如 kokoro) 可以和 project agent 混用,
            # 不需要在 workflows 或 sessions 里做任何额外配置.
            all_agents_map = {agent['id']: agent for agent in self.session_manager.get_agent_list()}
            for agent_id in active_agent_ids:
                if agent_id in all_agents_map:
                    self.current_session_agents[agent_id] = all_agents_map[agent_id]
                else:
                    print(f"[Conductor] [WARN] 在所有工作空间中都找不到 agent_id '{agent_id}' 的配置.")

            print(f"[Conductor] 会话 {session_id or session_data.get('session_id')} 已设为当前会话.")

            sync_data = self.get_atomic_sync_data()
            self.socketio.emit('force_sync_state', sync_data)

            # 如果该 session 有后台累积的 chunk buffer（agent 仍在运行），
            # 发送 catch-up 让前端立即渲染已生成的全部内容
            loaded_session_id = session_data.get('session_id')
            catchup = self._chunk_buffers.pop(loaded_session_id, None)
            print(f"[PROBE-CATCHUP] session={loaded_session_id}, catchup={'YES content_len=' + str(len(catchup.get('content',''))) + ' reasoning_len=' + str(len(catchup.get('reasoning',''))) if catchup else 'NONE'}, buffers_keys={list(self._chunk_buffers.keys())}")
            if catchup and (catchup['content'] or catchup['reasoning']):
                self.socketio.emit('stream_catchup', {
                    'session_id': loaded_session_id,
                    'agent_id': catchup.get('agent_id'),
                    'content': catchup['content'],
                    'reasoning': catchup['reasoning']
                })

            return self.current_session
        else:
            print(f"[Conductor] 加载会话 {session_id or path} 失败.")
            self.current_session = None
            self.current_session_path = None
            sync_data = self.get_atomic_sync_data()
            self.socketio.emit('force_sync_state', sync_data)
            return None
        
        
    def create_new_session(self, workflow_id: str = 'simple_chat') -> dict:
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
        
        active_agent_ids_in_session = self.current_session['metadata'].get('active_agent_ids', [])
                
        agent_states_str = ""
        if self.current_session['metadata'].get('director_sees_private_states', False):
            states = []
            for aid in active_agent_ids_in_session:
                agent_json = self.current_session_agents.get(aid)
                if agent_json:
                    agent_data = self.current_session['metadata']['agent_data'].get(aid, {})
                    states.append(
                        f"--- {agent_json.get('display_name', aid)}'s Private State ---\n"
                        f"{json.dumps(agent_data.get('private_state', {}), ensure_ascii=False, indent=2)}"
                    )
            agent_states_str = "\n\n".join(states)
        
        # 组装所有活跃 agent 的 prompt 内容，供导演参考
        agent_prompts_str = ""
        for aid in active_agent_ids_in_session:
            agent_package = self._assemble_agent_package(aid)
            if agent_package:
                agent_prompts_str += (
                    f"--- {agent_package.get('display_name', aid)}'s Prompts ---\n"
                    f"[Persona]:\n{agent_package.get('persona_prompt_content', '')}\n\n"
                    f"[Role/Task]:\n{agent_package.get('role_prompt_content', '')}\n\n"
                    f"[Output Schema]:\n{agent_package.get('schema_prompt_content', '')}\n\n"
                )

        # --- 组装稳定层 (System) ---
        try:
            with open('prompts/system_prompt_global.txt', 'r', encoding='utf-8') as f:
                SYSTEM_PROMPT_GLOBAL = f.read()
        except FileNotFoundError:
            SYSTEM_PROMPT_GLOBAL = ""

        workflow_prompt_content = ""
        workflow_id = self.current_session_settings.get('workflow_id')
        if workflow_id:
            workflow_config = self.session_manager.load_workflow_config(workflow_id)
            if workflow_config:
                context_prompt_id = workflow_config.get('context_prompt_id')
                if context_prompt_id:
                    raw_workflow = self.session_manager.get_prompt_content('workflows', context_prompt_id)
                    workflow_prompt_content = (
                        f"<工作流规则 (仅供参考，这是给对话角色用的规则，帮助你理解对话背景)>\n"
                        f"{raw_workflow}\n"
                        f"</工作流规则>"
                    )

        system_part = (
            f"{SYSTEM_PROMPT_GLOBAL}\n\n"
            f"{director_prompt_template}\n\n"
            f"{workflow_prompt_content}\n\n"
            f"<活跃角色的设定>\n{agent_prompts_str}\n</活跃角色的设定>"
        )

        # --- 组装动态层 (User) ---
        dynamic_part = (
            f"<最近对话记录>\n{history_str}\n</最近对话记录>\n\n"
            f"{agent_states_str}\n\n"
            f"注意：只能给目前活跃的角色写 directorial notes。"
        )

        director_context = [
            {"role": "system", "content": system_part},
            {"role": "user", "content": dynamic_part}
        ]
        raw_director_model = director_settings.get('model', '')
        director_model_key = resolve_model_key(raw_director_model)
        director_model_id = get_model_id_from_key(director_model_key)

        # 提取导演的 reasoning 参数
        director_reasoning_params = {}
        model_meta = LLM_MODELS.get(director_model_key, {})
        if 'reasoning_config' in model_meta:
            field = model_meta['reasoning_config']['field']
            val = director_settings.get('reasoning')
            if val is not None:
                director_reasoning_params[field] = val
            else:
                director_reasoning_params[field] = model_meta['reasoning_config'].get('default')

        # --- 核心改造:将API调用改为派发任务 --- 
        director_task = {
            'task_type': 'director_analysis',
            'context': director_context,
            'model_key': director_model_key,
            'model': director_model_id,
            'session_id': self.current_session['session_id'],
            'workspace': self.active_workspace,
            'path': self.current_session.get('path'),
            'reasoning_params': director_reasoning_params
        }

        self.conductor_to_background_llm_queue.put(director_task)
        print(f"[Director] 已向后台派发导演分析任务 (key: {director_model_key}, model: {director_model_id}).")


    def _validate_note_duration(self, value):
        """校验并归一化 note 的 duration，非法值返回 (False, 0)，由调用方丢弃整条 note。
        合法值：正整数（int，或可解析为正整数的字符串）。不做默认值兜底。"""
        if isinstance(value, bool):
            return False, 0
        if isinstance(value, int):
            return (value >= 1, value)
        if isinstance(value, str):
            stripped = value.strip()
            if not stripped:
                return False, 0
            try:
                parsed = int(stripped)
            except (ValueError, TypeError):
                return False, 0
            return (parsed >= 1, parsed)
        return False, 0


    def _get_notes_for_agent(self, agent_id: str, current_turn_count: int, session: dict) -> list[dict]:
        applicable_notes = []
        notes_in_session = session['metadata'].get('notes', {})
        
        # 从该 agent 的专属列表取 notes
        agent_notes = notes_in_session.get(agent_id, [])
        for note in agent_notes:
            valid_duration, duration = self._validate_note_duration(note.get('duration'))
            if not valid_duration:
                continue
            note['duration'] = duration
            created_at = note.get('created_at_turn', current_turn_count)
            note['turns_ago'] = current_turn_count - created_at
            applicable_notes.append(note)

        # 同时检查 GLOBAL/ALL 的 notes（如果有的话）
        global_notes = notes_in_session.get('GLOBAL', []) + notes_in_session.get('ALL', [])
        for note in global_notes:
            valid_duration, duration = self._validate_note_duration(note.get('duration'))
            if not valid_duration:
                continue
            note['duration'] = duration
            created_at = note.get('created_at_turn', current_turn_count)
            note['turns_ago'] = current_turn_count - created_at
            applicable_notes.append(note)

        return applicable_notes

    def _generate_locate_info(self, agent_id: str, session: dict, workspace: str = 'roleplay', display_name: str = None) -> str:
        """
        生成Agent的定位信息，帮助其理解自己在对话中的位置。
        返回空字符串表示无需注入（如新会话无历史发言）。
        
        roleplay模式：找该Agent自己的上次发言，然后找之后第一条消息（任意role）。
        project模式：找上次任意AI发言，然后找之后第一条用户消息。
        查找时同时搜索llm_context和pinned_messages。
        """
        if display_name is None:
            display_name = agent_id
        llm_context = session.get('llm_context', [])
        if not llm_context:
            return ""
        
        if workspace == 'project':
            return self._generate_locate_info_project(agent_id, session, llm_context, display_name)
        else:
            return self._generate_locate_info_roleplay(agent_id, session, llm_context, display_name)

    def _generate_locate_info_roleplay(self, agent_id: str, session: dict, llm_context: list, display_name: str = None) -> str:
        """roleplay模式：找该Agent自己的上次发言，然后找之后第一条消息。"""
        if display_name is None:
            display_name = agent_id
        # 从后往前找该agent的上次发言
        last_pos = None
        for i in range(len(llm_context) - 1, -1, -1):
            msg = llm_context[i]
            if msg.get('role') == 'assistant' and msg.get('name') == agent_id:
                last_pos = i
                break
        
        if last_pos is None:
            return ""  # 新会话，没有历史发言
        
        last_msg = llm_context[last_pos]
        last_index = last_msg.get('index_id', '?')
        messages_ago = len(llm_context) - 1 - last_pos
        
        locate_parts = [f"[Position] Your last message was #{last_index} ({messages_ago} messages ago)."]
        
        # 收集所有候选的"下一条消息"
        candidates = self._collect_candidates(llm_context, last_pos, last_index, session)
        
        if candidates:
            next_msg = candidates[0][1]
            next_name = next_msg.get('name', 'Unknown')
            next_index = next_msg.get('index_id', '?')
            next_content = next_msg.get('content', '')
            content_match = re.match(r'^\[.*?\]:\s*(.*)', next_content)
            if content_match:
                next_content = content_match.group(1)
            next_preview = next_content[:80]
            locate_parts.append(f"Then message from {next_name} (#{next_index}): \"{next_preview}\"")
        else:
            # 找不到下一条消息，说明该Agent是最后一个发言者
            locate_parts.append("You are the last speaker. The system expects you to continue — say something new, do not repeat your last reply.")
        
        locate_parts.append(f"You are {display_name}. Stay in character.")
        
        return "".join(locate_parts)

    def _generate_locate_info_project(self, agent_id: str, session: dict, llm_context: list, display_name: str = None) -> str:
        """project模式：找上次任意AI发言，然后找之后第一条用户消息。"""
        if display_name is None:
            display_name = agent_id
        # 从后往前找任意assistant的最后发言
        last_ai_pos = None
        for i in range(len(llm_context) - 1, -1, -1):
            msg = llm_context[i]
            if msg.get('role') == 'assistant':
                last_ai_pos = i
                break
        
        if last_ai_pos is None:
            return ""  # 没有AI发言记录
        
        last_ai_msg = llm_context[last_ai_pos]
        last_ai_name = last_ai_msg.get('name', 'Unknown')
        # 查 display_name：agent 在对话中以 display_name 出现，不是 agent_id
        last_ai_display = self.current_session_agents.get(last_ai_name, {}).get('name', last_ai_name) if hasattr(self, 'current_session_agents') else last_ai_name
        last_ai_index = last_ai_msg.get('index_id', '?')
        messages_ago = len(llm_context) - 1 - last_ai_pos
        
        # 提取上次AI发言的内容预览
        last_ai_content = last_ai_msg.get('content', '')
        content_match = re.match(r'^\[.*?\]:\s*(.*)', last_ai_content)
        if content_match:
            last_ai_content = content_match.group(1)
        last_ai_preview = last_ai_content[:80]
        
        locate_parts = [
            f"[Position] Last AI message from {last_ai_display} (#{last_ai_index}, {messages_ago} messages ago): \"{last_ai_preview}\""
        ]
        
        # 收集候选消息，但只取第一条user消息
        candidates = self._collect_candidates(llm_context, last_ai_pos, last_ai_index, session)
        
        # 过滤：只保留user消息
        user_candidates = [(idx, msg, src) for idx, msg, src in candidates if msg.get('role') == 'user']
        
        if user_candidates:
            next_msg = user_candidates[0][1]
            next_name = next_msg.get('name', 'Unknown')
            next_index = next_msg.get('index_id', '?')
            next_content = next_msg.get('content', '')
            content_match = re.match(r'^\[.*?\]:\s*(.*)', next_content)
            if content_match:
                next_content = content_match.group(1)
            next_preview = next_content[:80]
            locate_parts.append(f"Then user input from {next_name} (#{next_index}): \"{next_preview}\"")
            if agent_id != last_ai_name:
                locate_parts.append(
                    f"The user's reply above may be addressed to {last_ai_display} instead of you. Distinguish carefully."
                )
        # 如果AI发言后用户还没发言，不注入之后的内容
        
        # 身份锚点：明确当前AI的身份
        if agent_id == last_ai_name:
            # 同一AI连续发言：不需要"不是X"的区分
            locate_parts.append(
                f"You are {display_name}. "
            )
        else:
            locate_parts.append(
                f"You are {display_name}, not {last_ai_display}. Build your reply on {last_ai_display}'s proposal and the user's latest feedback."
            )
        
        return "".join(locate_parts)

    def _collect_candidates(self, llm_context: list, last_pos: int, last_index, session: dict) -> list:
        """收集last_pos之后的所有候选消息（llm_context + pinned_messages），按index_id排序。"""
        candidates = []
        
        # 从llm_context中收集
        for i in range(last_pos + 1, len(llm_context)):
            msg = llm_context[i]
            idx = msg.get('index_id')
            if idx is not None:
                candidates.append((idx, msg, 'context'))
        
        # 从pinned_messages中收集
        pinned_messages = session.get('metadata', {}).get('pinned_messages', [])
        for msg in pinned_messages:
            idx = msg.get('index_id')
            if idx is not None and idx > last_index:
                candidates.append((idx, msg, 'pinned'))
        
        candidates.sort(key=lambda x: x[0])
        return candidates

    def _consume_note_duration(self, agent_id_being_called: str, session: dict, workspace: str):
        """
        消耗被调用角色的笔记的duration.
        """
        notes_in_session = session['metadata'].get('notes', {})
        if not notes_in_session: return
        
        changes_made = False
        
        # 遍历所有 agent 的 notes 列表
        for agent_id, note_list in notes_in_session.items():
            if not isinstance(note_list, list):
                continue
            original_count = len(note_list)
            # 消耗该 agent 自己的 notes（或被调用的 agent 的 notes）
            if agent_id == agent_id_being_called or agent_id in ['GLOBAL', 'ALL']:
                for note in note_list:
                    valid_duration, duration = self._validate_note_duration(note.get('duration'))
                    if not valid_duration:
                        note['duration'] = 0
                        continue
                    note['duration'] = duration - 1
                # 过滤掉 duration <= 0 的 notes
                notes_in_session[agent_id] = [note for note in note_list if note.get('duration', 1) > 0]
                if len(notes_in_session[agent_id]) != original_count:
                    changes_made = True
                    expired_count = original_count - len(notes_in_session[agent_id])
                    print(f"[Notes] 消耗并清理了 agent '{agent_id}' 的 {expired_count} 条 notes.")
        
        if changes_made:
            session['metadata']['notes'] = notes_in_session
            self._save_session_target(session, workspace)
            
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
        # 过滤掉 Markdown LaTeX 的 $ 符号，避免 TTS 朗读它们
        clean_text = text.replace('$', '')
        fragments = segment_text_into_id_tagged_fragments(clean_text)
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
            # 在途任务 ground truth：前端切换 session 时据此重建运行指示和 stop 按钮状态
            'active_session_ids': [sid for sid, n in self.session_activity.items() if n > 0],
            'initial_states': {
                'auto_reply_enabled': self.auto_reply_enabled,
                'interaction_mode_enabled': self.interaction_mode == 'chat',
                'tool_auto_recall_enabled': self.tool_auto_recall,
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

        # 附加 apply_backups 列表（仅 project 模式）
        if self.active_workspace == 'project' and self.current_session_path:
            try:
                session_full_path = Path(self.session_manager._get_full_path(self.current_session_path)).resolve()
                ai_hub_index = session_full_path.parts.index('.ai_hub')
                project_root = str(Path(*session_full_path.parts[:ai_hub_index]))
                entries = self.session_manager.get_apply_history(project_root)
                sync_data['apply_backups'] = [
                    {'message_id': e['message_id'], 'session_id': e['session_id']}
                    for e in entries
                ]
            except (ValueError, Exception) as e:
                print(f"[Conductor] 获取 apply_backups 失败: {e}")
                sync_data['apply_backups'] = []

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
                    "model": "",
                    "temperature": 0.5,
                    "max_tokens": 8000
                },
                "director": {
                    "invocation_interval": 0,
                    "model": ""
                },
                "audio": {
                    "global_volume": 0.8,
                    "global_playback_rate": 1.0,
                    "silero_sensitivity": 0.5,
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
            
        # 确保 audio 设置中存在 silero_sensitivity 默认值
        audio_settings = self.global_settings.setdefault('audio', {})
        audio_settings.setdefault('silero_sensitivity', 0.5)

        # 确保 clean_code_blocks_on_inject 默认值存在
        self.global_settings.setdefault('clean_code_blocks_on_inject', False)

        # MCP server 定义（per-agent 通过 agent.json 的 mcp_servers 字段引用）
        # 只有 agent.json 中配置了 mcp_servers 的 agent（如 web_debugger）才会在工具调用时触发连接。
        # 其他 agent 的工具调用不会启动任何 MCP server — 懒启动是 per-agent 粒度的。
        self.global_settings.setdefault('mcp_servers', {})

        # Agent 调用策略集中在 profile 注册表；旧 settings 自动获得独立默认副本。
        self.global_settings.setdefault('llm_profiles', get_default_llm_profiles())

        # summarizer_priority 迁移：setdefault 只在整个 llm_profiles 键缺失时生效，
        # 老 settings 里已有的 profile 不会自动获得新字段。这里做 fill-missing：
        # 同名默认 profile 存在的拷贝其默认优先级；用户自建 profile 保持缺失（= unranked）。
        default_profiles = get_default_llm_profiles()
        for profile_name, profile in self.global_settings['llm_profiles'].items():
            if not isinstance(profile, dict):
                continue
            if 'summarizer_priority' not in profile and profile_name in default_profiles:
                profile['summarizer_priority'] = default_profiles[profile_name].get('summarizer_priority', 0)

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
        deleted_msg = chat_history[message_index]
        chat_history[message_index] = None

        # --- 检查是否是 Context Manifest 注入消息，触发三端清理 ---
        if deleted_msg and deleted_msg.get('is_context_snapshot'):
            print(f"[Conductor-Delete] 检测到 Context Manifest 注入消息被删除，执行三端清理.")
            self._clear_context_manifest()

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

    def revert_to_message(self, message_index: int):
        """
        截断会话到指定索引（含），删除之后的所有消息。
        - chat_history 截断到 [0..message_index]
        - llm_context 只保留 index_id <= message_index 的条目
        - 如果 last_summarized_index > message_index，重置为 message_index
        - 清理 pinned_messages 中超出范围的条目
        - 保存后通过 force_sync_state 全量刷新
        """
        if not self.current_session:
            return

        chat_history = self.current_session.get('chat_history', [])
        if not (0 <= message_index < len(chat_history)):
            print(f"[Conductor] Revert 失败: 索引 {message_index} 无效 (chat_history 长度 {len(chat_history)}).")
            return

        print(f"[Conductor] Reverting chat history to index {message_index}. "
              f"Truncating {len(chat_history) - message_index - 1} messages.")

        # 1. 截断 chat_history
        self.current_session['chat_history'] = chat_history[:message_index + 1]

        # 2. 重建 llm_context
        llm_context = self.current_session.get('llm_context', [])
        self.current_session['llm_context'] = [
            msg for msg in llm_context if msg.get('index_id', -1) <= message_index
        ]

        # 3. 重置 last_summarized_index
        metadata = self.current_session.setdefault('metadata', {})
        if metadata.get('last_summarized_index', -1) > message_index:
            print(f"[Conductor] Revert: 重置 last_summarized_index 从 "
                  f"{metadata['last_summarized_index']} 到 {message_index}.")
            metadata['last_summarized_index'] = message_index

        # 4. 清理 pinned_messages 中超出范围的条目
        pinned = metadata.get('pinned_messages', [])
        old_count = len(pinned)
        metadata['pinned_messages'] = [msg for msg in pinned if msg.get('index_id', -1) <= message_index]
        if len(metadata['pinned_messages']) < old_count:
            print(f"[Conductor] Revert: 清理了 {old_count - len(metadata['pinned_messages'])} 条超出范围的钉住消息.")

        # 5. 保存 + 全量刷新
        self.save_current_session()
        sync_data = self.get_atomic_sync_data()
        self.socketio.emit('force_sync_state', sync_data)
        
    def pin_message(self, message_index: int):
        """[v3] Deferred pin: 仍在llm_context中的消息标记等待总结后物化（缓存安全）。
        已被prune的旧消息立即加入pinned_messages（已不在对话流中，无缓存损失）。"""
        if not self.current_session: return

        # 1. 在 chat_history 中验证消息存在性
        chat_history = self.current_session.get('chat_history', [])
        if not (0 <= message_index < len(chat_history) and chat_history[message_index] is not None):
            print(f"[Conductor-Pin] 钉住失败:索引 {message_index} 无效或消息已被删除.")
            return

        message_from_history = chat_history[message_index]
        index_id = message_from_history.get('index_id')

        # 2. 检查是否已在 pinned_messages 中
        pinned_messages = self.current_session['metadata'].get('pinned_messages', [])
        if any(msg.get('index_id') == index_id for msg in pinned_messages):
            print(f"[Conductor-Pin] 消息 {index_id} 已被钉住,无需操作.")
            return

        # 3. 检查是否已在等待钉住队列
        metadata = self.current_session['metadata']
        pending = metadata.get('pending_pinned_index_ids', [])
        if index_id in pending:
            print(f"[Conductor-Pin] 消息 {index_id} 已在等待钉住队列中.")
            return

        # 4. 判断消息是否仍在 llm_context 中
        llm_context = self.current_session.get('llm_context', [])
        in_llm = any(msg.get('index_id') == index_id for msg in llm_context)

        if in_llm:
            # 仍在对话流中 → 延迟钉住，缓存完好
            if 'pending_pinned_index_ids' not in metadata:
                metadata['pending_pinned_index_ids'] = []
            metadata['pending_pinned_index_ids'].append(index_id)
            print(f"[Conductor-Pin] 消息 {index_id} 已加入等待钉住队列 (pending, in llm_context).")
            self.save_current_session()
            self.socketio.emit('message_state_updated', {'index_id': index_id, 'is_pending_pin': True})
        else:
            # 已被 prune → 立即物化，无缓存损失
            llm_formatted_message = None
            if message_from_history.get('role') == 'user':
                llm_formatted_message = {
                    "role": "user", "name": "User",
                    "content": f"[User]: {message_from_history['content']}",
                    "index_id": index_id
                }
            elif message_from_history.get('role') == 'assistant':
                agent_id = message_from_history['agent_id']
                agent_json = self.current_session_agents.get(agent_id)
                agent_name = agent_json.get('display_name', agent_id) if agent_json else agent_id
                llm_formatted_message = {
                    "role": "assistant", "name": agent_id,
                    "content": f"[{agent_name}]: {message_from_history['content']}",
                    "index_id": index_id
                }
            elif message_from_history.get('role') == 'tool':
                # 重建 llm_context 中的格式 [Tool Result — N chars]\n{content}
                char_count = message_from_history.get('tool_info', {}).get('char_count', len(message_from_history.get('content', '')))
                llm_formatted_message = {
                    "role": "user", "name": "System",
                    "content": f"[Tool Result — {char_count:,} chars]\n{message_from_history['content']}",
                    "index_id": index_id
                }
            if llm_formatted_message:
                pinned_messages.append(llm_formatted_message)
                metadata['pinned_messages'] = pinned_messages
                print(f"[Conductor-Pin] 消息 {index_id} 已不在 llm_context 中，直接加入 pinned_messages.")
                self.save_current_session()
                self.socketio.emit('message_state_updated', {'index_id': index_id, 'is_pinned': True})


    def unpin_message(self, message_index: int):
        """[v3] 取消钉住。通过 chat_history 获取 index_id 后再比对 pending/pinned。
        pending 队列直接移除；pinned_messages 中直接删除不塞回 llm_context
        (消息已被总结过，内容已在总结中，塞回 llm_context 是冗余操作)。"""
        if not self.current_session: return

        # 0. 从 chat_history 获取永久 index_id
        chat_history = self.current_session.get('chat_history', [])
        if not (0 <= message_index < len(chat_history) and chat_history[message_index] is not None):
            print(f"[Conductor-Pin] 取消钉住失败:索引 {message_index} 无效或消息已被删除.")
            return
        index_id = chat_history[message_index].get('index_id')

        metadata = self.current_session['metadata']

        # 1. 检查是否在等待钉住队列中
        pending = metadata.get('pending_pinned_index_ids', [])
        if index_id in pending:
            pending.remove(index_id)
            metadata['pending_pinned_index_ids'] = pending
            print(f"[Conductor-Pin] 消息 {index_id} 已从等待钉住队列中移除.")
            self.save_current_session()
            self.socketio.emit('message_state_updated', {'index_id': index_id, 'is_pending_pin': False})
            return

        # 2. 检查是否在 pinned_messages 中
        pinned_messages = metadata.get('pinned_messages', [])
        message_to_unpin = None
        for msg in pinned_messages:
            if msg.get('index_id') == index_id:
                message_to_unpin = msg
                break

        if not message_to_unpin:
            print(f"[Conductor-Pin] 取消钉住失败:在等待队列和已钉住列表中均未找到消息 {index_id}.")
            return

        # 3. 从 pinned_messages 中直接删除 — 不塞回 llm_context
        #    消息内容已被总结器捕获在会话总结中，无需回到主对话流
        metadata['pinned_messages'] = [
            msg for msg in pinned_messages if msg.get('index_id') != index_id
        ]
        print(f"[Conductor-Pin] 消息 {index_id} 已从 pinned_messages 中移除.")

        self.save_current_session()
        self.socketio.emit('message_state_updated', {'index_id': index_id, 'is_pinned': False})
            
            
    def edit_message(self, message_index: int, new_content: str, new_role: str = None):
        """根据永久索引ID编辑一条消息,可同时修改用户角色名."""
        if not self.current_session: return

        # 1. 更新 chat_history
        chat_history = self.current_session.get('chat_history', [])
        if not (0 <= message_index < len(chat_history) and chat_history[message_index] is not None):
            print(f"[Conductor-Edit] 编辑失败:索引 {message_index} 无效或消息已被删除.")
            return
        
        target_message_ui = chat_history[message_index]
        print(f"[Conductor-Edit] 正在更新 chat_history 中索引为 {message_index} 的消息.")
        target_message_ui['content'] = new_content
        if new_role and target_message_ui.get('role') == 'user':
            target_message_ui['sender_id'] = new_role

        # 2. 更新 llm_context
        llm_context = self.current_session.get('llm_context', [])
        message_found_in_llm_context = False
        for msg in llm_context:
            if msg.get('index_id') == message_index:
                # 重建 content 字段
                if msg.get('role') == 'user':
                    # 使用新的角色名或原有名称
                    role_name = new_role if new_role else msg.get('name', 'User')
                    msg['name'] = role_name
                    msg['content'] = f"[{role_name}]: {new_content}"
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
                # 重建 content — pinned 条目不再需要 per-message <pinned_messages> wrapper
                if msg.get('role') == 'user':
                    role_name = new_role if new_role else msg.get('name', 'User')
                    msg['name'] = role_name
                    msg['content'] = f"[{role_name}]: {new_content}"
                elif msg.get('role') == 'assistant':
                    agent_id = msg.get('name')
                    agent_json = self.current_session_agents.get(agent_id)
                    agent_name = agent_json.get('display_name', agent_id) if agent_json else agent_id
                    msg['content'] = f"[{agent_name}]: {new_content}"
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
        

    def _assemble_agent_package(self, agent_id: str, agents_cache: dict = None) -> dict | None:
        """
        [v2 修正] 实时组装一个 Agent 的完整上下文包.
        现在它不仅查找户籍,还会确保缓存被原子化地更新.
        传入 agents_cache 时使用指定缓存而非中央缓存 self.current_session_agents
        （后台路径为非当前 session 组装时使用，避免污染前台 session 的 agent 缓存），
        查到的户籍同样写回传入的 cache。
        """
        cache = self.current_session_agents if agents_cache is None else agents_cache

        # 1. 尝试从缓存获取
        agent_full_data = cache.get(agent_id)

        # 2. 如果缓存中没有,或者缓存的是不完整的旧数据,则执行"户籍查询与登记"
        if not agent_full_data or 'config' not in agent_full_data:
            print(f"[Conductor-Package] Agent '{agent_id}' 不在或不完整于会话缓存中.执行全局查找")
            all_agents_map = {agent['id']: agent for agent in self.session_manager.get_agent_list()}
            agent_full_data = all_agents_map.get(agent_id)
            
            if not agent_full_data:
                print(f"[Conductor] [FATAL] 全局查找后仍然找不到 agent_id '{agent_id}'.")
                self.socketio.emit('system_error', {'message': f"Agent '{agent_id}' definition not found."})
                return None
            
            # [关键修复] 将查到的完整户籍信息,登记到缓存中
            print(f"[Conductor-Package] 已找到并更新 Agent '{agent_id}' 的缓存.")
            cache[agent_id] = agent_full_data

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
        """[新方法] 在指定路径下创建新文件夹.
        
        parent_path 来自前端树节点。若为项目根节点（.ai_hub/），追加 sessions/ 层；
        若为子文件夹节点，路径已在 sessions/ 内，直接使用。
        """
        if os.path.basename(os.path.normpath(parent_path)) == '.ai_hub':
            sessions_parent = os.path.join(parent_path, 'sessions')
        else:
            sessions_parent = parent_path
        new_folder_path = os.path.join(sessions_parent, folder_name)
        success = self.session_manager.create_folder(new_folder_path)
        if success:
            self._trigger_workspace_refresh()
        else:
            self.socketio.emit('system_error', {'message': f"在 '{parent_path}' 下创建文件夹 '{folder_name}' 失败."})


    def create_session_in_path(self, dir_path: str, workflow_id: str):
        """[新方法] 在指定目录下创建新会话.
        
        dir_path 来自前端树节点。若为项目根节点（.ai_hub/），追加 sessions/ 层；
        若为子文件夹节点，路径已在 sessions/ 内，直接使用。
        """
        if os.path.basename(os.path.normpath(dir_path)) == '.ai_hub':
            sessions_dir = os.path.join(dir_path, 'sessions')
        else:
            sessions_dir = dir_path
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
                target_dir_path=sessions_dir
            )
            
            if new_session_data:
                # [v6.3] 从同目录下最新的 sibling session 继承 LOD 设置
                self._inherit_lod_from_sibling_session(new_session_data, sessions_dir)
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
        # 切换工作空间时同样需要重置所有瞬态开关
        self.auto_reply_enabled = False
        self.interaction_mode = 'dictation'
        self.tool_auto_recall = True

        if self.active_workspace == workspace_id:
            print(f"[Conductor] Workspace is already '{workspace_id}'. No action taken.")
            return

        print(f"[Conductor] Switching workspace from '{self.active_workspace}' to '{workspace_id}'")
        self.active_workspace = workspace_id
        if hasattr(self, 'memory_compressor'):
            self.memory_compressor.workspace = workspace_id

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
            # 计算衰减：仅针对合格角色计算其在 N-1 窗口内的出现次数
            k = recent_ids.count(aid)
            decay = max(0.0, 1.0 - (k * decay_factor))
            
            candidates.append(aid)
            final_weights.append(bw * decay)

        # --- 最后发言者硬排除：如果最后一条消息是某个合格角色说的，且之后没有 user 消息，则排除该角色 ---
        last_msg = self.current_session['llm_context'][-1] if self.current_session['llm_context'] else None
        last_speaker_excluded = None
        if last_msg and last_msg.get('role') == 'assistant':
            last_speaker_name = last_msg.get('name')
            if last_speaker_name in candidates:
                idx = candidates.index(last_speaker_name)
                last_speaker_excluded = candidates.pop(idx)
                final_weights.pop(idx)
                # 如果排除后没有候选人了，把被排除的人加回来（避免系统卡死）
                if not candidates:
                    candidates.append(last_speaker_excluded)
                    final_weights.append(0.01)  # 给一个极小的权重，但至少系统不会崩溃
                    last_speaker_excluded = None

        import random
        # 如果合格角色全部被衰减为 0（例如轮流完了一圈），则在合格角色中平权随机
        if not candidates or sum(final_weights) <= 0:
            selected_id = random.choice(eligible_agents)
            debug_info = {aid: "Fallback (Equal among Eligible)" for aid in eligible_agents}
        else:
            selected_id = random.choices(candidates, weights=final_weights, k=1)[0]
            debug_info = dict(zip(candidates, [round(w, 2) for w in final_weights]))
        
        if last_speaker_excluded:
            debug_info[f"{last_speaker_excluded} (excluded: last speaker)"] = 0
        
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

    def export_invoke_context(self, agent_id: str, expected_session_id: str = None) -> dict:
        """
        导出"如果此刻调用该 agent"会发送的完整上下文，渲染为可读纯文本。
        供前端 Copy Invoke Context 功能使用（main.py: get_invoke_context）。

        复用 _assemble_agent_package + _assemble_context 的真实组装路径，保证导出与真实调用一致；
        不触发 LLM 调用，不消耗 note duration（消耗发生在 _dispatch_dialogue_task，不在 _assemble_context）。
        注意：对从未发言过的 agent，_assemble_context 会在内存中初始化其 agent_data 条目
        （与首次真实调用的行为一致），但不落盘。

        expected_session_id: 前端发起请求时的 session id。导出服务的是前台剪贴板，
        若请求途中用户切换了 session，组装结果将属于错误的 session，此时拒绝并返回 error。
        """
        if not self.current_session:
            return {'content': None, 'error': 'no_active_session'}
        if expected_session_id and self.current_session.get('session_id') != expected_session_id:
            return {'content': None, 'error': 'session_switched'}
        agent_package = self._assemble_agent_package(agent_id, agents_cache=self.current_session_agents)
        if not agent_package:
            return {'content': None, 'error': 'agent_not_found'}
        try:
            final_context, llm_config = self._assemble_context(agent_package, self.current_session, self.active_workspace)
        except Exception as e:
            print(f"[Conductor-Export] ERROR assembling invoke context for '{agent_id}': {e}")
            return {'content': None, 'error': f'assemble_failed: {e}'}
        return {
            'content': render_invoke_context_text(final_context, agent_package, llm_config, self.current_session),
            'error': None,
        }

    def get_agent_notes(self, agent_id: str) -> list:
        """
        返回指定 agent 的所有当前有效 notes。
        """
        if not self.current_session:
            return []
        notes_dict = self.current_session['metadata'].get('notes', {})
        return notes_dict.get(agent_id, [])

    def upsert_note(self, agent_id: str, note_data: dict, note_id: str = None, index: int = None) -> list:
        """
        添加或更新一条 note。
        如果有 note_id 则通过id更新已有 note，否则新增。
        note_data 应包含: title(必填), from, instruction, duration
        title必填，空就算空
        """
        if not self.current_session:
            return []
        
        notes_dict = self.current_session['metadata'].setdefault('notes', {})
        agent_notes = notes_dict.setdefault(agent_id, [])
        current_turn = self.current_session['metadata'].get('turn_count', 0)
        
        # 生成或使用提供的note_id
        if note_id:
            # 通过note_id更新现有note
            for i, note in enumerate(agent_notes):
                if note.get('id') == note_id:
                    note_obj = {
                        'id': note_id,
                        'title': note_data.get('title', ''),
                        'from': note_data.get('from', note.get('from', 'user')),
                        'instruction': note_data.get('instruction', note.get('instruction', '')),
                        'duration': int(note_data.get('duration', note.get('duration', 3))),
                        'created_at_turn': note.get('created_at_turn', current_turn)
                    }
                    agent_notes[i] = note_obj
                    self.save_current_session()
                    return agent_notes
            # 如果没找到note_id，则作为新note添加
        
        # 新增note
        note_obj = {
            'id': str(uuid.uuid4())[:8],  # 8位短uuid
            'title': note_data.get('title', ''),
            'from': note_data.get('from', 'user'),
            'instruction': note_data.get('instruction', ''),
            'duration': int(note_data.get('duration', 3)),
            'created_at_turn': current_turn
        }
        
        # 兼容旧的index参数
        if index is not None and 0 <= index < len(agent_notes):
            note_obj['created_at_turn'] = agent_notes[index].get('created_at_turn', current_turn)
            note_obj['id'] = agent_notes[index].get('id', note_obj['id'])  # 保留原id
            agent_notes[index] = note_obj
        else:
            agent_notes.append(note_obj)
        
        self.save_current_session()
        return agent_notes

    def delete_note(self, agent_id: str, note_id: str = None, index: int = None) -> list:
        """
        删除指定 agent 的 notes 列表中指定 id 的 note。
        支持通过note_id删除（优先），也兼容通过index删除。
        """
        if not self.current_session:
            return []
        
        notes_dict = self.current_session['metadata'].get('notes', {})
        agent_notes = notes_dict.get(agent_id, [])
        
        # 优先通过note_id删除
        if note_id:
            agent_notes = [note for note in agent_notes if note.get('id') != note_id]
            notes_dict[agent_id] = agent_notes
            self.save_current_session()
        # 兼容旧的index参数
        elif index is not None and 0 <= index < len(agent_notes):
            agent_notes.pop(index)
            notes_dict[agent_id] = agent_notes
            self.save_current_session()
        
        return agent_notes

    def update_private_state(self, agent_id: str, private_state: str, session_id: str = None, workspace: str = None, path: str = None):
        """
        手动更新指定 agent 的 private state。

        优先按 session_id/path 定位目标会话。该路径可让前台编辑不依赖
        全局 current_session，即使后台仍有其他 session 在写。
        """
        if not agent_id:
            return

        target_workspace = workspace or self.active_workspace

        if not session_id:
            if not self.current_session:
                return
            target_session = self.current_session
        else:
            try:
                target_session, target_workspace = self._resolve_target_session({
                    'session_id': session_id,
                    'workspace': target_workspace,
                    'path': path,
                })
            except ValueError as e:
                self.socketio.emit('notification', {'message': str(e)})
                return

        if not target_session:
            self.socketio.emit('notification', {'message': 'Private state update failed: target session not found.'})
            return

        target_session_id = target_session['session_id']
        lock = self._get_session_lock(target_session_id)
        with lock:
            agent_data = target_session['metadata'].get('agent_data', {})
            if agent_id not in agent_data:
                self.socketio.emit('notification', {'message': f'Agent {agent_id} not found in session.'})
                return

            agent_data[agent_id]['private_state'] = private_state
            self._save_session_target(target_session, target_workspace)

            self.socketio.emit('private_state_changed', {
                'session_id': target_session_id,
                'agent_id': agent_id,
                'private_state': private_state,
            })
            self.socketio.emit('notification', {'message': f'Private state updated for agent.'})
            
    def _parse_lod_from_content(self, content: str) -> list | None:
        """委托给共享实现。保留方法签名以兼容内部调用点。"""
        return parse_lod_from_content(content)

    def _calculate_parent_lod_info(self, session_path_str: str) -> dict:
        """
        [v4 Fix] 封装了计算父级LOD信息的逻辑,现在能同时处理内部(相对)和外部(绝对)路径,并正确显示顶级项目名.
        [v6.3 Fix] 当 Front Matter 中没有 lod_map 时,自动从内容中的 [LOD:X] 标记解析.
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
                if summary_data:
                    metadata = summary_data.get('metadata') or {}
                    lod_map = metadata.get('lod_map')
                    # [v6.3 Fix] Front Matter 没有 lod_map 时,从内容中解析 [LOD:X] 标记
                    if not lod_map and summary_data.get('content'):
                        lod_map = self._parse_lod_from_content(summary_data['content'])
                    if lod_map:
                        # [BUG FIX] 如果当前文件夹是 .ai_hub,就用它爹的名字
                        display_name = current_path.name
                        if display_name == '.ai_hub':
                            display_name = current_path.parent.name

                        # 为每个 LOD level 计算内容长度，供前端展示注入量
                        content_body = summary_data.get('content', '')
                        for entry in lod_map:
                            lod_id = entry['id']
                            lod_pattern = re.compile(
                                rf"##\s*\[LOD:{lod_id}\](.*?)(?=(##\s*\[LOD:|\Z))",
                                re.DOTALL | re.IGNORECASE
                            )
                            lod_match = lod_pattern.search(content_body)
                            entry['char_count'] = len(lod_match.group(1).strip()) if lod_match else 0

                        parent_lod_info[path_key] = {
                            "name": display_name,
                            "lod_map": lod_map
                        }
                current_path = current_path.parent
        except Exception as e:
            print(f"[Conductor-LOD] Error calculating parent LOD info for '{session_path_str}': {e}")
        
        return parent_lod_info

    def _inherit_lod_from_sibling_session(self, new_session_data: dict, dir_path: str):
        """
        [v6.3] 新建 session 时,从同目录下最新的其他 session 继承 parent_lod_selections 设置.
        这样新 session 默认使用和同分支最近会话一致的 LOD 注入,而不是硬编码的 LOD1.
        """
        dir_full = Path(self.session_manager._get_full_path(dir_path)).resolve()
        if not dir_full.is_dir():
            return

        newest_session = None
        newest_time = ""

        for entry in dir_full.iterdir():
            if not entry.name.endswith('.json') or not entry.is_file():
                continue
            try:
                with open(entry, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                mod_time = data.get('modified_at', '')
                if mod_time and mod_time > newest_time:
                    newest_time = mod_time
                    newest_session = data
            except Exception:
                continue

        if newest_session:
            lod_selections = newest_session.get('settings', {}).get('context_injection', {}).get('parent_lod_selections', {})
            if lod_selections:
                new_session_data['settings'].setdefault('context_injection', {})['parent_lod_selections'] = lod_selections.copy()
                print(f"[Conductor-LOD] 从同级 session '{newest_session.get('title', 'untitled')}' 继承了 LOD 设置")

    def force_summarize_session(self):
        """手动强制触发一次记忆压缩,委托给 MemoryCompressor."""
        self.memory_compressor.force_summarize(self.current_session, self.current_session_settings,
                                               dict(self.current_session_agents), self.active_workspace)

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

        # 4. 重置计数器与 notes
        self.current_session['metadata']['turn_count'] = 0
        self.current_session['metadata']['notes'] = {}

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

        
    def handle_branch_conversation(self, data: dict):
        """
        处理前端发来的分支会话请求。
        """
        session_id = data.get('session_id')
        message_index = data.get('message_index')
        if not session_id or message_index is None:
            self.socketio.emit('system_error', {'message': 'Branch failed: missing session_id or message_index.'})
            return

        if not self.current_session or self.current_session.get('session_id') != session_id:
            self.socketio.emit('system_error', {'message': 'Branch failed: session mismatch.'})
            return

        source_path = self.current_session.get('path')
        if not source_path:
            self.socketio.emit('system_error', {'message': 'Branch failed: source session has no path.'})
            return

        try:
            new_session_data = self.session_manager.create_branch_session(
                session_id, message_index, self.active_workspace, source_path=source_path
            )
            if new_session_data:
                self.load_session(new_session_data.get('session_id'), path=new_session_data.get('path'))
            else:
                self.socketio.emit('system_error', {'message': 'Branch failed: could not create new session.'})
        except Exception as e:
            print(f"[Conductor] Branch failed: {e}")
            self.socketio.emit('system_error', {'message': f'Branch failed: {e}'})

    def handle_fork_session(self, data: dict):
        """
        处理前端发来的 Fork 会话请求。
        完整复制当前会话到同一目录，生成独立的副本。
        """
        session_id = data.get('session_id')
        if not session_id:
            self.socketio.emit('system_error', {'message': 'Fork failed: missing session_id.'})
            return

        source_path = None
        if self.current_session and self.current_session.get('session_id') == session_id:
            source_path = self.current_session.get('path')

        try:
            new_session_data = self.session_manager.fork_session(
                session_id, self.active_workspace, source_path=source_path
            )
            if new_session_data:
                # 刷新工作区列表
                self._trigger_workspace_refresh()
                self.socketio.emit('notification', {
                    'message': f"Forked as '{new_session_data.get('title')}'"
                })
            else:
                self.socketio.emit('system_error', {'message': 'Fork failed: could not create new session.'})
        except Exception as e:
            print(f"[Conductor] Fork failed: {e}")
            self.socketio.emit('system_error', {'message': f'Fork failed: {e}'})


    def handle_ai_advice_request(self, agent_id: str, user_draft: str):
        """
        处理前端发来的 AI Advice 请求。
        组装 context，调用后台 LLM，返回建议的 note 内容。
        """
        if not self.current_session:
            return
        
        # 获取 director model
        director_settings = self.current_session_settings.get('director', {})
        raw_advice_model = director_settings.get('model', '')
        advice_model_key = resolve_model_key(raw_advice_model)
        advice_model_id = get_model_id_from_key(advice_model_key)
        
        # 获取最近聊天记录
        recent_history = self.current_session['llm_context'][-20:]
        history_str = "\n".join([f"{msg.get('name', 'unknown')}: {msg.get('content', '')}" for msg in recent_history])
        
        # 获取当前 agent 的 private state
        agent_data = self.current_session['metadata']['agent_data'].get(agent_id, {})
        private_state = agent_data.get('private_state', '')
        if isinstance(private_state, dict):
            private_state_str = json.dumps(private_state, ensure_ascii=False, indent=2)
        else:
            private_state_str = str(private_state) if private_state else '(empty)'
        
        # 获取 agent 的 prompt 内容，供 AI advisor 参考
        agent_package = self._assemble_agent_package(agent_id)
        agent_persona = agent_package.get('persona_prompt_content', '') if agent_package else ''
        agent_role = agent_package.get('role_prompt_content', '') if agent_package else ''
        agent_schema = agent_package.get('schema_prompt_content', '') if agent_package else ''
        
        # 格式化 prompt
        try:
            final_prompt = robust_format_prompt(
                'prompts/ai_advice/note_advice.txt',
                {
                    'recent_chat_history': history_str,
                    'agent_private_state': private_state_str,
                    'user_draft': user_draft,
                    'agent_persona_prompt': agent_persona,
                    'agent_role_prompt': agent_role,
                    'agent_schema_prompt': agent_schema
                }
            )
        except Exception as e:
            print(f"[AI Advice] Prompt formatting failed: {e}")
            self.socketio.emit('ai_advice_result', {'suggested_note': f'Error preparing advice: {e}'})
            return
        
        task_context = [{"role": "user", "content": final_prompt}]
        
        advice_task = {
            'task_type': 'advice_analysis',
            'context': task_context,
            'model_key': advice_model_key,
            'model': advice_model_id,
            'agent_id': agent_id,
            'session_id': self.current_session['session_id']
        }
        
        self.conductor_to_background_llm_queue.put(advice_task)
        print(f"[AI Advice] Dispatched advice task for agent '{agent_id}' (key: {advice_model_key}, model: {advice_model_id}).")

    def handle_advice_result(self, result: dict):
        """处理 AI Advice 的返回结果，解析并推送给前端。"""
        response_text = result.get('content', '')
        
        # 调用 _parse_llm_output 以写入原始响应日志（日志写入在解析器内部完成）
        _ = self._parse_llm_output(response_text, task_label="ai_advice")
        
        # 直接从响应中提取 JSON 块，不依赖 legacy JSON 检测
        # 因为 advice 的 JSON 结构 {analysis, suggested_note} 不包含系统键
        suggested_note = ''
        try:
            json_block_match = re.search(r'```json\n(.*?)\n```', response_text, re.DOTALL)
            if json_block_match:
                advice_json = json.loads(json_block_match.group(1).strip())
                suggested_note = advice_json.get('suggested_note', '')
            else:
                # 尝试直接解析整个响应
                advice_json = json.loads(response_text.strip())
                suggested_note = advice_json.get('suggested_note', '')
        except (json.JSONDecodeError, AttributeError) as e:
            print(f"[AI Advice] JSON parse error: {e}")
        
        if suggested_note:
            self.socketio.emit('ai_advice_result', {'suggested_note': suggested_note})
            print(f"[AI Advice] Result emitted, note length: {len(suggested_note)}")
        else:
            self.socketio.emit('ai_advice_result', {'suggested_note': 'Failed to parse AI advice response.'})
            print("[AI Advice] Failed to parse response JSON.")

    def handle_inpiration_result(self, result: dict):
        """处理 Inspiration 的返回结果，解析 JSON 并打包返回前端。"""
        inspiration_id = result.get('inspiration_id')
        response_text = result.get('content', '')

        # 记录 raw response 日志
        _ = self._parse_llm_output(response_text, task_label="log_inpiration")
        print(f"[LogInspiration] Response length: {len(response_text)} chars", flush=True)
        print(f"[LogInspiration] Response preview: {response_text[:500]}...", flush=True)

        if not hasattr(self, '_pending_inspirations'):
            return

        pending = self._pending_inspirations.pop(inspiration_id, None)
        if not pending:
            print(f"[LogInspiration] No pending data for id: {inspiration_id}")
            return

        # 解析 LLM 返回的 JSON
        parsed_json = None
        error_msg = None
        try:
            # 策略1: 从 【回答】 后面提取 JSON
            answer_match = re.search(r'【回答】\s*\n\s*(\{.*\})', response_text, re.DOTALL)
            if answer_match:
                json_str = answer_match.group(1).strip()
                parsed_json = json.loads(json_str)
            else:
                # 策略2: 从 SPEECH 标签中提取
                speech_match = re.search(r'<<<SPEECH>>>\s*```json\s*\n(.*?)\n\s*```\s*<<</SPEECH>>>', response_text, re.DOTALL)
                if speech_match:
                    json_str = speech_match.group(1).strip()
                    parsed_json = json.loads(json_str)
                else:
                    # 策略3: 找最后一个 ```json 块（通常是最终输出）
                    json_blocks = list(re.finditer(r'```json\s*\n(.*?)\n\s*```', response_text, re.DOTALL))
                    if json_blocks:
                        json_str = json_blocks[-1].group(1).strip()
                        parsed_json = json.loads(json_str)
                    else:
                        # 策略4: 找第一个 { 到最后一个 } 之间的内容
                        first_brace = response_text.find('{')
                        last_brace = response_text.rfind('}')
                        if first_brace != -1 and last_brace != -1 and last_brace > first_brace:
                            json_str = response_text[first_brace:last_brace+1]
                            parsed_json = json.loads(json_str)
        except (json.JSONDecodeError, AttributeError) as e:
            error_msg = str(e)
            print(f"[LogInspiration] JSON parse error: {e}")

        # 构建 inspiration pack
        pack = {
            'inspiration_id': inspiration_id,
            'selected_text': pending['selected_text'],
            'user_comment': pending['user_comment'],
            'context_messages': pending['context_messages'],
            'agent_name': pending['agent_name'],
            'timestamp': pending['timestamp'],
            'raw_response': response_text,
        }

        if parsed_json:
            pack['parsed'] = parsed_json
            pack['success'] = True
            print(f"[LogInspiration] JSON parsed successfully: {list(parsed_json.keys())}", flush=True)
        else:
            pack['parsed'] = None
            pack['success'] = False
            pack['error'] = error_msg or 'Failed to parse JSON from LLM response'
            print(f"[LogInspiration] JSON parse failed: {error_msg}", flush=True)
            # 打印响应中可能的 JSON 片段
            if '{' in response_text and '}' in response_text:
                first_brace = response_text.find('{')
                last_brace = response_text.rfind('}')
                print(f"[LogInspiration] Potential JSON: {response_text[first_brace:last_brace+1][:200]}...", flush=True)

        # 推送到前端
        self.socketio.emit('inspiration_result', pack)
        print(f"[LogInspiration] Pack built and emitted (id: {inspiration_id}, success: {pack['success']})")

    def handle_director_result(self, result: dict, target_session: dict, target_workspace: str):
        """处理导演分析结果,使用统一解析器并记录日志.
        target_session/target_workspace 由 _resolve_target_session 保证正确，不再自行校验。
        """
        response_text = result.get('content', '')
        current_turn_count = target_session['metadata'].get('turn_count', 0)
        invocation_interval = target_session.get('settings', {}).get('director', {}).get('invocation_interval', 1)

        # 使用统一解析器,并打上 director 标签
        parsed_data = self._parse_llm_output(response_text, task_label="director")
        clapperboard = parsed_data.get("metadata_json")

        if clapperboard:
            try:
                notes = clapperboard.get("directorial_notes", [])
                
                # 按 target_agent_id 分组写入 notes 字典
                notes_dict = target_session['metadata'].setdefault('notes', {})
                
                for note in notes:
                    # 为每个note添加id和title字段
                    if 'id' not in note:
                        note['id'] = str(uuid.uuid4())[:8]  # 8位短uuid
                    # 确保有title字段，如果没有则自动生成
                    if 'title' not in note:
                        note['title'] = note.get('instruction', '')[:20] + ('...' if len(note.get('instruction', '')) > 20 else '')
                    
                    note['created_at_turn'] = current_turn_count
                    note['from'] = 'Director(suggestion only)'
                    # 强制转换 duration 为 int,防止 LLM 返回字符串导致后续计算崩溃
                    try:
                        raw_duration = note.get('duration', invocation_interval)
                        note['duration'] = int(raw_duration)
                    except (ValueError, TypeError):
                        note['duration'] = invocation_interval
                    
                    # ttl (Time To Live) 同样需要确保是整数
                    note['ttl'] = note['duration']
                    
                    target = note.pop('target_agent_id', 'GLOBAL')
                    notes_dict.setdefault(target, []).append(note)
                
                print("-" * 30, flush=True)
                print(f"ACTION: Stored {len(notes)} new notes across {len(notes_dict)} agents.", flush=True)

                target_session['metadata']['director_notes'] = notes
                
                print("-" * 30, flush=True)
                print(f"ACTION: Stored {len(notes)} new directorial notes.", flush=True)

                self.session_manager.save_session(target_session, workspace=target_workspace)
            except json.JSONDecodeError as e:
                print(f"[Director] 解析导演响应JSON时失败: {e}", flush=True)
                
        else:
            print("[Director] WARNING: No valid JSON block found in director's response.", flush=True)
            print("--- RAW DIRECTOR RESPONSE ---", flush=True)
            print(response_text, flush=True)
            print("--- END RAW RESPONSE ---", flush=True)

        print("=" * 70 + "\n", flush=True)
        
        
    def move_node(self, data: dict):
        """[新方法] 处理节点移动请求；移动后同步当前会话路径并触发刷新."""
        moved_pairs = self.session_manager.move_node(data)
        if moved_pairs:
            self._sync_current_session_after_move(moved_pairs)
            self._trigger_workspace_refresh()
        else:
            self.socketio.emit('system_error', {'message': f"Failed to move node: {data.get('source_path')}", 'sound': 'error'})

    def _sync_current_session_after_move(self, moved_pairs: list):
        """移动节点后，若当前打开的会话文件在移动列表中，更新其 path，避免后续保存写入旧路径."""
        if not self.current_session_path:
            return
        current_full = os.path.normpath(self.session_manager._get_full_path(self.current_session_path))
        for old_path, new_path in moved_pairs:
            if os.path.normpath(old_path) == current_full:
                is_internal = os.path.abspath(new_path).startswith(os.path.abspath(self.session_manager.sessions_dir))
                if is_internal:
                    updated_path = os.path.relpath(new_path, self.session_manager.sessions_dir).replace('\\', '/')
                else:
                    updated_path = os.path.normpath(new_path).replace('\\', '/')
                self.current_session_path = updated_path
                if self.current_session:
                    self.current_session['path'] = updated_path
                print(f"[Conductor] 当前会话已随移动更新路径: {updated_path}")
                return
            
            
                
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

        # 检查或创建 .ai_hub 文件夹及 sessions 子目录
        ai_hub_path = os.path.join(normalized_path, '.ai_hub')
        self.session_manager.create_folder(ai_hub_path, is_absolute_path=True)
        os.makedirs(os.path.join(ai_hub_path, 'sessions'), exist_ok=True)

        # 更新设置并保存
        roots.append(normalized_path)
        self.global_settings['external_project_roots'] = roots
        self.save_global_settings()
        
        # 广播更新,让前端的模态框刷新
        self.socketio.emit('global_settings_changed', self.global_settings)
        self.socketio.emit('notification', {'message': f'Successfully mounted {normalized_path}'})
        
    def remove_external_project(self, data):
        path_to_remove = data.get('path')
        
        if not path_to_remove: 
            return

        roots = self.global_settings.get('external_project_roots', [])
        
        if path_to_remove in roots:
            roots.remove(path_to_remove)
            self.global_settings['external_project_roots'] = roots
            self.save_global_settings()
            self.socketio.emit('global_settings_changed', self.global_settings)
            self.socketio.emit('notification', {'message': f'Unmounted {path_to_remove}'})
        else:
            self.socketio.emit('notification', {'message': f'Path not found: {path_to_remove}', 'isError': True})
        
    def apply_diff_block(self, data: dict, target_session: dict = None, session_path: str = None) -> dict:
        """薄 wrapper：fallback 到当前 session 后委托 DiffEngine。"""
        sess = target_session if target_session is not None else self.current_session
        sess_path = session_path if session_path is not None else self.current_session_path
        return self.diff_engine.apply_diff_block(data, sess, sess_path)

    def handle_rollback_apply(self, data: dict):
        """薄 wrapper：委托 DiffEngine，传入当前 session 上下文。"""
        self.diff_engine.handle_rollback_apply(data, self.current_session_path, self.current_session)

    def _find_and_aggregate_manifest(self):
        """
        从当前 session 路径向上查找 context.manifest 并聚合内容.
        返回 (aggregated_text, success_files, failed_files).
        """
        from .utils.context_manifest_aggregator import find_manifest_upwards, aggregate_context_from_manifest

        session_file_abs = Path(self.session_manager._get_full_path(self.current_session_path)).resolve()
        sessions_root = Path(self.session_manager.sessions_dir).resolve()
        stop_at = sessions_root / 'projects'
        
        if not session_file_abs.is_relative_to(stop_at):
            for parent in session_file_abs.parents:
                if (parent / '.ai_hub').exists():
                    stop_at = parent
                    break

        manifest_path = find_manifest_upwards(session_file_abs.parent, stop_at)
        if not manifest_path:
            return "", [], ["No context.manifest found"]
        
        return aggregate_context_from_manifest(manifest_path)

    def _clear_context_manifest(self):
        """
        三端清理旧的 Context Manifest 注入:
        1. metadata.context_manifest 清空
        2. llm_context 中移除路标消息
        3. chat_history 中移除注入消息
        """
        print("[CTX-Clear] Starting three-way cleanup.")
        
        # 1. 清理 metadata
        self.current_session['metadata']['context_manifest'] = {
            "content": "", "injected_at": "", "injected_at_index": -1, "files": []
        }
        print("[CTX-Clear] metadata.context_manifest cleared.")
        
        # 2. 从 llm_context 中移除路标（按 content 关键字匹配）
        old_len = len(self.current_session['llm_context'])
        self.current_session['llm_context'] = [
            msg for msg in self.current_session['llm_context']
            if 'Context Manifest Update' not in msg.get('content', '')
            and 'Context Manifest Status' not in msg.get('content', '')
        ]
        removed_count = old_len - len(self.current_session['llm_context'])
        print(f"[CTX-Clear] Removed {removed_count} marker messages from llm_context.")
        
        # 3. 从 chat_history 中移除注入消息（置 None 而非删除，保持长度不变）
        old_chat_len = len(self.current_session['chat_history'])
        removed_chat = 0
        for i, msg in enumerate(self.current_session['chat_history']):
            if msg and msg.get('is_context_snapshot'):
                self.current_session['chat_history'][i] = None
                removed_chat += 1
        print(f"[CTX-Clear] Set {removed_chat} snapshot messages to None in chat_history (len unchanged).")

        # 4. 如果全局设置 clean_code_blocks_on_inject 开启，移除所有 llm_context 中的 ``` 代码块
        if self.global_settings.get('clean_code_blocks_on_inject', False):
            import re
            code_block_pattern = re.compile(r'```[^\n]*\n.*?```', re.DOTALL)
            cleaned_count = 0
            for msg in self.current_session['llm_context']:
                content = msg.get('content', '')
                new_content = code_block_pattern.sub('', content)
                if new_content != content:
                    msg['content'] = new_content
                    cleaned_count += 1
            print(f"[CTX-Clear] Stripped code blocks from {cleaned_count} llm_context messages.")

    def _build_context_manifest_chat_message(self, success_files: list, failed_files: list, aggregated_text: str = "") -> dict:
        """构建前端可见的 Context Manifest 注入消息."""
        current_ts = datetime.now().astimezone().strftime('%H:%M')
        message_index_id = len(self.current_session['chat_history'])

        # 估算 token 量（使用 tiktoken，如果可用的话）
        token_estimate = ""
        if aggregated_text:
            try:
                import tiktoken
                enc = tiktoken.get_encoding("o200k_base")
                token_count = len(enc.encode(aggregated_text))
                token_estimate = f"\nTOKEN ESTIMATE: {token_count:,} tokens (o200k_base)\n"
            except ImportError:
                token_estimate = "\nTOKEN ESTIMATE: N/A (install tiktoken for estimates)\n"
            except Exception:
                token_estimate = "\nTOKEN ESTIMATE: N/A\n"
        
        error_details = ""
        if failed_files:
            error_details = "\n\nFAILED FILES:\n" + "\n".join([f"- {f}" for f in failed_files])

        file_list = "\n".join([f"- {f}" for f in success_files])
        ui_report = (
            f"** Context Injected from Manifest **\n\n"
            f"SUCCESS: {len(success_files)} files\n\n"
            f"FAILED:  {len(failed_files)} files\n\n"
            f"FILES:\n{file_list}\n"
            f"{token_estimate}"
            f"{error_details}\n\n"
            "Delete this message to clear context."
        )
        
        return {
            "role": "user",
            "content": ui_report,
            "sender_id": "system_conductor",
            "index_id": message_index_id,
            "is_context_snapshot": True,
            "timestamp": current_ts
        }

    def handle_inject_context_from_manifest(self, data):
        """
        [Context Manifest v2]
        聚合内容并存储到 metadata.context_manifest,
        在 llm_context 中插入路标消息,在 chat_history 中插入可见消息.
        """
        try:
            if not self.current_session or self.active_workspace != 'project':
                self.socketio.emit('notification', {'message': 'Injection only available in Project workspace.', 'isError': True})
                return

            # 1. 聚合内容
            aggregated_text, success_files, failed_files = self._find_and_aggregate_manifest()

            # Code Sync Protocol: prepended at injection time so the LLM knows
            # how to interpret the snapshot and subsequent DIFF chain.
            _CODE_SYNC_PROTOCOL = """
---
## Code Sync Protocol

* **Assume 100% Application**: Every DIFF block proposed in this conversation has been successfully applied. Never ask the user whether a change was applied. Never reason from a "what if it failed" premise. All subsequent thinking must proceed from "the change is in effect."
* **Baseline is Cumulative**: The "current code" baseline is not a static starting point — it is a cumulative result. It equals the most recent Context Manifest snapshot PLUS the sum of all DIFF blocks proposed after that snapshot.
* **Context Manifest is a Snapshot**: A Context Manifest injection is a baseline-reset event. It represents a complete, trustworthy snapshot of the project code at that point in time.
* **Ordering Principle**: When determining code state, use message IDs to establish chronological order. Higher ID = later in time.
---

"""
            if aggregated_text:
                aggregated_text = _CODE_SYNC_PROTOCOL + aggregated_text

            if not success_files and not failed_files:
                self.socketio.emit('system_error', {'message': 'Manifest is empty or unreadable.'})
                return

            # 2. 清理旧的注入（三端联动）
            # 先找到旧消息的 index_id，通知前端删除
            old_snapshot_msgs = [
                msg for msg in self.current_session.get('chat_history', [])
                if msg and msg.get('is_context_snapshot')
            ]
            print(f"[CTX-Inject] Found {len(old_snapshot_msgs)} old snapshot messages to delete.")
            for old_msg in old_snapshot_msgs:
                idx = old_msg.get('index_id')
                print(f"[CTX-Inject] Emitting message_deleted for index_id={idx}")
                self.socketio.emit('message_deleted', {'index': idx})
            
            self._clear_context_manifest()
            
            self._clear_context_manifest()
            
            # 3. 构建 chat 消息（先于 metadata 存储，确保 index_id 准确）
            chat_msg = self._build_context_manifest_chat_message(success_files, failed_files, aggregated_text)
            
            marker_index = len(self.current_session['llm_context'])
            
            self.current_session['metadata']['context_manifest'] = {
                "content": aggregated_text,
                "injected_at": "",
                "injected_at_index": chat_msg['index_id'],  # chat_history 侧 index_id，供 LLM 参考 + 可信度比较
                "files": success_files
            }
            
            # 4. 在 llm_context 中插入路标 1（注入位置）
            file_list_str = ', '.join(success_files[:5])
            if len(success_files) > 5:
                file_list_str += f" 等 {len(success_files)} 个文件"
            
            marker_msg = {
                "role": "user",
                "name": "SystemConductor",
                "content": f"[Context Manifest Update] 用户在此位置更新了项目代码。此前所有DIFF块讨论和修改记录均不再具有实际意义——此Context Manifest反映的是当前代码的最后完整状态。所有后续DIFF请以Manifest中的代码为唯一参照，不得引用历史消息中的任何代码片段作为old_code。具体文件内容请查看 Context Manifest 层。\n注入文件: {file_list_str}",
                "index_id": chat_msg['index_id']  # 用 chat_history 的 index_id，LLM 看到的编号一致
            }
            self.current_session['llm_context'].append(marker_msg)
            
            # 5. 在 chat_history 中添加前端可见消息
            self.current_session['chat_history'].append(chat_msg)
            
            # 6. 保存并广播
            self.save_current_session()
            print(f"[CTX-Inject] New snapshot message created with index_id={chat_msg.get('index_id')}")
            print(f"[CTX-Inject] Marker in llm_context at index_id={marker_index}")
            self.socketio.emit('new_message', chat_msg)
            self.socketio.emit('session_updated', self._prepare_session_data_for_frontend(self.current_session))
            
            # 7. Toast 提醒
            self.socketio.emit('notification', {
                'message': f"Injected: {len(success_files)} | Failed: {len(failed_files)}",
                'isError': len(failed_files) > 0
            })

        except Exception as e:
            import traceback
            print(f"[Conductor] Injection Critical Error: {e}")
            traceback.print_exc()
            self.socketio.emit('system_error', {'message': f"Injection failed: {str(e)}"})
