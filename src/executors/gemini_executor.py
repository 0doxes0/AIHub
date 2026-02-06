# src/executors/gemini_executor.py
from gevent.queue import Empty as GeventEmpty
import time
import queue
import threading
import os
import sys
import json

from google import genai
from google.genai import types
from pathlib import Path

sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))
from config import GEMINI_API_KEY, SESSIONS_DIR

class LLMExecutor:
    def __init__(self, text_in_queue: queue.Queue, text_out_queue: queue.Queue, stop_event: threading.Event, socketio_instance=None):
        self.socketio = socketio_instance
        self.text_in_queue = text_in_queue      
        self.text_out_queue = text_out_queue    
        self.stop_event = stop_event
        self.client = None

    def _initialize_client(self):
        if self.client is None:
            self.client = genai.Client(api_key=GEMINI_API_KEY)
            print("[LLM Executor] Google GenAI Client (Gemini-3-Flash) 初始化完成。")

    def _convert_messages(self, openai_messages):
        """将 OpenAI 格式转换为 Gemini 格式，并处理多模态附件"""
        system_instruction = None
        gemini_contents = []
        
        for msg in openai_messages:
            role = msg['role']
            if role == 'system':
                system_instruction = msg['content']
                continue

            # 转换角色名
            gemini_role = "user" if role == "user" else "model"
            
            # 准备 Parts 列表，第一个通常是文本
            parts = [types.Part.from_text(text=msg['content'])]

            # 处理附件
            if 'attachments' in msg:
                for att in msg['attachments']:
                    if att['type'] == 'image':
                        # 拼接绝对路径
                        img_path = Path(SESSIONS_DIR) / att['path']
                        if img_path.exists():
                            try:
                                img_bytes = img_path.read_bytes()
                                parts.append(types.Part.from_bytes(
                                    data=img_bytes, 
                                    mime_type=att.get('mime', 'image/png')
                                ))
                                print(f"[GeminiExecutor] Attached image: {att['path']}")
                            except Exception as e:
                                print(f"[GeminiExecutor] Error reading image {img_path}: {e}")
                        else:
                            print(f"[GeminiExecutor] Image not found: {img_path}")

            gemini_contents.append(types.Content(role=gemini_role, parts=parts))
        
        return gemini_contents, system_instruction

    def run(self):
        self._initialize_client()
        print("[LLM Executor] Gemini 引擎开始工作...", flush=True)
        
        while not self.stop_event.is_set():
            # 核心修复：在等待新任务之前，必须强制清空上一次的中断信号
            self.current_task_interrupt_signal = None 
            try:
                task = self.text_in_queue.get(block=True, timeout=1)
                context = task['context']
                model_to_use = task.get('model', 'gemini-1.5-flash')
                agent_id = task.get('agent_id')
                task_type = task.get('task_type', 'dialogue')
                temperature = task.get('temperature', 0.5)
                
                # 从任务中提取 session_id，这是防止竞争条件的关键
                session_id = task.get('session_id')

                # 1. 转换格式
                gemini_contents, system_prompt = self._convert_messages(context)

                # 2. 提取并构造 ThinkingConfig (确保 Gemini 3 的 level 能传进去)
                thinking_config = None
                reasoning_params = task.get('reasoning_params', {})
                
                if 'thinking_budget' in reasoning_params or 'thinking_level' in reasoning_params:
                    thinking_config = types.ThinkingConfig(include_thoughts=True)
                    
                    if 'thinking_budget' in reasoning_params:
                        try: thinking_config.thinking_budget = int(reasoning_params['thinking_budget'])
                        except: pass
                    
                    if 'thinking_level' in reasoning_params:
                        # 核心修复：使用 SDK 定义的枚举值而非纯字符串，消除 Pydantic 序列化警告
                        level_val = str(reasoning_params['thinking_level']).upper()
                        try:
                            # 尝试从 SDK 的枚举类中获取对应的常量
                            thinking_config.thinking_level = getattr(types.ThinkingConfigThinkingLevel, level_val)
                        except AttributeError:
                            # 如果传入了非法的 level，回退到字符串，让 API 自己去报错
                            thinking_config.thinking_level = level_val
                
                if thinking_config:
                    print(f"[Gemini-Config] Active: level={getattr(thinking_config, 'thinking_level', 'N/A')}, budget={getattr(thinking_config, 'thinking_budget', 'N/A')}")

                # --- 3. 调试日志 (Payload 透明化) ---
                print("\n" + "="*80, flush=True)
                print("--- BEGIN GEMINI REQUEST PAYLOAD ---", flush=True)
                print(f"Model: {model_to_use} | Session: {session_id}", flush=True)
                print(f"System Instruction: {system_prompt}", flush=True)
                
                if thinking_config:
                    print(f"Thinking Config: {thinking_config}", flush=True)

                print("Contents (Conversation Flow):", flush=True)
                for i, c in enumerate(gemini_contents):
                    # 打印完整内容，不再截断，包含多模态 Part
                    print(f"  [{i}] {c.role}: {c}", flush=True)
                
                print("--- END GEMINI REQUEST PAYLOAD ---", flush=True)
                print("="*80 + "\n", flush=True)


                # 2. 带重试逻辑的调用
                ai_full_response = ""
                usage_data = None
                
                # 重试参数
                max_retries = 2
                retry_count = 0
                backoff_time = 1.0

                while retry_count < max_retries:
                    try:
                        # 准备配置
                        config = types.GenerateContentConfig(
                            system_instruction=system_prompt,
                            temperature=temperature,
                            max_output_tokens=10000,
                            thinking_config=thinking_config # 注入思考配置
                        )

                        response_stream = self.client.models.generate_content_stream(
                            model=model_to_use,
                            contents=gemini_contents,
                            config=config
                        )

                        ai_full_response = ""
                        for chunk in response_stream:
                            if self.stop_event.is_set(): break
                            
                            # 检查全局停止或针对当前 Session 的中断信号
                            if self.stop_event.is_set() or (getattr(self, 'current_task_interrupt_signal', None) == session_id):
                                break
                            
                            # 检查是否有有效的候选回复，防止 'NoneType' object is not iterable 错误
                            if not chunk.candidates or not chunk.candidates[0].content.parts:
                                print(f"[GeminiExecutor] Warning: Received empty candidates. Finish reason: {chunk.candidates[0].finish_reason if chunk.candidates else 'Unknown'}")
                                continue

                            for part in chunk.candidates[0].content.parts:
                                # 逻辑回归：不管它是思考还是回答，只要 text 字段有内容就处理
                                # 这样可以确保思考过程和正式回答按顺序、且仅一次进入 Log 和 UI
                                if part.text:
                                    content = part.text
                                    ai_full_response += content
                                    if task_type == 'dialogue':
                                        self.text_out_queue.put({
                                            'type': 'chunk', 
                                            'content': content, 
                                            'agent_id': agent_id,
                                            'session_id': session_id 
                                        })

                            
                            if chunk.usage_metadata:
                                m = chunk.usage_metadata
                                usage_data = {
                                    "prompt_tokens": m.prompt_token_count,
                                    "completion_tokens": m.candidates_token_count,
                                    "total_tokens": m.total_token_count,
                                    "cached_tokens": getattr(m, 'cached_content_token_count', 0) or 0
                                }

                        # --- 结算打印：确保无论循环如何结束，只要有数据就打印 ---
                        if usage_data:
                            print(f"[Gemini Usage] Prompt: {usage_data['prompt_tokens']}, Completion: {usage_data['completion_tokens']}, Cached: {usage_data['cached_tokens']}, Total: {usage_data['total_tokens']}", flush=True)

                        # 如果成功拿到回复，跳出重试循环
                        if ai_full_response:
                            break
                        else:
                            raise Exception("Empty response from Gemini")

                    except Exception as e:
                        retry_count += 1
                        print(f"[LLM Executor] 尝试 {retry_count}/{max_retries} 失败: {e}", flush=True)
                        if retry_count < max_retries:
                            time.sleep(backoff_time)
                            backoff_time *= 2
                        else:
                            raise e

                # 3. 任务完成后的后续处理
                if task_type == 'dialogue':
                    #if usage_data:
                    #    print(f"[LLM Usage] Final -> P: {usage_data['prompt_tokens']}, C: {usage_data['completion_tokens']}, Total: {usage_data['total_tokens']}", flush=True)
                    
                    # 将 session_id 添加到最终响应中
                    self.text_out_queue.put({
                        'type': 'full_response',
                        'content': ai_full_response, 
                        'agent_id': agent_id, 
                        'usage': usage_data,
                        'session_id': session_id
                    })
                elif task_type == 'summarize':
                    # 将 session_id 添加到总结任务的响应中
                    self.text_out_queue.put({
                        'type': 'summary_result',
                        'content': ai_full_response,
                        'agent_id': agent_id,
                        'summary_metadata': task.get('summary_metadata', {}),
                        'original_context_for_retry': context,
                        'model': model_to_use,
                        'session_id': session_id
                    })
                elif task_type == 'director_analysis':
                    self.text_out_queue.put({
                        'type': 'director_result',
                        'content': ai_full_response,
                        'session_id': session_id # 将 session_id 传回
                    })

            except GeventEmpty:
                continue
            except Exception as e:
                print(f"[LLM Executor] 最终错误: {e}", flush=True)
                # 核心修复：回传 task_type，防止 Conductor 误判任务来源
                self.text_out_queue.put({
                    'type': 'error', 
                    'task_type': task.get('task_type'),
                    'content': f"抱歉，Gemini 引擎遇到问题: {str(e)}",
                    'agent_id': task.get('agent_id'),
                    'session_id': task.get('session_id')
                })
                
        print("[LLM Executor] 收到停止信号，停止工作。", flush=True)