# src/services/stt_recorder_service.py
import pyaudio
import webrtcvad
import collections
import time
import sys
import base64
import numpy as np
import argparse

# --- 依赖与配置 ---
try:
    import torch
    # 尝试加载模型,如果失败则禁用 Silero
    silero_vad_model, _ = torch.hub.load(repo_or_dir='snakers4/silero-vad', model='silero_vad', onnx=True, trust_repo=True)
    SILERO_ENABLED = True # whisper (literal) 时可暂时关闭SILERO
    print("[Recorder] Silero VAD 加载成功.", file=sys.stderr, flush=True)
except Exception as e:
    print(f"[Recorder] Silero VAD 加载失败: {e}. 将仅使用 WebRTC VAD.", file=sys.stderr, flush=True)
    SILERO_ENABLED = False

FORMAT = pyaudio.paInt16
CHANNELS = 1
RATE = 16000
FRAME_DURATION_MS = 30
CHUNK_SIZE = int(RATE * FRAME_DURATION_MS / 1000)
SILERO_CHUNK_SIZE = 1024 # Silero VAD 期望的块大小(512 samples)

# --- 可调参数 ---
WEBRTC_SENSITIVITY = 3 # int 0-3,值越高越敏感
SILERO_SENSITIVITY = 0.5 # 值越低越敏感
POST_SPEECH_SILENCE_SECONDS = 1.2
MIN_LENGTH_OF_RECORDING = 0.35
PRE_SPEECH_BUFFER_SECONDS = 0.3 # 保留语音开始前0.3秒的音频

# --- 日志探针 ---
def log_event(event_name: str):
    timestamp = time.perf_counter()
    print(f"[Recorder-V9-PROBE] {timestamp:.4f} - {event_name}", file=sys.stderr, flush=True)

class RecorderService:
    def __init__(self, device_index=None):
        self.vad = webrtcvad.Vad(WEBRTC_SENSITIVITY)
        self.p = pyaudio.PyAudio()
        self.stream = None
        self.device_index = self._validate_device_index(device_index)
        
        self.is_speaking = False
        self.silence_start_time = None
        self.audio_frames = collections.deque()
        self.silero_byte_buffer = bytearray()
        
        buffer_size_in_chunks = int((RATE / CHUNK_SIZE) * PRE_SPEECH_BUFFER_SECONDS)
        self.pre_speech_buffer = collections.deque(maxlen=buffer_size_in_chunks)
        log_event(f"PRE_SPEECH_BUFFER_INITIALIZED (Size: {buffer_size_in_chunks} chunks / {PRE_SPEECH_BUFFER_SECONDS}s)")

    def _validate_device_index(self, index):
        if index is not None:
            try:
                if self.p.get_device_info_by_index(index)['maxInputChannels'] > 0:
                    return index
            except OSError:
                pass
        
        try:
            return self.p.get_default_input_device_info()['index']
        except IOError:
            log_event("FATAL: NO_INPUT_DEVICE_FOUND")
            sys.exit(1)

    def start_stream(self):
        log_event(f"STARTING_STREAM (Device: {self.device_index})")
        try:
            self.stream = self.p.open(
                format=FORMAT,
                channels=CHANNELS,
                rate=RATE,
                input=True,
                input_device_index=self.device_index,
                frames_per_buffer=CHUNK_SIZE
            )
            log_event("STREAM_STARTED_SUCCESSFULLY")
        except Exception as e:
            log_event(f"FATAL: STREAM_START_FAILED: {e}")
            sys.exit(1)

    def _is_speech(self, chunk_bytes: bytes) -> bool:
        """
        这个函数现在只负责 Silero VAD 的判断.
        它期望被喂入一个长度不定的字节块,并从中提取出标准的 512-sample 块进行判断.
        """
        if not SILERO_ENABLED:
            return False # 如果 Silero 没加载,就直接返回 False

        self.silero_byte_buffer.extend(chunk_bytes)
        
        is_speech_detected = False
        
        # 只要缓冲区里的数据足够一个标准块,就持续处理
        while len(self.silero_byte_buffer) >= SILERO_CHUNK_SIZE:
            # 取出第一个标准块
            chunk_512_bytes = self.silero_byte_buffer[:SILERO_CHUNK_SIZE]
            # 移除已处理的块
            self.silero_byte_buffer = self.silero_byte_buffer[SILERO_CHUNK_SIZE:]

            # 转换并判断
            audio_float32 = np.frombuffer(chunk_512_bytes, dtype=np.int16).astype(np.float32) / 32768.0
            try:
                vad_prob = silero_vad_model(torch.from_numpy(audio_float32), RATE).item()
                if vad_prob > SILERO_SENSITIVITY:
                    is_speech_detected = True
                    # 只要有一个块被认为是语音,就没必要再判断后续的块了
                    # 清空缓冲区,避免旧数据影响下次判断
                    self.silero_byte_buffer.clear()
                    break
            except Exception as e:
                log_event(f"SILERO_VAD_ERROR: {e}")
                # 发生错误时,保守地返回 False
                return False
        
        return is_speech_detected
    
    def run(self):
        self.start_stream()
        log_event("MAIN_LOOP_STARTED")
        while True:
            try:
                chunk_bytes = self.stream.read(CHUNK_SIZE)
                
                is_webrtc_speech = self.vad.is_speech(chunk_bytes, RATE)
                is_silero_speech = self._is_speech(chunk_bytes)
                is_speech_currently = is_webrtc_speech and not (SILERO_ENABLED ^ is_silero_speech)

                # --- 状态机控制逻辑 ---
                if is_speech_currently:
                    self.silence_start_time = None # 重置静音计时器
                    if not self.is_speaking:
                        # 从静音 -> 说话
                        log_event("VAD_SPEECH_START")
                        print("EVENT:VAD_START", flush=True)
                        self.is_speaking = True
                        
                        # --- 核心修改:执行拼接 ---
                        # 1. 将前置缓冲区的内容拼接到正式录音的开头
                        self.audio_frames.clear() # 确保 audio_frames 是空的
                        self.audio_frames.extend(list(self.pre_speech_buffer))
                        log_event(f"PRE_SPEECH_BUFFER_PREPENDED ({len(self.pre_speech_buffer)} chunks)")
                        
                        # 2. 清空前置缓冲区是deque(maxlen=...)的自动行为,但这里我们清一下以确保逻辑清晰
                        self.pre_speech_buffer.clear()
                
                elif self.is_speaking:
                    # 从说话 -> 静音
                    if self.silence_start_time is None:
                        self.silence_start_time = time.time()
                    
                    if time.time() - self.silence_start_time > POST_SPEECH_SILENCE_SECONDS:
                        log_event("VAD_SPEECH_END (Silence threshold met)")
                        print("EVENT:VAD_STOP", flush=True)
                        
                        full_audio_bytes = b''.join(list(self.audio_frames))
                        duration_seconds = len(full_audio_bytes) / (RATE * 2)

                        if duration_seconds >= MIN_LENGTH_OF_RECORDING:
                            audio_b64 = base64.b64encode(full_audio_bytes).decode('utf-8')
                            
                            print("---DATA_START---", flush=True)
                            print(audio_b64, flush=True)
                            print("---DATA_END---", flush=True)
                            log_event(f"AUDIO_DATA_SENT (Int16-bytes, Duration: {duration_seconds:.2f}s, Length: {len(full_audio_bytes)})")
                        
                        # 重置状态
                        self.is_speaking = False
                        self.audio_frames.clear()
                        self.silence_start_time = None
                        self.silero_byte_buffer.clear()

                # --- 逻辑重构 ---
                if self.is_speaking:
                    # 只要 is_speaking 为 True,就无条件累积所有音频帧
                    self.audio_frames.append(chunk_bytes)
                else:
                    # 如果不在说话状态,就将音频块喂给前置缓冲区
                    self.pre_speech_buffer.append(chunk_bytes)

            except IOError as e:
                log_event(f"PYAUDIO_IO_ERROR: {e}")
                pass
            except Exception as e:
                log_event(f"MAIN_LOOP_FATAL_ERROR: {e}")
                time.sleep(1)

    def stop(self):
        if self.stream:
            self.stream.stop_stream()
            self.stream.close()
        self.p.terminate()
        log_event("SERVICE_STOPPED")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description='STT Recorder Service')
    parser.add_argument('--silero-sensitivity', type=float, default=0.5,
                        help='Silero VAD sensitivity threshold (0.0-1.0, lower = more sensitive)')
    args = parser.parse_args()
    
    # 使用 CLI 参数覆盖默认 sensitivity
    SILERO_SENSITIVITY = args.silero_sensitivity
    log_event(f"SILERO_SENSITIVITY_SET_TO {SILERO_SENSITIVITY}")
    
    service = RecorderService()
    try:
        service.run()
    except KeyboardInterrupt:
        pass
    finally:
        service.stop()