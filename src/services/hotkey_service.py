import sys
import time
import threading
import queue
import os
import traceback
from pathlib import Path

# 日志系统
LOG_DIR = Path(__file__).parent.parent.parent / "logs"
try:
    LOG_DIR.mkdir(exist_ok=True)
    LOG_FILE = LOG_DIR / f"hotkey_{time.strftime('%Y%m%d_%H%M%S')}.log"
    with open(LOG_FILE, 'w', encoding='utf-8') as f:
        f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] === Log system initialized ===\n")
except Exception as e:
    print(f"FATAL: Cannot create log file: {e}", file=sys.stderr, flush=True)
    sys.exit(1)

def safe_log(msg, also_print=False):
    """写入日志文件"""
    try:
        timestamp = time.strftime('%Y-%m-%d %H:%M:%S')
        log_line = f"[{timestamp}] {msg}\n"
        with open(LOG_FILE, 'a', encoding='utf-8') as f:
            f.write(log_line)
            f.flush()
        if also_print:
            print(f"[HotkeyService] {msg}", file=sys.stderr, flush=True)
    except Exception as e:
        try:
            print(f"[HotkeyService] LOG FAILED: {msg} (error: {e})", file=sys.stderr, flush=True)
        except:
            pass

safe_log("Step 1: Importing pynput library...", also_print=True)
try:
    from pynput import keyboard
    from pynput.keyboard import Key, KeyCode
    safe_log("Step 1: pynput library imported successfully", also_print=True)
except Exception as e:
    safe_log(f"Step 1 FAILED: Cannot import pynput: {e}\n{traceback.format_exc()}", also_print=True)
    sys.exit(1)

# 防抖函数
last_triggered = {}
def debounce(command, delay=0.5):
    now = time.time()
    if command in last_triggered and now - last_triggered[command] < delay:
        return False
    last_triggered[command] = now
    return True

# 命令输出队列
output_queue = queue.Queue(maxsize=100)
last_output_time = time.time()

# 当前按下的修饰键状态
current_modifiers = set()

def output_worker():
    """输出工作线程"""
    global last_output_time
    safe_log("Step 2: Output worker thread started", also_print=True)
    
    while True:
        try:
            msg = output_queue.get(timeout=1.0)
        except queue.Empty:
            continue
            
        try:
            output_bytes = (msg + '\n').encode('utf-8')
            last_output_time = time.time()
            os.write(sys.stdout.fileno(), output_bytes)
            sys.stdout.flush()
            safe_log(f"Output sent: {msg}")
        except (OSError, IOError) as e:
            safe_log(f"Output error: {e}, message: {msg}")
        except Exception as e:
            safe_log(f"Unexpected output error: {e}\n{traceback.format_exc()}")
        finally:
            output_queue.task_done()

def trigger_command(command: str):
    """触发命令"""
    if debounce(command):
        try:
            output_queue.put_nowait(f"COMMAND:{command}")
            safe_log(f"Hotkey triggered: {command}")
        except queue.Full:
            safe_log(f"CRITICAL: Queue full, dropping: {command}")

def on_press(key):
    """按键按下事件"""
    try:
        # 记录修饰键状态
        if key == Key.alt or key == Key.alt_l or key == Key.alt_r:
            current_modifiers.add('alt')
        
        # 检测热键组合
        if 'alt' in current_modifiers:
            if hasattr(key, 'char') and key.char == 'x':
                trigger_command('execute_external_paste')
            elif hasattr(key, 'char') and key.char == 's':
                trigger_command('execute_send_message')
            elif hasattr(key, 'char') and key.char == 'q':
                trigger_command('execute_tts_interrupt')
    except Exception as e:
        safe_log(f"Error in on_press: {e}")

def on_release(key):
    """按键释放事件"""
    try:
        # 清除修饰键状态
        if key == Key.alt or key == Key.alt_l or key == Key.alt_r:
            current_modifiers.discard('alt')
    except Exception as e:
        safe_log(f"Error in on_release: {e}")

def heartbeat_worker():
    """心跳线程"""
    safe_log("Step 3: Heartbeat worker thread started", also_print=True)
    
    while True:
        time.sleep(10)
        try:
            output_queue.put_nowait("HEARTBEAT")
        except queue.Full:
            safe_log("WARNING: Cannot send heartbeat, queue full")
        
        if time.time() - last_output_time > 30:
            safe_log("CRITICAL: No output in 30s, possible pipe blockage")

if __name__ == '__main__':
    safe_log("=== Hotkey service main starting ===", also_print=True)
    
    try:
        # 配置stdout
        safe_log("Step 4: Configuring stdout buffering...", also_print=True)
        sys.stdout.reconfigure(line_buffering=True)
        safe_log("Step 4: stdout configured", also_print=True)
        
        # 启动输出线程
        safe_log("Step 5: Starting output worker thread...", also_print=True)
        output_thread = threading.Thread(target=output_worker, daemon=True, name="OutputWorker")
        output_thread.start()
        time.sleep(0.1)
        if output_thread.is_alive():
            safe_log("Step 5: Output thread confirmed alive", also_print=True)
        else:
            safe_log("Step 5 FAILED: Output thread died immediately", also_print=True)
            sys.exit(1)
        
        # 启动心跳线程
        safe_log("Step 6: Starting heartbeat thread...", also_print=True)
        heartbeat_thread = threading.Thread(target=heartbeat_worker, daemon=True, name="Heartbeat")
        heartbeat_thread.start()
        time.sleep(0.1)
        if heartbeat_thread.is_alive():
            safe_log("Step 6: Heartbeat thread confirmed alive", also_print=True)
        else:
            safe_log("Step 6 FAILED: Heartbeat thread died immediately", also_print=True)
            sys.exit(1)
        
        # 启动pynput监听器
        safe_log("Step 7: Starting pynput keyboard listener...", also_print=True)
        listener = keyboard.Listener(on_press=on_press, on_release=on_release)
        listener.start()
        time.sleep(0.1)
        if listener.is_alive():
            safe_log("Step 7: Keyboard listener confirmed alive", also_print=True)
        else:
            safe_log("Step 7 FAILED: Keyboard listener died immediately", also_print=True)
            sys.exit(1)
        
        # 发送READY信号
        safe_log("Step 8: Sending READY signal...", also_print=True)
        output_queue.put_nowait("READY")
        safe_log("Step 8: READY signal queued", also_print=True)
        
        # 主循环
        safe_log("Step 9: Entering main loop", also_print=True)
        loop_count = 0
        while True:
            time.sleep(5)
            loop_count += 1
            
            if loop_count % 5 == 0:
                safe_log(f"Main loop alive, iteration {loop_count}, queue size: {output_queue.qsize()}")
            
            # 检查线程健康
            if not output_thread.is_alive():
                safe_log("FATAL: Output thread died", also_print=True)
                sys.exit(1)
            if not heartbeat_thread.is_alive():
                safe_log("FATAL: Heartbeat thread died", also_print=True)
                sys.exit(1)
            if not listener.is_alive():
                safe_log("FATAL: Keyboard listener died", also_print=True)
                sys.exit(1)
                
    except KeyboardInterrupt:
        safe_log("Received KeyboardInterrupt, shutting down", also_print=True)
    except Exception as e:
        safe_log(f"FATAL: Unhandled exception: {e}\n{traceback.format_exc()}", also_print=True)
        sys.exit(1)
    finally:
        safe_log("=== Hotkey service stopped ===", also_print=True)