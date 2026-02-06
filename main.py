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

# --- 全局队列 ---
# 这是 gevent 世界和 threading 世界之间唯一的、安全的信使
external_command_queue = queue.Queue()

# --- 热键管道读取线程的逻辑 ---
def hotkey_reader_thread(process, queue):
    """
    这个函数运行在一个纯粹的、原生的 threading.Thread 中。
    它的工作非常简单：阻塞式地读取子进程的输出，然后把结果放入线程安全的队列。
    它不与 gevent 直接交互。
    """
    print("[HotkeyReader] 线程已启动，正在监听热键服务输出...")
    try:
        # iter(readline, '') 是一个标准的、阻塞式的读取管道的方法
        for line in iter(process.stdout.readline, ''):
            line = line.strip()
            if line.startswith("COMMAND:"):
                command = line.split(":", 1)[1]
                print(f"[HotkeyReader] 从热键服务收到命令: {command}")
                queue.put(command) # 放入队列是线程安全的
    except ValueError:
        # 当管道被父进程或子进程关闭时，readline 可能会抛出此异常
        print("[HotkeyReader] 热键服务管道已关闭。")
    finally:
        print("[HotkeyReader] 线程已退出。")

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


@socketio.on('connect')
def handle_connect():
    """
    当客户端连接时，从 Conductor 获取完整的原子状态包并发送。
    """
    print('[Connect Handler] Client connected. Attempting to force state synchronization.', flush=True)
    if conductor:
        print('[Connect Handler] Conductor instance found. Calling get_atomic_sync_data().', flush=True)
        
        sync_data = conductor.get_atomic_sync_data()
        
        print('[Connect Handler] Data packet generated. Checking for "global_settings" key...', flush=True)
        if 'global_settings' in sync_data:
            print('[Connect Handler] "global_settings" key FOUND. Emitting force_sync_state.', flush=True)
        else:
            print('[Connect Handler] [FATAL] "global_settings" key NOT FOUND in data packet. This will cause a frontend crash.', flush=True)
        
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
        # [恢复] 调用 Conductor 的方法，并用其返回值发送一个轻量级的 session_loaded 事件
        session_data = conductor.load_session(session_id, path=path)
        if session_data:
            # 这个事件现在只用于快速更新缓存，不会引起渲染竞争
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
    if conductor and (text or images):
        conductor.handle_user_input(text, images=images)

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
    if conductor is not None and isinstance(index, int) and isinstance(new_content, str):
        conductor.edit_message(index, new_content)
        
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

@socketio.on('inject_context_from_manifest')
def handle_inject_context_from_manifest(data):
    """处理从 Manifest 注入上下文的请求。"""
    if conductor:
        conductor.handle_inject_context_from_manifest(data)
        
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

# --- 启动与关闭 ---
if __name__ == '__main__':
    print("--- Main application starting ---")
    hotkey_process = None
    
    try:
        # 1. 启动 hotkey_service.py 子进程
        print(f"Starting Hotkey background service...")
        hotkey_process = subprocess.Popen(
            [sys.executable, "-u", "src/services/hotkey_service.py"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, # 将 stderr 也重定向，方便在 main.log 中调试 hotkey_service
            text=True,
            bufsize=1,
            # 在 Windows 上，这个 flag 确保 Ctrl+C 不会同时杀死子进程
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0
        )
        print("Hotkey service process started.")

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