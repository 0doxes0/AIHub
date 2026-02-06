# src/services/tts_service.py
import json
import os

import pyaudio
os.environ["KMP_DUPLICATE_LIB_OK"] = "TRUE"
import threading
import time
import queue # <--- 使用标准的、线程安全的 queue
import zerorpc
from RealtimeTTS import TextToAudioStream, KokoroEngine
import numpy as np
import pyrubberband as pyrb
from pydub import AudioSegment
import re

RBARGS_OPTIMIZED = {
    '-3': '', # 启用 R3 引擎，提供更好的音质
    '-F': '', # 启用共振峰保留，对语音的自然度和辨识度至关重要
}
PYDUB_SAMPLE_WIDTH = 2
PLAYBACK_CHUNK_SIZE = 2048 # Increased for smoother playback
RATE = 24000
CHANNELS = 1
SAMPLE_WIDTH = 2

class TTSService:
    def __init__(self):
        print("[TTS Player] 正在初始化引擎...", flush=True)
        self.engine = KokoroEngine(debug=False)
        self.stream = TextToAudioStream(self.engine)
        
        self.voices = {
            'zh': "0.8*zf_xiaoyi + 0.1*af_heart + 0.1*jf_alpha",
            'en': "0.4*af_heart + 0.5*zf_xiaoyi + 0.1*jf_alpha",
            'ja': "0.4*jf_alpha + 0.5*zf_xiaoyi + 0.1*af_heart",
        }
        self.engine.set_speed(1.26)
        
        # --- 状态管理 ---
        self.playlist = []
        self.current_index = -1
        self.player_thread = None
        self.lock = threading.Lock() # 用于保护 playlist 的修改
        
        # --- 缓存最新状态 ---
        self.last_reported_status = {'state': 'IDLE', 'current_index': -1, 'total_sentences': 0}

        # --- 更可靠的信号机制 ---
        self._stop_event = threading.Event()  # 用于完全停止循环
        self._pause_event = threading.Event() # 用于暂停/继续

        # --- 防火墙核心：RPC 任务队列 ---
        self.rpc_task_queue = queue.Queue()
        self.rpc_worker_thread = threading.Thread(target=self._rpc_worker, daemon=True)
        self.rpc_worker_thread.start()

        # 预热
        self.engine.set_voice(self.voices['zh'])
        self.stream.feed("心引擎已启动").play()
        print("[TTS Player] 引擎已加载，准备就绪。", flush=True)
        
        self.settings = {}
        
        self.p = pyaudio.PyAudio()
        self.pyaudio_stream = self.p.open(format=self.p.get_format_from_width(SAMPLE_WIDTH),
                                          channels=CHANNELS,
                                          rate=RATE,
                                          output=True)
        
        
    def update_settings(self, audio_settings: dict):
        """[RPC 方法] 更新服务的音频设置。"""
        print(f"[TTS Player-DEBUG] 收到设置更新 (RPC): {json.dumps(audio_settings, indent=2, ensure_ascii=False)}", flush=True)
        self.update_settings_internal(audio_settings) # 调用内部方法进行实际更新
        return "OK"
    
    def update_settings_internal(self, audio_settings: dict):
        """内部方法，由 RPC worker 或外部 RPC 调用，用于原地更新 self.settings。"""
        with self.lock: # 使用锁保护对 self.settings 的原地修改
            self.settings.clear()       # 清空旧内容
            self.settings.update(audio_settings) # 导入新内容
        print(f"[TTS Player] 内部设置已更新。self.settings 对象ID: {id(self.settings)}", flush=True)

    # 用于高亮的回调
    def _report_highlight(self, segment_id: str):
        """将高亮任务放入RPC队列。"""
        self.rpc_task_queue.put(('report_tts_highlight', segment_id))

    def _rpc_worker(self): # 现在接收 TTSService 实例
        """
        [原生线程] 独立的 RPC 工作线程，从不与 gevent 直接交互。
        这是从 stt_service.py 复制过来的、经过验证的模式。
        """
        conductor_client = None

        def connect_to_conductor():
            nonlocal conductor_client
            try:
                if conductor_client: conductor_client.close()
                conductor_client = zerorpc.Client(timeout=10, heartbeat=5)
                conductor_client.connect("tcp://127.0.0.1:4244")
                conductor_client._zerorpc_ping()
                print("[TTS RPC Worker] 已连接到 Conductor。", flush=True)
                
                # --- 核心修复：成功连接后，主动拉取初始设置 ---
                print("[TTS RPC Worker] 正在请求 Conductor 获取初始音频设置...", flush=True)
                initial_audio_settings = conductor_client.get_audio_settings()
                self.update_settings_internal(initial_audio_settings)
                print("[TTS RPC Worker] 初始音频设置已从 Conductor 获取并应用。", flush=True)
                # --- 修复结束 ---
                
                return True
            except Exception as e:
                print(f"[TTS RPC Worker] 连接 Conductor 失败: {e}", flush=True)
                conductor_client = None
                return False

        while True:
            try:
                method_name, *args = self.rpc_task_queue.get()
                if not conductor_client:
                    if not connect_to_conductor(): # 尝试连接，如果失败则重试
                        time.sleep(2)
                        continue
                
                print(f"[TTS RPC Worker] 正在执行 RPC 调用: {method_name}", flush=True)
                getattr(conductor_client, method_name)(*args)

            except (zerorpc.LostRemote, zerorpc.TimeoutExpired):
                print("[TTS RPC Worker] 与 Conductor 的连接丢失，将尝试重连。", flush=True)
                conductor_client = None # 强制下次循环时重连
            except Exception as e:
                print(f"[TTS RPC Worker] 处理任务时发生未知错误: {e}", flush=True)
                conductor_client = None
                time.sleep(1)

    def _report_status(self):
        """
        [任意线程可调用] 将报告状态的任务放入队列，而不是直接调用。
        """
        status_data = {
            'state': self.state,
            'current_index': self.current_index,
            'total_sentences': len(self.playlist)
        }
        self.rpc_task_queue.put(('report_tts_status', status_data))
        print(f"  [TTS Player][REPORT] 报告任务已入队: {status_data}", flush=True)

    def _start_player_thread(self, start_index: int):
        """
        [新增] 统一的、健壮的播放线程启动器。
        它负责清理旧线程、设置新状态并启动播放循环。
        """
        with self.lock:
            # 1. 确保任何旧的播放线程都被彻底停止
            if self.player_thread and self.player_thread.is_alive():
                self._stop_event.set()
                self._pause_event.set()  # 解除可能存在的暂停阻塞，以便线程能响应停止信号
                self.stream.stop()
                self.player_thread.join(timeout=0.5)

            # 2. 验证起始索引的有效性
            if start_index >= len(self.playlist) or not self.playlist:
                self._report_status_explicit('IDLE', -1, 0)
                return

            # 3. 设置新线程的状态
            self.current_index = start_index
            self._stop_event.clear()
            self._pause_event.set()  # 确保新线程开始时不是暂停状态

            # 4. 启动新线程
            self.player_thread = threading.Thread(target=self._player_loop, daemon=True)
            self.player_thread.start()
            
    def _player_loop(self):
        """
        [CORRECTED v2] This single loop handles the entire pipeline per sentence.
        """
        print(f"[TTS-PlayerLoop] Thread started, initial index: {self.current_index}", flush=True)
        try:
            while not self._stop_event.is_set() and self.current_index < len(self.playlist):
                self._pause_event.wait()
                if self._stop_event.is_set(): break

                with self.lock:
                    segment = self.playlist[self.current_index]

                # FIX #1: Report highlight at the correct time.
                self._report_highlight(segment['id'])
                self._report_status_explicit('PLAYING', self.current_index, len(self.playlist))

                # Synthesize the FULL sentence into memory.
                segment_chunks = []
                lang = segment.get('lang', 'zh')
                speed = self.settings.get('synthesis_speeds', {}).get(lang, 1.26)
                voice = self.voices.get(lang, self.voices['zh'])
                
                self.engine.set_speed(speed)
                self.engine.set_voice(voice)
                
                # The object is `self.stream`, not `self.stream_synthesizer`. My mistake.
                self.stream.feed(segment['text']).play(
                    muted=True, 
                    on_audio_chunk=segment_chunks.append
                )
                
                if not segment_chunks or self._stop_event.is_set():
                    with self.lock: self.current_index += 1
                    continue
                
                full_audio_bytes = b''.join(segment_chunks)

                # FIX #2: Process the FULL audio data.
                audio_segment = AudioSegment(data=full_audio_bytes, sample_width=PYDUB_SAMPLE_WIDTH, frame_rate=RATE, channels=CHANNELS)
                
                volume = self.settings.get('global_volume', 1.0)
                db_change = 40 * np.log10(volume) if volume > 0 else -100
                processed_segment = audio_segment + db_change

                playback_rate = self.settings.get('global_playback_rate', 1.0)
                print(f"[TTS Player-DEBUG] before if _player_loop 中使用的 playback_rate: {playback_rate}", flush=True)
                if playback_rate != 1.0:
                    # 1. 转换为 Numpy 数组 (int16)
                    y_int16 = np.array(processed_segment.get_array_of_samples())

                    # 2. 【关键修复】归一化为 float32，范围 [-1.0, 1.0]
                    y_float32 = y_int16.astype(np.float32) / 32767.0

                    print(f"[TTS Player-DEBUG] in if _player_loop 中使用的 playback_rate: {playback_rate}", flush=True)
                    # 3. 【关键修复】使用优化的参数调用 pyrubberband
                    rbargs_for_this_call = RBARGS_OPTIMIZED.copy()
                    y_stretch = pyrb.time_stretch(y_float32, RATE, playback_rate, rbargs=rbargs_for_this_call)
                    
                    expected_length = int(len(y_float32) / playback_rate)
                    print(f"[TTS Player-DEBUG] pyrubberband 输出数组长度: {len(y_stretch)}. 预期长度 (基于 {playback_rate}x): {expected_length}", flush=True)
                    if abs(len(y_stretch) - expected_length) > 10: # 允许少量误差
                         print(f"[TTS Player-DEBUG] 警告: pyrubberband 输出长度与预期不符！实际效果可能错误。", flush=True)
                    
                    # 4. 【关键修复】进行输出前的削波保护
                    max_val = np.max(np.abs(y_stretch))
                    if max_val > 1.0:
                        y_stretch = y_stretch / max_val
                    
                    # 5. 转换回 int16 字节流
                    processed_bytes = (y_stretch * 32767.0).astype(np.int16).tobytes()
                else:
                    # 如果速率为1，则不需要拉伸，直接使用调整音量后的数据
                    processed_bytes = processed_segment.raw_data

                # Play the processed audio in chunks.
                for i in range(0, len(processed_bytes), PLAYBACK_CHUNK_SIZE):
                    if self._stop_event.is_set(): break
                    self._pause_event.wait()
                    chunk = processed_bytes[i:i+PLAYBACK_CHUNK_SIZE]
                    self.pyaudio_stream.write(chunk)

                # Move to the next sentence.
                if not self._stop_event.is_set():
                    with self.lock:
                        self.current_index += 1
        
        except Exception as e:
            print(f"[TTS-PlayerLoop][FATAL] Player thread crashed: {e}", flush=True)
        finally:
            print("[TTS-PlayerLoop] Thread finished.", flush=True)
            if not self._stop_event.is_set():
                self._report_status_explicit('IDLE', -1, 0)

    def _report_status_explicit(self, state, index, total):
        """一个明确的、不依赖 self.state 的状态报告方法"""
        status_data = {'state': state, 'current_index': index, 'total_sentences': total}
        
        # --- 新增: 更新缓存 ---
        with self.lock:
            self.last_reported_status = status_data

        print(f"[TTS-DEBUG] 准备报告状态: {status_data}", flush=True)
        self.rpc_task_queue.put(('report_tts_status', status_data))
        
    def get_status(self):
        """[RPC 方法] 返回当前播放器的最新缓存状态。"""
        with self.lock:
            return self.last_reported_status

    # --- 公共 RPC 命令接口 ---
    def load_and_play(self, segments: list):
        """
        RPC方法，现在接收一个 segment 对象的列表。
        例如: [{'id': 'seg-0', 'text': '...'}, ...]
        """
        print(f"[TTS Player] RPC 'load_and_play' 已调用，收到 {len(segments)} 个片段。", flush=True)
        with self.lock:
            # 停止任何正在运行的旧线程
            if self.player_thread and self.player_thread.is_alive():
                self.state = 'IDLE' # 向旧线程发出信号
                self.stream.stop()
                self.player_thread.join(timeout=0.5)

            self.playlist = segments
            if not self.playlist:
                self.state = 'IDLE'
                self._report_status()
                return "OK"

            self.state = 'PLAYING'
            self.current_index = 0 # 从第一个开始
            self.player_thread = threading.Thread(target=self._player_loop, daemon=True)
            self.player_thread.start()
        return "OK"
    
    def load_and_play_from_json(self, json_payload: str):
        """
        RPC方法，加载新的播放列表，并从头开始播放。
        """
        print(f"[TTS Player] RPC 'load_and_play_from_json' 已调用。", flush=True)
        try:
            segments = json.loads(json_payload)
            if not isinstance(segments, list): raise ValueError("Payload is not a list")
        except (json.JSONDecodeError, ValueError) as e:
            print(f"[TTS Player-FATAL] JSON 解码失败或数据格式错误: {e}", flush=True)
            return "ERROR: JSON DECODE FAILED"

        with self.lock:
            self.playlist = segments
        
        # 播放列表的第一项的 ID 是 "frag-0"
        return self.seek_and_play(segment_id="frag-0")
    
    def seek_and_play(self, segment_id: str):
        """
        [DEFINITIVE FIX] Finds the target segment, correctly sets the state,
        and starts the single _player_loop thread.
        """
        print(f"[TTS Player] RPC 'seek_and_play' called, target ID: {segment_id}.", flush=True)
        
        # --- State Preparation ---
        with self.lock:
            try:
                # Find the index for the given segment_id
                target_index = next(i for i, seg in enumerate(self.playlist) if seg.get('id') == segment_id)
            except StopIteration:
                print(f"[TTS Player][WARN] Segment ID not found: {segment_id}", flush=True)
                return "ERROR: SEGMENT ID NOT FOUND"

        # --- Thread Management ---
        # 1. Stop any old thread that might be running.
        if self.player_thread and self.player_thread.is_alive():
            self._stop_event.set()
            self._pause_event.set()
            self.stream.stop()
            self.player_thread.join(timeout=0.5)

        # 2. Set the state for the NEW thread. This is the critical step.
        self.current_index = target_index # Set the index BEFORE starting the thread.
        self._stop_event.clear()
        self._pause_event.set()
        
        # 3. Spawn the new thread, which will now pick up the correct current_index.
        self.player_thread = threading.Thread(target=self._player_loop, daemon=True)
        self.player_thread.start()
        
        return "OK"
    
    def pause(self):
        if self.player_thread and self.player_thread.is_alive():
            self._pause_event.clear()
            self.stream.stop()
            self._report_status_explicit('PAUSED', self.current_index, len(self.playlist))
        return "OK"

    def resume(self):
        """
        [最终修正] resume 现在严格按照约定，调用 seek_and_play。
        """
        with self.lock:
            if not self.playlist or self.current_index < 0 or self.current_index >= len(self.playlist):
                return "OK" # 无效状态，不执行任何操作
            segment_id_to_resume = self.playlist[self.current_index]['id']
        
        print(f"[TTS Player] 请求继续播放，将跳转到当前片段: {segment_id_to_resume}")
        return self.seek_and_play(segment_id=segment_id_to_resume)

    def stop(self):
        """
        [重写] 彻底停止播放。
        """
        print("[TTS Player] 请求停止播放...")
        if self.player_thread and self.player_thread.is_alive():
            self._stop_event.set()   # 发送停止信号
            self._pause_event.set()  # 确保如果线程在暂停状态，能继续运行以便检测到停止信号
            self.stream.stop()       # 立即中断任何音频流
            self.player_thread.join(timeout=1.0) # 等待线程优雅退出
        
        with self.lock:
            self.playlist = []
            self.current_index = -1
        
        # 停止后，状态必须明确报告为IDLE
        self._report_status_explicit('IDLE', -1, 0)
        print("[TTS Player] 播放已停止。")
        return "OK"
    
tts_player = TTSService()

def load_and_play(segments: list):
    return tts_player.load_and_play(segments)

def load_and_play_from_json(json_payload: str):
    return tts_player.load_and_play_from_json(json_payload)

def seek_and_play(start_index: int):
    return tts_player.seek_and_play(start_index)

def pause():
    return tts_player.pause()

def resume():
    return tts_player.resume()

def stop():
    return tts_player.stop()

if __name__ == "__main__":
    # 确保 get_status 被暴露
    exposed_methods = {
        "load_and_play_from_json": load_and_play_from_json,
        "seek_and_play": seek_and_play,
        "pause": pause,
        "resume": resume,
        "stop": stop,
        "update_settings": tts_player.update_settings,
        "get_status": tts_player.get_status,
    }
    server = zerorpc.Server(exposed_methods)
    server.bind("tcp://0.0.0.0:4243")
    print("TTS Player Service (Wrapper Mode) 正在监听端口 4243...")
    server.run()
    