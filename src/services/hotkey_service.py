# src/services/hotkey_service.py
import keyboard
import sys
import time

# 一个简单的防抖函数
last_triggered = {}
def debounce(command, delay=0.5):
    now = time.time()
    if command in last_triggered and now - last_triggered[command] < delay:
        return False
    last_triggered[command] = now
    return True

def on_hotkey(command: str):
    """当热键被触发时,向标准输出打印命令,并立即刷新缓冲区."""
    if debounce(command):
        print(f"COMMAND:{command}", flush=True)

if __name__ == '__main__':
    try:
        # 使用 lambda 来传递参数
        keyboard.add_hotkey('alt+x', lambda: on_hotkey('execute_external_paste'))
        keyboard.add_hotkey('alt+s', lambda: on_hotkey('execute_send_message'))
        keyboard.add_hotkey('alt+q', lambda: on_hotkey('execute_tts_interrupt'))
        
        # 向 stderr 打印一条启动信息,以便在 main.log 中看到
        print("Hotkey service is running and listening...", file=sys.stderr, flush=True)
        
        # keyboard.wait() 是一个阻塞调用,它会使这个脚本一直运行
        keyboard.wait()
    except Exception as e:
        # 将任何错误打印到 stderr,这样主进程就能捕获到
        print(f"Hotkey service failed: {e}", file=sys.stderr, flush=True)
        sys.exit(1)