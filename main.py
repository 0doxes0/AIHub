# main.py

# 必须在最顶上，这是 gevent 的世界
import os
from gevent import monkey
monkey.patch_all()
from gevent.pywsgi import WSGIServer
import gevent

# 其他标准库
import re
import sys
import subprocess # <- 需要它来启动子进程
import threading  # <- 需要它来创建读取管道的线程
import queue      # <- 需要它作为线程安全的桥梁
from src.conductor import Conductor
from flask import Flask, render_template, send_from_directory, request, jsonify 
from flask_socketio import SocketIO
import time

# --- 全局队列 ---
# 这是 gevent 世界和 threading 世界之间唯一的、安全的信使
external_command_queue = queue.Queue()

# --- 热键管道读取线程的逻辑 ---
def hotkey_reader_thread(process, queue):
    """
    这个函数运行在一个纯粹的、原生的 threading.Thread 中。
    关键改进：
    1. 增加超时检测，如果长时间没读到数据就检查子进程状态
    2. 处理所有类型的消息（COMMAND, HEARTBEAT, READY）
    3. 如果子进程死了，主动重启
    """
    print("[HotkeyReader] 线程已启动，正在监听热键服务输出...", flush=True)
    last_line_time = time.time()
    
    try:
        while True:
            # 检查子进程是否还活着
            if process.poll() is not None:
                print(f"[HotkeyReader] 子进程已退出，退出码: {process.returncode}", flush=True)
                break
            
            # 尝试读取一行，但不能无限阻塞
            # Python的readline没有内置超时，所以我们用一个技巧：
            # 检查是否有数据可读，如果没有就短暂sleep后重试
            try:
                line = process.stdout.readline()
                if not line:  # EOF
                    print("[HotkeyReader] 收到EOF，子进程可能已关闭输出", flush=True)
                    break
                
                line = line.strip()
                last_line_time = time.time()
                
                if line.startswith("COMMAND:"):
                    command = line.split(":", 1)[1]
                    print(f"[HotkeyReader] 收到命令: {command}", flush=True)
                    queue.put(command)
                elif line == "HEARTBEAT":
                    # 心跳信号，不需要处理，只是确认子进程还活着
                    pass
                elif line == "READY":
                    print("[HotkeyReader] 热键服务已就绪", flush=True)
                elif line:  # 其他非空行，记录下来用于调试
                    print(f"[HotkeyReader](Debug): {line}", flush=True)
                    
            except Exception as e:
                print(f"[HotkeyReader] 读取错误: {e}", flush=True)
                time.sleep(0.1)
                continue
            
            # 如果超过60秒没有收到任何输出（包括心跳），警告
            if time.time() - last_line_time > 60:
                print("[HotkeyReader] 警告：60秒内没有收到任何输出，子进程可能卡住", flush=True)
                last_line_time = time.time()  # 重置计时器，避免重复警告
                
    except ValueError as e:
        print(f"[HotkeyReader] 管道读取异常: {e}", flush=True)
    except Exception as e:
        print(f"[HotkeyReader] 未预期的错误: {e}", flush=True)
    finally:
        print("[HotkeyReader] 线程已退出", flush=True)

# --- Flask & SocketIO 设置 ---
app = Flask(__name__, template_folder='src/web/templates', static_folder='src/web/static')
app.config['SECRET_KEY'] = 'a-very-secret-key'
# 增加 max_http_buffer_size 到 20MB (20 * 1024 * 1024)
socketio = SocketIO(app, async_mode='gevent', max_http_buffer_size=20971520) 
conductor = None

@app.route('/agents/<workspace>/<agent_id>/<path:filename>')
def serve_agent_asset(workspace, agent_id, filename):
    asset_dir = os.path.join(app.root_path, 'blueprints', 'agents', workspace, agent_id)
    return send_from_directory(asset_dir, filename)

@app.route('/media/<path:filename>')
def serve_media(filename):
    """专门用于提供会话中上传的媒体文件"""
    from config import SESSIONS_DIR
    media_root = os.path.join(SESSIONS_DIR, 'media')
    return send_from_directory(media_root, filename)

# --- SocketIO 事件处理器  ---
@app.route('/')
def index():
    return render_template('index.html')

# --- Beacon API 端点 ---
@app.route('/api/save_summary_on_exit', methods=['POST'])
def save_summary_on_exit():
    """
    一个专门用于接收 navigator.sendBeacon 请求的端点。
    它必须是快速、可靠且无错误的。
    """
    try:
        data = request.get_json(force=True)
        path = data.get('path')
        content = data.get('content')
        
        if conductor and path is not None and content is not None:
            print(f"[Beacon API] Received final save for {path}.")
            conductor.session_manager.write_summary_md(path, content)
        
        # Beacon API 不需要有意义的响应体，但返回一个空的204或200是好习惯
        return '', 204
    except Exception as e:
        # 在这个端点，我们只能在服务器日志中记录错误
        print(f"[Beacon API] CRITICAL ERROR on exit save: {e}")
        return '', 500
# --- [新增结束] ---

# --- Raw LLM Response 日志查看 ---
@app.route('/api/raw_llm_logs')
def get_raw_llm_logs():
    """
    返回最近5个 raw LLM response 日志文件的内容。
    文件名格式: {timestamp}_{task_label}.log，按文件名降序排列取最新的。
    """
    log_dir = "logs/raw_llm_responses"
    try:
        if not os.path.isdir(log_dir):
            return jsonify([])
        files = [f for f in os.listdir(log_dir) if f.endswith('.log')]
        files.sort(reverse=True)
        latest = files[:5]
        result = []
        for fname in latest:
            fpath = os.path.join(log_dir, fname)
            try:
                with open(fpath, 'r', encoding='utf-8') as fh:
                    content = fh.read()
                # 从文件名提取时间戳
                ts = fname.split('_', 1)[0] if '_' in fname else fname.replace('.log', '')
                result.append({
                    'filename': fname,
                    'content': content,
                    'timestamp': ts
                })
            except Exception as e:
                print(f"[RawLLMLogs] Failed to read {fname}: {e}")
        return jsonify(result)
    except Exception as e:
        print(f"[RawLLMLogs] Error: {e}")
        return jsonify([]), 500


@app.route('/api/skills')
def get_skills():
    """返回所有已注册的 skill（含 prompt 内容），供前端 Quick Prompt 菜单渲染。"""
    if conductor:
        skills = conductor.session_manager.get_skill_list()
        return jsonify(skills)
    return jsonify([]), 503

@app.route('/api/autonomy-levels')
def get_autonomy_levels():
    """返回 autonomy level 注册表（含 prompt 文本），供前端 tooltip 渲染。"""
    from src.conductor import Conductor
    levels = Conductor.get_autonomy_levels_for_api()
    return jsonify(levels)

@socketio.on('connect')
def handle_connect():
    """
    当客户端连接时，从 Conductor 获取完整的原子状态包并发送。
    """
    print('[Connect Handler] Client connected. Attempting to force state synchronization.', flush=True)
    if conductor:
        print('[Connect Handler] Conductor instance found. Calling get_atomic_sync_data().', flush=True)
        
        sync_data = conductor.get_atomic_sync_data()

        print(f'[Connect Handler] Data packet keys: {list(sync_data.keys())}', flush=True)

        socketio.emit('force_sync_state', sync_data)
    else:
        print('[Connect Handler] [WARN] Conductor instance is not yet available.', flush=True)
        
@socketio.on('disconnect')
def handle_disconnect():
    print('Client disconnected')
    
@socketio.on('load_session')
def handle_load_session(data):
    session_id = data.get('session_id')
    path = data.get('path')
    print(f"Received request to load session: ID={session_id}, Path={path}")
    if conductor and (session_id or path):
        session_data = conductor.load_session(session_id, path=path)
        if session_data:
            response_data = conductor._prepare_session_data_for_frontend(session_data)
            if response_data:
                socketio.emit('session_loaded', response_data)

@socketio.on('new_session')
def handle_new_session(data):
    """
    根据前端指定的 workflow_id 创建新会话。
    data 格式: {'workflow_id': 'some_workflow_id'}
    """
    workflow_id = data.get('workflow_id') if data else 'simple_chat'
    print(f"Received request for a new session with workflow: {workflow_id}...")
    if conductor:
        try:
            session_data = conductor.create_new_session(workflow_id=workflow_id)
            if session_data:
                sessions = conductor.session_manager.get_session_list(workspace='roleplay')
                socketio.emit('session_list', {'sessions': sessions})
                
                response_data = conductor._prepare_session_data_for_frontend(session_data)
                if response_data:
                    socketio.emit('session_loaded', response_data)
        except Exception as e:
            # 关键修复：捕获异常并报告给前端
            error_message = f"创建新会话失败 (workflow: {workflow_id}): {e}"
            print(f"[main.py] {error_message}", flush=True)
            socketio.emit('system_error', {'message': error_message, 'sound': 'error'})

@socketio.on('update_session_settings')
def handle_update_session_settings(data):
    """
    接收前端发来的会话设置更新请求，并委托给 Conductor 处理。
    """
    if conductor:
        conductor.update_session_settings(data) # 调用 Conductor 实例上的方法
    else:
        print("[main.py] Conductor 实例未初始化，无法处理会话设置更新。", flush=True)

@socketio.on('user_text_input')
def handle_user_text_input(data):
    text = data.get('text')
    images = data.get('images', [])  # 接收前端传来的 [{data: "...", mime: "..."}]
    sender_name = data.get('sender_name')  # 用户角色名或 Agent 名
    impersonating_agent_id = data.get('impersonating_agent_id')  # [Impersonation] 非空时代表代替该 Agent 发言
    if conductor and (text or images):
        conductor.handle_user_input(text, images=images, sender_name=sender_name, impersonating_agent_id=impersonating_agent_id)

@socketio.on('toggle_auto_reply')
def handle_toggle_auto_reply(data):
    enabled = data.get('enabled')
    if conductor is not None and isinstance(enabled, bool):
        conductor.auto_reply_enabled = enabled
        socketio.emit('auto_reply_state_changed', {'enabled': enabled})

@socketio.on('toggle_interaction_mode')
def handle_toggle_interaction_mode(data):
    enabled = data.get('enabled')
    if conductor is not None and isinstance(enabled, bool):
        conductor.interaction_mode = 'chat' if enabled else 'dictation'
        socketio.emit('interaction_mode_state_changed', {'enabled': enabled})

@socketio.on('toggle_tool_auto_recall')
def handle_toggle_tool_auto_recall(data):
    enabled = data.get('enabled')
    if conductor is not None and isinstance(enabled, bool):
        conductor.tool_auto_recall = enabled

@socketio.on('update_global_settings')
def handle_update_global_settings(data):
    """
    [重构] 仅作为 SocketIO 到 Conductor 的桥梁。
    """
    if conductor and 'key' in data and 'value' in data:
        conductor.update_global_setting(data['key'], data['value'])
        
@socketio.on('request_specific_reply')
def handle_request_specific_reply(data):
    agent_id = data.get('agent_id')
    if conductor and agent_id:
        conductor.trigger_reply(agent_id)
        
@socketio.on('get_invoke_context')
def handle_get_invoke_context(data):
    agent_id = data.get('agent_id')
    if conductor and agent_id:
        result = conductor.export_invoke_context(agent_id, expected_session_id=data.get('session_id'))
        socketio.emit('invoke_context_result', {
            'agent_id': agent_id,
            'session_id': data.get('session_id'),
            'content': result.get('content'),
            'error': result.get('error'),
        })

@socketio.on('delete_session')
def handle_delete_session(data):
    session_id = data.get('session_id')
    path = data.get('path') # 新增：接收路径
    if conductor and (session_id or path):
        # 将两个参数都传给 Conductor
        conductor.delete_and_load_next_session(session_id, path=path)
        
@socketio.on('restart_main_service')
def handle_restart_main_service():
    """处理来自前端的重启请求"""
    print("Received request to restart main service from client.")
    if conductor:
        conductor.request_main_restart()

@socketio.on('interrupt_chat')
def handle_interrupt_chat(data):
    """处理前端发来的中断请求"""
    session_id = data.get('session_id')
    if conductor and session_id:
        conductor.kill_current_generation(session_id)

@socketio.on('toggle_pause_after_completion')
def handle_toggle_pause_after_completion(data):
    """切换"完成后暂停"标志：当前 agent loop 轮次结束后不再 auto-recall"""
    session_id = data.get('session_id')
    if conductor and session_id:
        conductor.toggle_pause_after_completion(session_id)
        
@socketio.on('start_reading')
def handle_start_reading(data):
    """处理前端的开始阅读请求"""
    text = data.get('text')
    # <<< 日志铁路第二站 >>>
    print(f"[main.py] Received 'start_reading' event. Text is present: {bool(text)}. Text length: {len(text) if text else 0}", flush=True)
    if conductor and text:
        conductor.start_reading(text)

@socketio.on('pause_reading')
def handle_pause_reading():
    if conductor:
        conductor.pause_reading()

@socketio.on('resume_reading')
def handle_resume_reading():
    if conductor:
        conductor.resume_reading()

# 将旧的 stop_reading 修改为不带参数
@socketio.on('stop_reading')
def handle_stop_reading():
    if conductor:
        conductor.stop_reading()

@socketio.on('seek_to_segment')
def handle_seek_to_segment(data):
    if conductor:
        conductor.seek_to_segment(data)
        
@socketio.on('delete_message')
def handle_delete_message(data):
    message_index = data.get('index')
    if conductor is not None and isinstance(message_index, int):
        conductor.delete_message(message_index)

@socketio.on('revert_to_message')
def handle_revert_to_message(data):
    message_index = data.get('index')
    if conductor is not None and isinstance(message_index, int):
        conductor.revert_to_message(message_index)
        
@socketio.on('pin_message')
def handle_pin_message(data):
    message_index = data.get('index')
    if conductor is not None and isinstance(message_index, int):
        conductor.pin_message(message_index)

@socketio.on('unpin_message')
def handle_unpin_message(data):
    message_index = data.get('index')
    if conductor is not None and isinstance(message_index, int):
        conductor.unpin_message(message_index)
        
@socketio.on('edit_message')
def handle_edit_message(data):
    index = data.get('index')
    new_content = data.get('new_content')
    new_role = data.get('new_role')
    if conductor is not None and isinstance(index, int) and isinstance(new_content, str):
        conductor.edit_message(index, new_content, new_role=new_role)
        
@socketio.on('read_aloud_request')
def handle_read_aloud_request(data):
    """处理前端的朗读请求"""
    text = data.get('text')
    if conductor and text:
        conductor.handle_read_aloud_request(text)
        
@socketio.on('request_workflow_list')
def handle_request_workflow_list():
    """响应前端请求，返回所有可用的工作流列表。"""
    if conductor:
        workflows = conductor.session_manager.get_workflow_list()
        socketio.emit('workflow_list_response', {'workflows': workflows})
        
@socketio.on('switch_workspace')
def handle_switch_workspace(data):
    """处理前端发来的工作空间切换请求。"""
    workspace_id = data.get('workspace_id')
    print(f"Received request to switch workspace to: {workspace_id}")
    if conductor and workspace_id:
        conductor.switch_workspace(workspace_id)

# --- 文件操作事件处理器 ---

@socketio.on('create_project')
def handle_create_project(data):
    project_name = data.get('name')
    if conductor and project_name:
        conductor.create_project(project_name)

@socketio.on('create_folder')
def handle_create_folder(data):
    path = data.get('path')
    name = data.get('name')
    if conductor and path and name:
        conductor.create_folder_in_path(path, name)

@socketio.on('create_session_in_path')
def handle_create_session_in_path(data):
    """
    [专用事件] 只处理来自 Project 模式的、在指定路径下创建会话的请求。
    """
    path = data.get('path')
    workflow_id = data.get('workflow_id', 'simple_chat') # 提供一个默认值
    print(f"Received dedicated 'create_session_in_path' event. Path: {path}, Workflow: {workflow_id}")
    if conductor and path:
        conductor.create_session_in_path(path, workflow_id)

@socketio.on('delete_node')
def handle_delete_node(data):
    path = data.get('path')
    if conductor and path:
        conductor.delete_node(path)

@socketio.on('rename_node')
def handle_rename_node(data):
    """处理前端发来的重命名请求。"""
    if conductor:
        conductor.rename_node(data)
        
@socketio.on('fork_session')
def on_fork_session(data):
    conductor.handle_fork_session(data)

        
@socketio.on('open_project_document')
def handle_open_project_document(data):
    """处理打开项目文档的请求。"""
    if conductor:
        conductor.handle_open_document(data)

@socketio.on('save_project_document')
def handle_save_project_document(data):
    """处理保存项目文档的请求。"""
    if conductor:
        conductor.handle_save_document(data)

@socketio.on('delete_project_file')
def handle_delete_project_file(data):
    """处理删除项目文件的请求。"""
    if conductor:
        conductor.handle_delete_project_file(data)

@socketio.on('branch_conversation')
def handle_branch_conversation(data):
    """处理从指定消息处创建分支会话的请求。"""
    if conductor:
        conductor.handle_branch_conversation(data)

@socketio.on('inject_context_from_manifest')
def handle_inject_context_from_manifest(data):
    """处理从 Manifest 注入上下文的请求。"""
    if conductor:
        conductor.handle_inject_context_from_manifest(data)

@socketio.on('rollback_apply')
def handle_rollback_apply(data):
    """处理前端发来的回滚请求。"""
    if conductor:
        conductor.handle_rollback_apply(data)

@socketio.on('apply_diff_block')
def handle_apply_diff_block(data):
    """处理前端发来的Apply单个DIFF块的请求。"""
    if conductor:
        result = conductor.apply_diff_block(data)
        socketio.emit('apply_diff_block_result', result)
        
@socketio.on('add_agent_to_session')
def handle_add_agent_to_session(data):
    if conductor:
        conductor.add_agent_to_session(data.get('agent_id'))

@socketio.on('remove_agent_from_session')
def handle_remove_agent_from_session(data):
    if conductor:
        conductor.remove_agent_from_session(data.get('agent_id'))

@socketio.on('execute_random_speaker')
def handle_execute_random_speaker(data):
    """将前端的随机调度请求转发给 Conductor"""
    if conductor:
        conductor.handle_execute_random_speaker(data)

@socketio.on('request_ai_advice')
def handle_request_ai_advice(data):
    agent_id = data.get('agent_id')
    user_draft = data.get('user_draft')
    if conductor and agent_id and user_draft:
        conductor.handle_ai_advice_request(agent_id, user_draft)

@socketio.on('get_agent_notes')
def handle_get_agent_notes(data):
    agent_id = data.get('agent_id')
    if conductor and agent_id:
        notes = conductor.get_agent_notes(agent_id)
        socketio.emit('agent_notes_list', {'agent_id': agent_id, 'notes': notes})

@socketio.on('upsert_note')
def handle_upsert_note(data):
    agent_id = data.get('agent_id')
    note_data = data.get('note_data', {})
    note_id = data.get('note_id')  # 新增：支持通过id更新
    index = data.get('index')  # 保留兼容旧的index
    if conductor and agent_id:
        notes = conductor.upsert_note(agent_id, note_data, note_id, index)
        socketio.emit('agent_notes_list', {'agent_id': agent_id, 'notes': notes})

@socketio.on('delete_note')
def handle_delete_note(data):
    agent_id = data.get('agent_id')
    note_id = data.get('note_id')  # 优先通过note_id删除
    index = data.get('index')  # 兼容旧的index
    if conductor and agent_id and (note_id or index is not None):
        notes = conductor.delete_note(agent_id, note_id, index)
        socketio.emit('agent_notes_list', {'agent_id': agent_id, 'notes': notes})

@socketio.on('update_private_state')
def handle_update_private_state(data):
    agent_id = data.get('agent_id')
    private_state = data.get('private_state', '')
    if conductor and agent_id:
        conductor.update_private_state(
            agent_id,
            private_state,
            session_id=data.get('session_id'),
            workspace=data.get('workspace'),
            path=data.get('path')
        )
        
@socketio.on('force_summarize')
def handle_force_summarize():
    """处理来自前端的手动总结请求"""
    if conductor:
        conductor.force_summarize_session()

@socketio.on('clear_context')
def handle_clear_context():
    """处理来自前端的清空上下文请求"""
    if conductor:
        conductor.clear_session_context()

# --- 主应用逻辑 ---
def run_conductor_service():
    """这个函数现在在一个 gevent Greenlet 中运行"""
    global conductor
    conductor = Conductor(socketio_instance=socketio, command_queue=external_command_queue)
    try:
        conductor.start()
        conductor.join_greenlets() # 等待 Conductor 内部的 Greenlet
    except Exception as e:
        print(f"Conductor service crashed: {e}")
        
@socketio.on('move_node')
def handle_move_node(data):
    """处理前端发来的节点移动请求。"""
    if conductor:
        conductor.move_node(data)
        
@socketio.on('add_external_project')
def handle_add_external_project(data):
    """处理前端的添加外部项目请求。"""
    if conductor:
        conductor.add_external_project(data)

@socketio.on('remove_external_project')
def handle_remove_external_project(data):
    """处理前端的移除外部项目请求。"""
    if conductor:
        conductor.remove_external_project(data)

@socketio.on('log_inpiration')
def handle_log_inpiration(data):
    """
    处理 Log Inspiration 请求。
    接收 prompt 和上下文，找到合适的 agent 发送消息，等待回复。
    """
    prompt = data.get('prompt')
    context_messages = data.get('context_messages', [])
    if not conductor or not prompt:
        return
    conductor.handle_log_inpiration(prompt, context_messages)

# --- 启动与关闭 ---
if __name__ == '__main__':
    print("--- Main application starting ---")
    hotkey_process = None
    
    try:
        # 1. 启动 hotkey_service.py 子进程
        # 关键改进：使用 pythonw.exe 而不是 python.exe，避免创建控制台窗口
        # 如果需要调试，可以改回 sys.executable
        print(f"Starting Hotkey background service...", flush=True)
        
        # 根据平台选择合适的Python解释器
        if sys.platform == "win32":
            # 在Windows上，优先使用pythonw.exe避免控制台窗口问题
            # 如果找不到pythonw.exe，回退到python.exe
            python_executable = sys.executable.replace("python.exe", "pythonw.exe")
            if not os.path.exists(python_executable):
                python_executable = sys.executable
                print(f"[Warning] pythonw.exe not found, using python.exe. Console issues may occur.", flush=True)
        else:
            python_executable = sys.executable
        
        hotkey_process = subprocess.Popen(
            [python_executable, "-u", "src/services/hotkey_service.py"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,  # 行缓冲
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0
        )
        print(f"Hotkey service process started (PID: {hotkey_process.pid})", flush=True)

        # 2. 启动原生线程来读取 hotkey 子进程的输出
        hotkey_reader = threading.Thread(
            target=hotkey_reader_thread, 
            args=(hotkey_process, external_command_queue),
            daemon=True,
            name="HotkeyReaderThread"
        )
        hotkey_reader.start()

        # 3. 启动 Conductor 服务 (在 Greenlet 中)
        conductor_greenlet = gevent.spawn(run_conductor_service)

        # 4. 启动 Web 服务器 (在 Greenlet 中)
        host = '0.0.0.0'
        port = 5000
        http_server = WSGIServer((host, port), app)
        server_greenlet = gevent.spawn(http_server.serve_forever)
        
        print(f"--- Web server starting on http://{host}:{port} ---")
        
        # 等待核心服务运行
        gevent.joinall([conductor_greenlet, server_greenlet], raise_error=True)

    except (KeyboardInterrupt, SystemExit):
        print("\n--- Main application received interrupt, shutting down. ---")
    except Exception as e:
        print(f"\n--- A critical error occurred during startup: {e} ---")
    finally:
        # 优雅关闭
        if conductor:
            print("--- Stopping Conductor ---")
            conductor.stop()
        
        if hotkey_process:
            print("--- Stopping Hotkey service ---")
            hotkey_process.terminate()
            hotkey_process.wait()
        
        print("--- Main application stopped. ---")