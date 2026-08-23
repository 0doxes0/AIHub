# src/executors/stt_executor.py
from gevent import spawn, sleep as gevent_sleep
from gevent.queue import Queue as GeventQueue
from gevent.lock import Semaphore
from gevent.subprocess import Popen, PIPE
import zerorpc
import sys

# --- 配置 ---
WHISPER_SERVICE_URL = "tcp://127.0.0.1:4245"

class STTExecutor:
    def __init__(self, to_conductor_queue: GeventQueue, stop_event, conductor):
        self.to_conductor_queue = to_conductor_queue
        self.stop_event = stop_event
        self.conductor = conductor
        self.process = None
        self.reader_greenlets = []

        # RPC 客户端,只连接到 Whisper Service
        self.whisper_client = zerorpc.Client(timeout=300, heartbeat=60)
        self.whisper_client.connect(WHISPER_SERVICE_URL)

        # --- 状态变量 ---
        self.is_listening = False
        self.processing_tasks = 0
        self.state_lock = Semaphore(1) # 用于保护状态变量的并发访问

    def _check_and_send_idle(self):
        """
        检查是否满足 IDLE 条件,如果满足则向 Conductor 发送信号.
        """
        with self.state_lock:
            if not self.is_listening and self.processing_tasks == 0:
                self.to_conductor_queue.put({'type': 'stt_state', 'state': 'IDLE'})

    def sync_with_config(self):
        """根据配置动态开关录音机子进程"""
        target_model = self.conductor.global_settings.get('stt_model', 'None')
        
        if target_model == 'None':
            if self.process:
                print("[STT Executor] Disabling STT: Terminating recorder process...")
                self.process.terminate()
                self.process = None
                # 强制 UI 回到 IDLE
                self.to_conductor_queue.put({'type': 'stt_state', 'state': 'IDLE'})
        else:
            if not self.process:
                print(f"[STT Executor] Enabling STT ({target_model}): Starting recorder process...")
                self._start_recorder()

    def _start_recorder(self):
        cmd = [sys.executable, "-u", "src/services/stt_recorder_service.py"]
        
        # 从设置中读取 Silero sensitivity，传递给子进程
        audio_settings = self.conductor.global_settings.get('audio', {})
        silero_sensitivity = audio_settings.get('silero_sensitivity', 0.5)
        cmd.extend(['--silero-sensitivity', str(silero_sensitivity)])
        
        self.process = Popen(cmd, stdout=PIPE, stderr=PIPE, text=True, bufsize=1, encoding='utf-8', errors='replace')
        print(f"[STT Executor] Recorder started (PID: {self.process.pid}, silero_sensitivity: {silero_sensitivity})")
        # 重新启动读取线程
        spawn(self._read_stdout)
        spawn(self._read_stderr)

    def restart_recorder(self):
        """重启录音机子进程（用于 sensitivity 等运行时参数变更时生效）"""
        if self.process:
            print("[STT Executor] Restarting recorder process for config change...")
            self.process.terminate()
            self.process = None
        self._start_recorder()

    def run(self):
        print("[STT Executor] Manager Greenlet started.")
        # 初始检查
        self.sync_with_config()
        # 保持存活,直到系统关闭
        self.stop_event.wait()
        if self.process:
            self.process.terminate()
        
    def _read_stdout(self):
        """异步读取子进程的标准输出,并解析协议"""
        in_data_block = False
        data_buffer = []

        for line in self.process.stdout:
            line = line.strip()
            
            if line == "---DATA_START---":
                in_data_block = True
                data_buffer = []
                continue

            if line == "---DATA_END---":
                if in_data_block:
                    in_data_block = False
                    full_b64_data = "".join(data_buffer)
                    if full_b64_data:
                        # 派生转录任务
                        spawn(self._process_transcription, full_b64_data)
                continue

            if in_data_block:
                data_buffer.append(line)
            elif line.startswith("EVENT:"):
                event_type = line.split(':', 1)[1]
                if event_type == "VAD_START":
                    with self.state_lock:
                        self.is_listening = True
                    self.to_conductor_queue.put({'type': 'stt_state', 'state': 'LISTENING'})
                elif event_type == "VAD_STOP":
                    with self.state_lock:
                        self.is_listening = False
                    self.to_conductor_queue.put({'type': 'stt_state', 'state': 'PROCESSING'})

    def _read_stderr(self):
        """异步读取子进程的标准错误 (日志)"""
        for line in self.process.stderr:
            print(f"[Recorder-Log] {line.strip()}", flush=True)

    def _process_transcription(self, audio_data_b64: str):
        """在独立的 Greenlet 中执行转录任务"""
        # 增加处理任务计数
        with self.state_lock:
            self.processing_tasks += 1
        
        try:
            transcribed_text = self.whisper_client.transcribe(audio_data_b64)
            if transcribed_text and transcribed_text.strip():
                 self.to_conductor_queue.put({'type': 'stt_result', 'text': transcribed_text})
        except Exception as e:
            self.to_conductor_queue.put({'type': 'stt_error', 'message': str(e)})
        finally:
            # 减少处理任务计数
            with self.state_lock:
                self.processing_tasks -= 1
            # 任务完成后,检查是否可以进入 IDLE
            self._check_and_send_idle()