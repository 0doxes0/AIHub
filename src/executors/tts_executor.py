# src/executors/tts_executor.py
import json
import zerorpc

class TTSExecutor:
    def __init__(self, conductor):
        self.conductor = conductor
        self.client = None
        self._initialize_client()
        print("[TTS Executor] 初始化完成，作为 TTS Player 的 RPC 代理。")

    def sync_with_config(self):
        """当配置变更时，如果切到 None，确保停止当前逻辑"""
        if self.conductor.global_settings.get('tts_model') == 'None':
            print("[TTS Executor] TTS is now disabled. RPC calls will be ignored.")


    def _initialize_client(self):
        """初始化或重连到 TTS Player Service。"""
        if self.client:
            self.client.close()
        try:
            self.client = zerorpc.Client(timeout=10, heartbeat=5)
            self.client.connect("tcp://127.0.0.1:4243")
            self.client._zerorpc_ping() # 验证连接
            print("[TTS Executor] 已连接到 TTS Player Service。")
        except Exception as e:
            print(f"[TTS Executor] 连接 TTS Player Service 失败: {e}")
            self.client = None

    def _execute_command(self, command, *args):
        """一个通用的命令执行器，包含重连逻辑。"""
        # 核心门禁：如果配置为 None，直接返回，不尝试任何 RPC
        if self.conductor.global_settings.get('tts_model') == 'None':
            return

        if not self.client:
            self._initialize_client()
        if not self.client:
            print(f"[TTS Executor] 无法执行命令 '{command}'，客户端未连接。")
            return

        try:
            # 所有调用都是非阻塞的，因为远程方法会立即返回
            getattr(self.client, command)(*args, async_=True)
        except Exception as e:
            print(f"[TTS Executor] 调用命令 '{command}' 时发生错误: {e}")
            self.client = None # 强制下次重连
            
    def update_settings(self, audio_settings: dict):
        """代理方法，将音频设置推送到远程 TTSService。"""
        self._execute_command('update_settings', audio_settings)
        
        
    def get_status(self) -> dict:
        """[新方法] 从远程服务同步获取状态。"""
        if not self.client:
            self._initialize_client()
        
        if not self.client:
            print("[TTS Executor] 无法获取状态，客户端未连接。")
            return {'state': 'IDLE', 'current_index': -1, 'total_sentences': 0}

        try:
            # 这是一个同步调用，它会等待结果返回
            return self.client.get_status()
        except Exception as e:
            print(f"[TTS Executor] get_status 调用失败: {e}")
            self.client = None # 强制下次重连
            return {'state': 'IDLE', 'current_index': -1, 'total_sentences': 0}

    # --- 代理方法 ---
    def load_and_play(self, segments: list):
        # 顶层门禁：如果 TTS 关了，连 stop 都不许叫，直接滚蛋
        if self.conductor.global_settings.get('tts_model') == 'None':
            return

        print(f"[TTSExecutor] 'load_and_play' method called. Segments count: {len(segments)}.", flush=True)
        
        # --- 核心修正：强制的“先停后播” ---
        # 1. 显式地通过RPC发送一个stop命令。这是一个独立的RPC调用。
        print("[TTSExecutor-DEBUG] Sending explicit STOP command via RPC before playing.", flush=True)
        self.stop() # self.stop() 内部会调用 self._execute_command('stop')

        # 2. 短暂等待，给stop命令处理留出时间。
        # 在gevent世界里，用gevent.sleep
        from gevent import sleep as gevent_sleep
        gevent_sleep(0.1)

        # 编码并发送播放命令
        try:
            json_payload = json.dumps(segments)
            self._execute_command('load_and_play_from_json', json_payload)
        except TypeError as e:
            print(f"[TTSExecutor-FATAL] 无法将 segments 序列化为 JSON: {e}", flush=True)

    def pause(self):
        self._execute_command('pause')

    def resume(self):
        self._execute_command('resume')

    def stop(self):
        self._execute_command('stop')
        
    def seek_and_play(self, segment_id: str):
        self._execute_command('seek_and_play', segment_id)