# run.py
# NO GEVENT HERE. This is a standard Python script.
import hashlib
import json
import shutil
import subprocess
import sys
import os
import time
from pathlib import Path
from watchdog.observers import Observer
from watchdog.events import PatternMatchingEventHandler
import atexit
import threading
import queue

# --- 配置文件自动创建逻辑 ---
CONFIG_FILE = "config.py"
TEMPLATE_FILE = "config_template.py"

if not os.path.exists(CONFIG_FILE):
    if os.path.exists(TEMPLATE_FILE):
        print(f"[Launcher-Setup] '{CONFIG_FILE}' not found. Creating from template '{TEMPLATE_FILE}'...")
        shutil.copy(TEMPLATE_FILE, CONFIG_FILE)
        print(f"[Launcher-Setup] '{CONFIG_FILE}' created. Please fill in your API keys.")
        print("[Launcher-Setup] Exiting. Please configure your API keys in config.py before running again.")
        sys.exit(1)
    else:
        print(f"[Launcher-Setup] CRITICAL: '{CONFIG_FILE}' and '{TEMPLATE_FILE}' not found. Cannot start.")
        sys.exit(1)
# --- 配置 ---
# 定义每个服务和它监听的端口
SERVICE_CONFIG = {
    "main": {
        "cmd": f"{sys.executable} -u main.py",
        "ports": [5000, 4244]
    },
    "stt_whisper": {
        "cmd": f"{sys.executable} -u src/services/stt_whisper_service.py",
        "ports": [4245]
    },
    "tts": {
        "cmd": f"{sys.executable} -u src/services/tts_service.py",
        "ports": [4243]
    }
}
LOGS_DIR = Path("logs")
# 只监控信号和配置,彻底无视代码变动
WATCH_DIRS = ["settings.json", "RESTART_MAIN.signal"]

# --- 全局状态 ---
processes = {}
# 记录当前运行的模型,用于检测模型切换
running_models = {"stt": None, "tts": None} 
process_lock = threading.Lock()
restart_lock = threading.Lock()
last_restart_time = 0
RESTART_DEBOUNCE_SECONDS = 2.0

# --- 强制清理函数 ---
def force_kill_process_by_port(port):
    """使用系统命令根据端口号强制杀死进程"""
    if sys.platform == "win32":
        # 找到占用端口的PID
        find_pid_cmd = f"netstat -aon | findstr :{port}"
        try:
            result = subprocess.check_output(find_pid_cmd, shell=True, text=True)
            for line in result.strip().split('\n'):
                if 'LISTENING' in line:
                    parts = line.split()
                    pid = parts[-1]
                    # 杀死该PID
                    kill_cmd = f"taskkill /F /PID {pid}"
                    print(f"[Launcher-Cleaner] Port {port} is in use by PID {pid}. Force killing... (cmd: {kill_cmd})")
                    subprocess.run(kill_cmd, shell=True, check=True, capture_output=True)
        except (subprocess.CalledProcessError, IndexError):
            # 命令失败或没有找到进程,说明端口是干净的
            pass
        except Exception as e:
            print(f"[Launcher-Cleaner] Error while cleaning port {port}: {e}")

# --- 日志捕获线程 (保持不变) ---
def log_capture_thread(name, process):
    log_path = LOGS_DIR / f"{name}.log"
    try:
        with open(log_path, 'w', encoding='utf-8', buffering=1) as log_file:
            for line in iter(process.stdout.readline, ''):
                log_line = f"[{name}] {line.strip()}"
                print(log_line, flush=True)
                log_file.write(log_line + '\n')
    except Exception as e:
        print(f"[LogCapture:{name}] Error: {e}", flush=True)

# --- 服务管理函数 (集成清理) ---
def start_service(name):
    with process_lock:
        if name in processes and processes[name].poll() is None:
            return

        config = SERVICE_CONFIG[name]
        cmd = config["cmd"]
        
        # --- 核心改进:启动前清理端口 ---
        for port in config.get("ports", []):
            force_kill_process_by_port(port)
            
        
        process_env = os.environ.copy()
        process_env["PYTHONUTF8"] = "1"
        # deals with potential KMP library conflicts in some environments (e.g., when using PyTorch with certain MKL versions)
        process_env["KMP_DUPLICATE_LIB_OK"] = "TRUE"

        print(f"[Launcher] Starting '{name}'...")
        process = subprocess.Popen(
            cmd.split(),
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
            encoding='utf-8', errors='replace',
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0,
            env=process_env
        )
        processes[name] = process
        print(f"[Launcher] Service '{name}' started (pid: {process.pid}).")
        threading.Thread(target=log_capture_thread, args=(name, process), daemon=True).start()

def stop_service(name):
    with process_lock:
        if name not in processes: return
        process = processes.pop(name)
        if process.poll() is not None: return
            
        print(f"[Launcher] Stopping '{name}' (pid: {process.pid})...")
        try:
            # 优先使用更强力的 taskkill
            if sys.platform == "win32":
                subprocess.run(f"taskkill /F /PID {process.pid} /T", shell=True, check=False, capture_output=True)
            else: # 对于Linux/macOS
                process.terminate()
            process.wait(timeout=5)
            print(f"[Launcher] Service '{name}' stopped.")
        except subprocess.TimeoutExpired:
            print(f"[Launcher] Killing '{name}'...")
            process.kill()
            process.wait()
        except Exception as e:
            print(f"[Launcher] Error stopping '{name}': {e}")
        
        # 停止后也清理一次端口,双重保险
        for port in SERVICE_CONFIG[name].get("ports", []):
            force_kill_process_by_port(port)

# --- 重启与热重载 (恢复) ---
def restart_service(name):
    global last_restart_time
    now = time.time()
    if now - last_restart_time < RESTART_DEBOUNCE_SECONDS: return
    last_restart_time = now
    if not restart_lock.acquire(blocking=False): return
    try:
        print(f"[Launcher] Restarting service '{name}'...")
        stop_service(name)
        time.sleep(0.5)
        start_service(name)
    finally:
        restart_lock.release()

def sync_services_with_config():
    """核心对齐逻辑:根据配置开关 STT/TTS"""
    try:
        if not os.path.exists("settings.json"): return
        with open("settings.json", "r", encoding="utf-8") as f:
            config = json.load(f)
        
        # 1. 处理 STT
        target_stt = config.get("stt_model", "None")
        is_stt_running = "stt_whisper" in processes and processes["stt_whisper"].poll() is None
        
        if target_stt == "None":
            if is_stt_running:
                print("[Launcher] STT disabled in config. Stopping service...")
                stop_service("stt_whisper")
                running_models["stt"] = "None"
        else:
            # 核心修复:对比当前运行的模型和目标模型
            if not is_stt_running or running_models["stt"] != target_stt:
                print(f"[Launcher] STT model sync: {running_models['stt']} -> {target_stt}")
                stop_service("stt_whisper")
                # 注入模型参数到启动命令
                cmd = f"{sys.executable} -u src/services/stt_whisper_service.py {target_stt}"
                SERVICE_CONFIG["stt_whisper"]["cmd"] = cmd
                start_service("stt_whisper")
                running_models["stt"] = target_stt


        # 2. 处理 TTS
        target_tts = config.get("tts_model", "None")
        is_tts_running = "tts" in processes and processes["tts"].poll() is None

        if target_tts == "None":
            if is_tts_running:
                print("[Launcher] TTS disabled in config. Stopping service...")
                stop_service("tts")
        else:
            if not is_tts_running or running_models["tts"] != target_tts:
                print(f"[Launcher] TTS model sync: {running_models['tts']} -> {target_tts}")
                stop_service("tts")
                start_service("tts")
                running_models["tts"] = target_tts
                
    except Exception as e:
        print(f"[Launcher] Sync Error: {e}")

class ServiceOrchestrator(PatternMatchingEventHandler):
    """新的监听器:只管信号和配置"""
    def on_modified(self, event):
        if os.path.isdir(event.src_path): return
        filename = os.path.basename(event.src_path)

        if filename == "RESTART_MAIN.signal":
            print("[Watcher] Manual restart signal for 'main' detected.")
            restart_service("main")
            try: os.remove(event.src_path)
            except: pass
        
        elif filename == "settings.json":
            print("[Watcher] settings.json changed. Syncing services...")
            sync_services_with_config()

    def on_created(self, event):
        self.on_modified(event)

# --- 主逻辑 (恢复) ---
def main():
    LOGS_DIR.mkdir(exist_ok=True)
    
    # 启动前清理遗留的信号文件,防止死锁
    signal_file = Path("RESTART_MAIN.signal")
    if signal_file.exists():
        try:
            signal_file.unlink()
            print("[Launcher] Cleaned up legacy restart signal file.")
        except Exception as e:
            print(f"[Launcher] Failed to clean legacy signal: {e}")

    def cleanup():
        print("\n--- Launcher shutting down, stopping all services... ---")
        for name in list(processes.keys()):
            stop_service(name)
        print("--- All services stopped. ---")
    atexit.register(cleanup)

    start_service("main")
    sync_services_with_config()

    observer = Observer()
    event_handler = ServiceOrchestrator(
        patterns=["*.signal", "settings.json"], 
        ignore_patterns=["*/sessions/*"], 
        ignore_directories=True
    )
    for path_str in WATCH_DIRS:
        path = Path(path_str)
        if path.is_dir(): observer.schedule(event_handler, str(path), recursive=True)
        elif path.is_file(): observer.schedule(event_handler, str(path.parent), recursive=False)
    observer.start()
    
    print("\n--- All services running. Hot-reload is active. Press Ctrl+C to stop. ---")
    
    try:
        while True:
            with process_lock:
                current_procs = list(processes.items())
            for name, process in current_procs:
                if process.poll() is not None:
                    print(f"[Launcher] Service '{name}' (pid: {process.pid}) terminated unexpectedly. Restarting...")
                    with process_lock:
                        if name in processes and processes[name] == process:
                            del processes[name]
                    threading.Thread(target=restart_service, args=(name,)).start()
            time.sleep(1)
    except KeyboardInterrupt:
        sys.exit(0)
    finally:
        observer.stop()
        observer.join()

if __name__ == "__main__":
    main()