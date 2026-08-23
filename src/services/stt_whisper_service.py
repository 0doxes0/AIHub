# src/services/stt_whisper_service.py
import os
import wave
os.environ["KMP_DUPLICATE_LIB_OK"] = "TRUE"
import zerorpc
import numpy as np
from faster_whisper import WhisperModel
import time
import base64

TRANSCRIPTION_BLOCKLIST = {
    "Thank you.",
    "Thank you very much.",
    "Thanks for watching.",
    "Thank you for watching.",
    "Thank you for watching!",
    "Thanks for watching!",
    "Thank you very much. Thank you."
    "ご視聴ありがとうございました",
    "ご視聴ありがとうございました。",
    "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目",
    "I'll see you next time. Bye.",
    "See you next time. Bye.",
    "Thanks for watching. Bye.",
    "Thanks for watching. Bye!",
    "Hold on, no! And I expected it to be done. When we get back to the 강 Release this made up卡 we'll see if there's anything we can do. I wanted to interview you a little, but I wanted to do it with you. I'll be right back rest of you!",
}

# --- 高精度日志探针 ---
def log_event(event_name: str):
    """记录带有高精度时间戳的事件。"""
    timestamp = time.perf_counter()
    print(f"[Whisper-PROBE] {timestamp:.4f} - {event_name}", flush=True)

class WhisperService:
    def __init__(self, model_size="large-v3", device="cuda", compute_type="float16"):
        """
        初始化时加载模型。这是一个耗时操作，只在服务启动时执行一次。
        """
        log_event("MODEL_LOADING_START")
        print(f"[Whisper Service] 正在加载模型 {model_size} 到设备 {device}...", flush=True)
        self.model = WhisperModel(model_size, device=device, compute_type=compute_type)
        print("[Whisper Service] 模型加载完成。", flush=True)
        log_event("MODEL_LOADING_END")
        
        self.blocklist = TRANSCRIPTION_BLOCKLIST
        print(f"[Whisper Service] 已加载 {len(self.blocklist)} 条转录过滤规则。")

    def transcribe(self, audio_data_b64: str) -> str:
        try:
            log_event("TRANSCRIPTION_TASK_RECEIVED")
            
            audio_bytes = base64.b64decode(audio_data_b64)
            
            """
            # 2. 保存到WAV文件，用时间戳命名
            timestamp_str = f"{time.time():.0f}"
            wav_filename = f"debug_audio_{timestamp_str}.wav"
            with wave.open(wav_filename, 'wb') as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2) # 16-bit
                wf.setframerate(16000) # RealtimeSTT 内部重采样到 16k
                wf.writeframes(audio_bytes)
            log_event(f"AUDIO_DATA_SAVED_TO_WAV: {wav_filename}")
            """
            
            # 1. 首先，将接收到的字节流正确地解析为 int16 数组
            audio_int16 = np.frombuffer(audio_bytes, dtype=np.int16)

            # 2. 然后，在这里，在最后一刻，将其转换为模型需要的 float32 格式并归一化
            audio_float32 = audio_int16.astype(np.float32) / 32768.0

            # --- 诊断探针 ---
            log_event(f"DECODED_AUDIO_FOR_WHISPER - Dtype: {audio_float32.dtype}, Shape: {audio_float32.shape}, Max: {np.max(audio_float32)}, Min: {np.min(audio_float32)}")

            # --- 将修正后的数据喂给模型 ---
            segments, info = self.model.transcribe(audio_float32, beam_size=5)
            
            result_text = "".join(seg.text for seg in segments).strip()
            if result_text in self.blocklist:
                log_event(f"TRANSCRIPTION_BLOCKED (Result: '{result_text}')")
                return "" # 如果是垃圾内容，返回空字符串
            
            log_event(f"TRANSCRIPTION_TASK_FINISHED (Result: '{result_text[:50]}...')")
            
            return result_text

        except Exception as e:
            print(f"[Whisper Service] 转写时发生错误: {e}", flush=True)
            log_event(f"TRANSCRIPTION_TASK_FAILED: {e}")
            # 将具体的错误信息返回，以便在UI上看到
            return f"Error during transcription: {e}"

if __name__ == "__main__":
    import sys
    # 从命令行参数获取模型，默认为 large-v3
    MODEL_SIZE = sys.argv[1] if len(sys.argv) > 1 else "large-v3"
    DEVICE = "cuda"
    COMPUTE_TYPE = "float16"
    PORT = 4245 

    print(f"[Whisper Service] Starting with model: {MODEL_SIZE}")

    # 1. 实例化服务
    service = WhisperService(
        model_size=MODEL_SIZE,
        device=DEVICE,
        compute_type=COMPUTE_TYPE
    )


    # 2. 创建 ZeroRPC 服务器
    server = zerorpc.Server(service)
    server.bind(f"tcp://0.0.0.0:{PORT}")
    
    print(f"[Whisper Service] 已启动，正在监听端口 {PORT}...", flush=True)

    # 3. 运行服务器
    server.run()