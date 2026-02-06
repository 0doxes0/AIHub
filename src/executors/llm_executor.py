# src/executors/llm_executor.py
from gevent.queue import Empty as GeventEmpty

import time
import queue
import threading
import openai
import os
import sys
import json
import base64
from pathlib import Path
sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))
from config import POE_API_KEY, POE_API_BASE_URL, SESSIONS_DIR

class LLMExecutor:
    def __init__(self, text_in_queue: queue.Queue, text_out_queue: queue.Queue, stop_event: threading.Event, socketio_instance=None):
        self.socketio = socketio_instance
        self.text_in_queue = text_in_queue
        self.text_out_queue = text_out_queue
        self.stop_event = stop_event
        self.client = None
        self.current_task_interrupt_signal = None # 用于存储当前任务的中断信号


    def _initialize_client(self):
        # 线程安全的做法是在线程内部初始化
        if self.client is None:
            self.client = openai.OpenAI(
                api_key=POE_API_KEY,
                base_url=POE_API_BASE_URL,
            )
            print("[LLM Executor] OpenAI client 初始化完成。")

    def _prepare_messages(self, openai_messages):
        """将带有附件的消息转换为 OpenAI 多模态格式"""
        prepared_messages = []
        for msg in openai_messages:
            role = msg['role']
            text_content = msg.get('content', '')
            attachments = msg.get('attachments', [])

            if not attachments:
                # 普通文本消息，保持原样以节省开销
                prepared_messages.append({"role": role, "content": text_content})
                continue

            # 多模态消息：content 变为数组
            content_list = [{"type": "text", "text": text_content}]
            for att in attachments:
                if att['type'] == 'image':
                    img_path = Path(SESSIONS_DIR) / att['path']
                    if img_path.exists():
                        try:
                            b64_data = base64.b64encode(img_path.read_bytes()).decode('utf-8')
                            content_list.append({
                                "type": "image_url",
                                "image_url": {
                                    "url": f"data:{att.get('mime', 'image/png')};base64,{b64_data}"
                                }
                            })
                            print(f"[LLM Executor] Encoded image for OpenAI: {att['path']}")
                        except Exception as e:
                            print(f"[LLM Executor] Error encoding image {img_path}: {e}")
            
            prepared_messages.append({"role": role, "content": content_list})
        return prepared_messages


    def run(self):
        self._initialize_client()
        print("[LLM Executor] 开始工作...", flush=True)
        
        while not self.stop_event.is_set():
            # 每次大循环开始，重置中断信号
            self.current_task_interrupt_signal = None 
            # --- 1. 顶层变量初始化 (确保在任何异常路径下变量都已定义) ---
            task = None
            agent_id = None
            session_id = None
            model_to_use = None
            extra_body = None
            prepared_context = []
            chunk = None
            ai_full_response = ""
            usage_data = None
            
            try:
                task = self.text_in_queue.get(block=True, timeout=1)
                
                # 提取基础任务信息
                context = task.get('context', [])
                model_to_use = task.get('model', 'claude-3.5-haiku')
                agent_id = task.get('agent_id')
                session_id = task.get('session_id')
                task_type = task.get('task_type', 'dialogue')
                temperature = task.get('temperature', 0.5)
                
                # 提取推理参数
                reasoning_params = task.get('reasoning_params')
                if isinstance(reasoning_params, dict) and len(reasoning_params) > 0:
                    extra_body = reasoning_params

                # --- 2. 准备数据 (必须在打印日志之前完成) ---
                prepared_context = self._prepare_messages(context)

                # --- 3. 调试日志 (Payload 透明化) ---
                print("\n" + "="*80, flush=True)
                print("--- BEGIN LLM REQUEST PAYLOAD ---", flush=True)
                print(f"Model: {model_to_use} | Agent: {agent_id} | Session: {session_id}", flush=True)
                if extra_body:
                    print(f"Extra Body (Reasoning): {json.dumps(extra_body, ensure_ascii=False)}", flush=True)
                
                print("Messages (Context):", flush=True)
                try:
                    # 此时 prepared_context 已经赋值，可以安全打印
                    print(json.dumps(prepared_context, indent=2, ensure_ascii=False), flush=True)
                except Exception as e:
                    print(f"[Log Error] Could not serialise context: {e}", flush=True)
                
                print("--- END LLM REQUEST PAYLOAD ---", flush=True)
                print("="*80 + "\n", flush=True)

                # --- 4. 执行请求与重试逻辑 ---
                content_retries = 0
                max_content_retries = 1
                SAFETY_BLOCK_MSG = "My response to your message was blocked for potentially violating safety policies. I apologize for any inconvenience."

                while content_retries <= max_content_retries:
                    ai_full_response = ""
                    usage_data = None
                    
                    try:
                        request_kwargs = {
                            "model": model_to_use,
                            "messages": prepared_context,
                            "stream": True,
                            "temperature": temperature,
                            "max_tokens": 10000,
                            "stream_options": {"include_usage": True}
                        }
                        if extra_body:
                            request_kwargs["extra_body"] = extra_body

                        chat_stream = self.client.chat.completions.create(**request_kwargs)

                        # --- 批处理初始化 ---
                        batch_buffer = ""
                        last_emit_time = time.time()
                        emit_interval = 0.1 # 100ms 刷新率，兼顾流畅度与同步性

                        for chunk in chat_stream:
                            # 核心中断逻辑
                            if self.stop_event.is_set() or (self.current_task_interrupt_signal is not None and self.current_task_interrupt_signal == session_id):
                                print(f"\n[DEBUG-STOP] {time.time()} >>> 物理中断信号命中！Session: {session_id}")
                                chat_stream.close() 
                                break

                            # 详细 Usage 日志处理
                            if chunk.usage:
                                usage = chunk.usage
                                cached_tokens = getattr(usage.prompt_tokens_details, 'cached_tokens', 0) if hasattr(usage, 'prompt_tokens_details') and usage.prompt_tokens_details else 0
                                usage_data = {
                                    "completion_tokens": usage.completion_tokens, 
                                    "prompt_tokens": usage.prompt_tokens, 
                                    "total_tokens": usage.total_tokens,
                                    "cached_tokens": cached_tokens
                                }
                                # --- CRITICAL: DO NOT REMOVE THIS PRINT. IT IS THE ONLY WAY TO MONITOR TOKEN COSTS. ---
                                print(f"[LLM Usage] Prompt: {usage.prompt_tokens}, Completion: {usage.completion_tokens}, Cached: {cached_tokens}, Total: {usage.total_tokens}", flush=True)
                                # --- END CRITICAL ---
                                continue
                            
                            if chunk.choices and len(chunk.choices) > 0:
                                delta_content = chunk.choices[0].delta.content
                                if delta_content:
                                    ai_full_response += delta_content
                                    if task_type == 'dialogue':
                                        batch_buffer += delta_content
                                        now = time.time()
                                        # 满足时间间隔或缓冲区过大则发送
                                        if now - last_emit_time >= emit_interval or len(batch_buffer) > 40:
                                            content_to_send = batch_buffer
                                            batch_buffer = "" # 立即清空，防止复读
                                            last_emit_time = now
                                            self.text_out_queue.put({
                                                'type': 'chunk', 
                                                'content': content_to_send, 
                                                'agent_id': agent_id,
                                                'session_id': session_id
                                            })

                        # --- 循环结束后的收尾：发送缓冲区残留内容 ---
                        if task_type == 'dialogue' and batch_buffer:
                            self.text_out_queue.put({
                                'type': 'chunk', 
                                'content': batch_buffer, 
                                'agent_id': agent_id,
                                'session_id': session_id
                            })
                            batch_buffer = ""
                        
                        if self.stop_event.is_set(): break
                        
                        if ai_full_response.strip() == SAFETY_BLOCK_MSG:
                            content_retries += 1
                            if content_retries <= max_content_retries:
                                print(f"[LLM Executor] 安全策略阻断，正在重试...", flush=True)
                                time.sleep(1)
                                continue
                        break

                    except Exception as e:
                        print(f"[LLM Executor] API调用在重试循环中失败: {e}", flush=True)
                        ai_full_response = f"LLM API call failed: {e}"
                        break 

                # --- 5. 任务结果分发 ---
                if task_type == 'dialogue':
                    # 无论是否中断，都发送已生成的内容，但带上中断标记
                    is_interrupted = (self.current_task_interrupt_signal == session_id)
                    
                    if is_interrupted:
                        print(f"[DEBUG-STOP] {time.time()} >>> 任务被中断，发送截断后的内容。长度: {len(ai_full_response)}")
                    
                    self.text_out_queue.put({
                        'type': 'full_response',
                        'content': ai_full_response, 
                        'agent_id': agent_id, 
                        'usage': usage_data,
                        'session_id': session_id,
                        'is_interrupted': is_interrupted # 核心：告诉 Conductor 这是半截话
                    })
                elif task_type == 'summarize':
                    self.text_out_queue.put({
                        'type': 'summary_result',
                        'content': ai_full_response,
                        'agent_id': agent_id,
                        'summary_metadata': task.get('summary_metadata', {}),
                        'session_id': session_id,
                        'original_context_for_retry': task.get('original_context_for_retry') # 必须传回去，否则无法重试
                    })
                elif task_type == 'director_analysis':
                    self.text_out_queue.put({
                        'type': 'director_result',
                        'content': ai_full_response,
                        'session_id': session_id
                    })

            except GeventEmpty:
                continue
            except Exception as e:
                print(f"[LLM Executor] 处理任务时发生最终错误: {e}", flush=True)
                self.text_out_queue.put({
                    'type': 'error', 
                    'content': f"Executor Error: {str(e)}",
                    'agent_id': agent_id,
                    'session_id': session_id
                })

        print("[LLM Executor] 收到停止信号，停止工作。", flush=True)


        
    def _call_llm_with_retry(self, model, context, max_retries=3, initial_backoff=1.0):
        """
        调用LLM API，并在遇到服务器错误时进行带指数退避的重试。
        """
        retries = 0
        backoff_time = initial_backoff
        
        while retries < max_retries:
            try:
                # 直接返回 stream 对象，让上层处理
                return self.client.chat.completions.create(
                    model=model,
                    messages=context,
                    stream=True
                )
            except openai.APIStatusError as e:
                # 只重试 5xx 服务器端错误
                if 500 <= e.status_code < 600:
                    retries += 1
                    if retries < max_retries:
                        print(f"[LLM Executor] 服务器错误 (HTTP {e.status_code})。将在 {backoff_time:.1f} 秒后重试 ({retries}/{max_retries})...", flush=True)
                        time.sleep(backoff_time)
                        backoff_time *= 2  # 指数退避
                    else:
                        print(f"[LLM Executor] 达到最大重试次数。放弃任务。", flush=True)
                        raise  # 达到最大次数后，重新抛出异常
                else:
                    # 对于 4xx 客户端错误（如请求格式错误），不应重试，直接抛出
                    print(f"[LLM Executor] 客户端错误 (HTTP {e.status_code})，不进行重试。", flush=True)
                    raise
            except Exception as e:
                # 对于其他非API错误（如网络问题），也进行重试
                retries += 1
                if retries < max_retries:
                    print(f"[LLM Executor] 未知错误: {e}。将在 {backoff_time:.1f} 秒后重试 ({retries}/{max_retries})...", flush=True)
                    time.sleep(backoff_time)
                    backoff_time *= 2
                else:
                    print(f"[LLM Executor] 达到最大重试次数。放弃任务。", flush=True)
                    raise

        # 如果循环结束仍未成功，说明已达最大重试次数
        raise Exception("LLM API call failed after multiple retries.")