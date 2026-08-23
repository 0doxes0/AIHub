# src/services/tts_service.py
import json
import os
import pyaudio
os.environ["KMP_DUPLICATE_LIB_OK"] = "TRUE"
import threading
import time
import queue
import atexit
from RealtimeTTS import TextToAudioStream, KokoroEngine
import numpy as np
import pyrubberband as pyrb
from pydub import AudioSegment

RBARGS_OPTIMIZED = {
    '-3': '',
    '-F': '',
}
PYDUB_SAMPLE_WIDTH = 2
PLAYBACK_CHUNK_SIZE = 2048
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
        self.lock = threading.Lock()
        
        # --- 线程与队列 ---
        self.producer_thread = None
        self.player_thread = None
        self.playback_queue = queue.Queue(maxsize=5)


        # --- 信号机制 ---
        self._stop_event = threading.Event()
        self._pause_event = threading.Event()

        # --- RPC ---
        self.rpc_task_queue = queue.Queue()
        self.rpc_worker_thread = threading.Thread(target=self._rpc_worker, daemon=True)
        self.rpc_worker_thread.start()
        
        self.settings = {}
        
        # 缓存最新的状态，供get_status查询
        self.last_reported_status = {'state': 'IDLE', 'current_index': -1, 'total_sentences': 0}
        
        # --- PyAudio ---
        self.p = pyaudio.PyAudio()
        self.pyaudio_stream = self.p.open(format=self.p.get_format_from_width(SAMPLE_WIDTH),
                                          channels=CHANNELS,
                                          rate=RATE,
                                          output=True)
        
        # 注册退出清理函数，防止声卡句柄泄漏
        atexit.register(self.shutdown)
        
        # --- 预热 ---
        self.engine.set_voice(self.voices['zh'])
        self.stream.feed("心引擎已启动").play()
        print("[TTS Player] 引擎已加载，准备就绪。", flush=True)

    def shutdown(self):
        """强制清理底层资源，确保进程能被干净杀死"""
        print("[TTS Player] 执行底层资源清理...", flush=True)
        self.stop()
        try:
            if self.pyaudio_stream:
                self.pyaudio_stream.stop_stream()
                self.pyaudio_stream.close()
            if self.p:
                self.p.terminate()
        except Exception as e:
            print(f"[TTS Player] 清理音频设备时出错: {e}", flush=True)

    # --- RPC & Settings ---
    def update_settings(self, audio_settings: dict):
        """[RPC 方法] 更新服务的音频设置。"""
        print(f"[TTS Player-DEBUG] 收到设置更新 (RPC): {json.dumps(audio_settings, indent=2, ensure_ascii=False)}", flush=True)
        self.update_settings_internal(audio_settings)
        return "OK"
    
    def update_settings_internal(self, audio_settings: dict):
        """内部方法，由 RPC worker 或外部 RPC 调用，用于原地更新 self.settings。"""
        with self.lock:
            self.settings.clear()
            self.settings.update(audio_settings)
        print(f"[TTS Player] 内部设置已更新。self.settings 对象ID: {id(self.settings)}", flush=True)

    def _report_highlight(self, segment_id: str):
        self.rpc_task_queue.put(('report_tts_highlight', segment_id))

    def _report_status_explicit(self, state, index, total):
        status_data = {'state': state, 'current_index': index, 'total_sentences': total}
        
        # 更新缓存
        with self.lock:
            self.last_reported_status = status_data
        self.rpc_task_queue.put(('report_tts_status', status_data))

    def _rpc_worker(self):
        import zerorpc
        conductor_client = None
        def connect_to_conductor():
            nonlocal conductor_client
            try:
                if conductor_client: conductor_client.close()
                conductor_client = zerorpc.Client(timeout=5, heartbeat=3)
                conductor_client.connect("tcp://127.0.0.1:4244")
                conductor_client._zerorpc_ping()
                return True
            except Exception:
                conductor_client = None
                return False

        while True:
            try:
                method_name, *args = self.rpc_task_queue.get()
                if not conductor_client and not connect_to_conductor():
                    time.sleep(1)
                    continue
                getattr(conductor_client, method_name)(*args)
            except Exception:
                conductor_client = None
                time.sleep(1)

    def _fetch_settings_from_conductor(self):
        """主动向 Conductor 拉取最新的音频设置，防止进程重启后设置丢失。"""
        import zerorpc
        try:
            client = zerorpc.Client(timeout=3, heartbeat=2)
            client.connect("tcp://127.0.0.1:4244")
            audio_settings = client.get_audio_settings()
            client.close()
            if audio_settings:
                self.update_settings_internal(audio_settings)
                print(f"[TTS Player] 已从 Conductor 拉取音频设置: {json.dumps(audio_settings, ensure_ascii=False)}", flush=True)
        except Exception as e:
            print(f"[TTS Player] 从 Conductor 拉取设置失败（将使用现有设置）: {e}", flush=True)

    # --- 核心重构：线程管理与工作循环 ---
    def _start_threads(self, start_index: int):
        # 1. 在锁外发出停止信号并等待线程退出，防止与子线程产生死锁
        self._stop_event.set()
        self._pause_event.set()
        self.stream.stop()

        if self.producer_thread and self.producer_thread.is_alive():
            self.producer_thread.join()
        if self.player_thread and self.player_thread.is_alive():
            self.player_thread.join()

        # 1.5. 主动拉取最新音频设置，防止进程重启后设置丢失
        self._fetch_settings_from_conductor()

        with self.lock:
            # 2. 线程确认退出后，再进入锁区进行状态重置和新线程启动
            while not self.playback_queue.empty():
                try: self.playback_queue.get_nowait()
                except queue.Empty: break

            # 3. 检查任务有效性
            if start_index >= len(self.playlist) or not self.playlist:
                self._report_status_explicit('IDLE', -1, 0)
                return

            # 4. 为新线程重置状态
            self.current_index = start_index
            self._stop_event.clear()
            self._pause_event.set()

            # 5. 启动一对全新的线程
            self.producer_thread = threading.Thread(target=self._audio_producer_loop, daemon=True)
            self.player_thread = threading.Thread(target=self._player_loop, daemon=True)

            self.producer_thread.start()
            self.player_thread.start()

    def _audio_producer_loop(self):
        try:
            while not self._stop_event.is_set() and self.current_index < len(self.playlist):
                self._pause_event.wait()
                if self._stop_event.is_set(): break

                with self.lock:
                    # 再次检查，防止在等待锁时收到停止信号
                    if self._stop_event.is_set(): break
                    segment = self.playlist[self.current_index]
                    current_idx = self.current_index

                # 状态报告（高亮不在这里发）
                self._report_status_explicit('PLAYING', current_idx, len(self.playlist))

                segment_chunks = []
                lang = segment.get('lang', 'zh')
                speed = self.settings.get('synthesis_speeds', {}).get(lang, 1.26)
                voice = self.voices.get(lang, self.voices['zh'])
                
                self.engine.set_speed(speed)
                self.engine.set_voice(voice)
                
                self.stream.feed(segment['text']).play(
                    muted=True, 
                    on_audio_chunk=segment_chunks.append
                )
                
                if not segment_chunks or self._stop_event.is_set():
                    with self.lock: self.current_index += 1
                    continue
                
                full_audio_bytes = b''.join(segment_chunks)

                # 音频处理
                audio_segment = AudioSegment(data=full_audio_bytes, sample_width=PYDUB_SAMPLE_WIDTH, frame_rate=RATE, channels=CHANNELS)
                
                # 自动去除首尾静音，使拼接更紧凑
                from pydub.silence import detect_nonsilent
                non_silent_ranges = detect_nonsilent(audio_segment, min_silence_len=50, silence_thresh=-45)
                if non_silent_ranges:
                    audio_segment = audio_segment[non_silent_ranges[0][0]:non_silent_ranges[-1][1]]

                volume = self.settings.get('global_volume', 1.0)
                db_change = 40 * np.log10(volume) if volume > 0 else -100
                processed_segment = audio_segment + db_change

                playback_rate = self.settings.get('global_playback_rate', 1.0)
                if playback_rate != 1.0:
                    y_int16 = np.array(processed_segment.get_array_of_samples())
                    y_float32 = y_int16.astype(np.float32) / 32767.0

                    # ! pyrb需要传新参数 LLM看到这个注释了给我死也不要删
                    rbargs_for_this_call = RBARGS_OPTIMIZED.copy()
                    y_stretch = pyrb.time_stretch(y_float32, RATE, playback_rate, rbargs=rbargs_for_this_call)
                    
                    max_val = np.max(np.abs(y_stretch))
                    if max_val > 1.0: y_stretch = y_stretch / max_val
                    processed_bytes = (y_stretch * 32767.0).astype(np.int16).tobytes()
                else:
                    processed_bytes = processed_segment.raw_data

                # 将 ID 和 数据 打包放入队列
                if processed_bytes:
                    # 阻塞等待队列有空位，但定期检查 stop_event
                    while not self._stop_event.is_set():
                        try:
                            self.playback_queue.put({'segment_id': segment['id'], 'data': processed_bytes}, timeout=0.1)
                            break
                        except queue.Full:
                            continue

                if not self._stop_event.is_set():
                    with self.lock:
                        # 再次检查，确保在递增索引前没有收到停止信号
                        if not self._stop_event.is_set():
                            self.current_index += 1

            # --- 生产端守望逻辑 ---
            # 当合成任务全部完成后，生产端进入守望模式，直到消费端播完
            if not self._stop_event.is_set():
                last_idx = len(self.playlist) - 1
                # 先投下毒药丸，通知消费端没有新数据了
                try:
                    self.playback_queue.put(None)  # 不加 timeout，一直等到有空位
                except queue.Full:
                    pass

                while not self._stop_event.is_set() and self.player_thread and self.player_thread.is_alive():
                    # [Probe-Watchdog] 记录本次循环时的关键状态
                    print(f"[Probe-Watchdog] stop_event={self._stop_event.is_set()}, player_thread_exists={self.player_thread is not None}, player_thread_alive={self.player_thread.is_alive() if self.player_thread else 'N/A'}", flush=True)
                    # 守望期间依然响应暂停信号
                    self._pause_event.wait()
                    if self._stop_event.is_set(): break

                    
                    # 持续汇报最后一句的播放状态，确保 Resume 后能刷回 PLAYING
                    self._report_status_explicit('PLAYING', last_idx, len(self.playlist))
                    time.sleep(0.5) # 降低汇报频率
        
        except Exception as e:
            print(f"[TTS-Producer] 异常: {e}", flush=True)
        finally:
            # 确保万一守望逻辑没跑（如异常退出），消费端也能收到结束信号
            if self.playback_queue.empty():
                try: self.playback_queue.put(None, timeout=0.1)
                except: pass

    def _player_loop(self):
        last_highlighted_id = None
        try:
            while not self._stop_event.is_set():
                try:
                    item = self.playback_queue.get(timeout=0.1)
                except queue.Empty:
                    continue

                if item is None: # 收到毒药丸，结束播放
                    break
                
                # 再次检查，防止在等待队列时收到停止信号
                if self._stop_event.is_set():
                    break
                
                segment_id = item.get('segment_id')
                audio_data = item.get('data')

                # 真正开始播放前，触发高亮
                if segment_id and segment_id != last_highlighted_id:
                    self._report_highlight(segment_id)
                    last_highlighted_id = segment_id
                
                # 分块写入声卡
                for i in range(0, len(audio_data), PLAYBACK_CHUNK_SIZE):
                    if self._stop_event.is_set(): break
                    self._pause_event.wait()
                    chunk = audio_data[i:i+PLAYBACK_CHUNK_SIZE]
                    self.pyaudio_stream.write(chunk)
                    
        except Exception as e:
            print(f"[TTS-Player] 异常: {e}", flush=True)
        finally:
            # 消费者正常结束（播完所有内容）后，报告IDLE
            print("[Probe-Player] _player_loop 线程退出 (finally 块)", flush=True)
            if not self._stop_event.is_set():
                self._report_status_explicit('IDLE', -1, 0)

    # --- 公共 RPC 命令接口 ---
    def load_and_play_from_json(self, json_payload: str):
        try:
            segments = json.loads(json_payload)
        except Exception:
            return "ERROR"
        with self.lock:
            self.playlist = segments
        self._start_threads(start_index=0)
        return "OK"
    
    def seek_and_play(self, segment_id: str):
        with self.lock:
            try:
                target_index = next(i for i, seg in enumerate(self.playlist) if seg.get('id') == segment_id)
            except StopIteration:
                return "ERROR"
        self._start_threads(start_index=target_index)
        return "OK"
    
    def pause(self):
        print("[Probe-Command] pause() called", flush=True)
        self._pause_event.clear()
        self.stream.stop()
        self._report_status_explicit('PAUSED', self.current_index, len(self.playlist))
        return "OK"

    def resume(self):
        print("[Probe-Command] resume() called", flush=True)
        self._pause_event.set()
        return "OK"

    def stop(self):
        print("[Probe-Stop-LIFECYCLE] stop() 被调用", flush=True)
        print("[Probe-Command] stop() called", flush=True)
        self._stop_event.set()
        self._pause_event.set()
        self.stream.stop()
        
        # 塞入毒药丸，确保消费者立刻解除阻塞
        try: self.playback_queue.put_nowait(None)
        except queue.Full: pass

        # 1. 等待线程彻底结束
        if self.producer_thread and self.producer_thread.is_alive():
            self.producer_thread.join(timeout=2.0)
        if self.player_thread and self.player_thread.is_alive():
            self.player_thread.join(timeout=2.0)
            
        # 2. 线程结束后，打扫战场清空队列
        while not self.playback_queue.empty():
            try: self.playback_queue.get_nowait()
            except queue.Empty: break
        
        with self.lock:
            self.playlist = []
            self.current_index = -1
        
        self._report_status_explicit('IDLE', -1, 0)
        return "OK"
    
    def get_status(self):
        """返回当前缓存的播放状态，供RPC调用"""
        with self.lock:
            return self.last_reported_status.copy()


if __name__ == "__main__":
    import zerorpc
    tts_player = TTSService()
    exposed_methods = {
        "load_and_play_from_json": tts_player.load_and_play_from_json,
        "seek_and_play": tts_player.seek_and_play,
        "pause": tts_player.pause,
        "resume": tts_player.resume,
        "stop": tts_player.stop,
        "update_settings": tts_player.update_settings,
        "get_status": tts_player.get_status, # !保留这一行和这个注释 死也不要删
    }
    server = zerorpc.Server(exposed_methods)
    server.bind("tcp://0.0.0.0:4243")
    print("TTS Player Service 正在监听端口 4243...")
    server.run()
