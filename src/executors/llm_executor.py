# src/executors/llm_executor.py
# Skeleton engine: common run loop + provider routing.
# All provider-specific logic lives in src/providers/.
#
# Concurrency model (Phase 1):
#   run() is a dispatcher — it pulls tasks from the queue and spawns one
#   greenlet per task via _handle_task(). A Semaphore caps the number of
#   simultaneous in-flight API calls (default 5). Each task greenlet is
#   independent: streaming, interrupt checks, and result dispatch all happen
#   within it. The dispatcher blocks on the semaphore when the cap is reached,
#   providing natural backpressure (the queue backs up, no unbounded spawning).
#
#   Interrupt signals are per-session (a set of session_ids). Multiple sessions
#   can be interrupted simultaneously. Each task cleans up its own signal in
#   the finally block of _handle_task.

import os
import re
import sys
import json
import openai  # for exception types in retry logic
import time
import queue
import threading
import gevent
from gevent.queue import Empty as GeventEmpty
from gevent import spawn
from gevent.lock import Semaphore

sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))
from config import LLM_MODELS
from src.providers import get_registry
from src.utils.fence_tracker import FenceTracker

# 黑名单：AI 幻觉出非法 XML/DSML 风格的工具调用格式时，立即终止生成并警告。
# 正确的工具调用格式只有一种：<<<METADATA>>> + JSON（tool_calls 结构）。
BLACKLISTED_TOOL_FORMATS = ['<tool_calls>', '<invoke name="', 'antml:function_calls']

class LLMExecutor:
    """
    Single skeleton executor that routes tasks to the correct provider handler.

    Owns the run loop, queue, interrupt handling, batching, and result dispatch.
    Each task must carry a 'model_key' field in 'provider:model_id' format
    (e.g. 'gemini:gemini-3.5-flash'), which is used to look up the provider
    and the bare model ID for the API call.

    Concurrency: tasks are dispatched to independent greenlets. A semaphore
    limits simultaneous in-flight API calls. Interrupt signals are per-session.
    """

    def __init__(self, text_in_queue: queue.Queue, text_out_queue: queue.Queue,
                 stop_event: threading.Event, socketio_instance=None,
                 max_concurrent: int = 3):
        self.socketio = socketio_instance
        self.text_in_queue = text_in_queue
        self.text_out_queue = text_out_queue
        self.stop_event = stop_event
        self.provider_registry = get_registry()

        # Per-session interrupt signals. Conductor adds session_id on kill;
        # _handle_task discards it in finally. Multiple sessions can be
        # interrupted simultaneously.
        self.interrupt_signals = set()

        # Active task greenlets keyed by session_id.
        # Used by kill_session() to directly terminate a blocked greenlet
        # before it can check interrupt_signals in its streaming loop.
        self.active_greenlets: dict[str, gevent.Greenlet] = {}

        # Caps simultaneous in-flight API calls. The dispatcher blocks on this
        # when the cap is reached — the queue naturally backs up.
        self.concurrency_limit = Semaphore(max_concurrent)

    # ──────────────────────────────────────────────
    # Dispatcher loop
    # ──────────────────────────────────────────────

    def run(self):
        """Dispatcher: pull tasks from queue, spawn a greenlet per task.
        Blocks on concurrency_limit when max_concurrent tasks are in flight.
        """
        print("[LLM Executor] 骨架引擎启动（并发模式）。", flush=True)
        while not self.stop_event.is_set():
            try:
                task = self.text_in_queue.get(block=True, timeout=1)
            except GeventEmpty:
                continue

            # Block if at capacity — provides backpressure, prevents unbounded spawning
            self.concurrency_limit.acquire()
            greenlet = spawn(self._handle_task, task)
            session_id = task.get('session_id')
            if session_id:
                self.active_greenlets[session_id] = greenlet

        print("[LLM Executor] 收到停止信号，停止工作。", flush=True)

    # ──────────────────────────────────────────────
    # Per-task execution (runs in its own greenlet)
    # ──────────────────────────────────────────────

    def _handle_task(self, task):
        """Execute a single LLM task. Always releases the concurrency semaphore
        and cleans up the interrupt signal on exit."""
        session_id = task.get('session_id')
        task_completed = False
        task_errored = False
        try:
            self._execute_task(task)
            task_completed = True
        except Exception as e:
            task_errored = True
            print(f"[LLM Executor] 错误: {e}", flush=True)
            self.text_out_queue.put({
                'type': 'error',
                'content': f"Executor Error: {str(e)}",
                'agent_id': task.get('agent_id'),
                'session_id': session_id,
            })
        finally:
            # Clean up interrupt signal and greenlet registration for this session
            if session_id:
                was_interrupted = session_id in self.interrupt_signals
                self.interrupt_signals.discard(session_id)
                self.active_greenlets.pop(session_id, None)
                # If the task was killed (GreenletExit) before it could dispatch
                # its own response, send a synthetic one so Conductor knows it
                # terminated and can update UI state.  Skip when the task
                # completed normally (it already dispatched) or errored (the
                # error handler already sent a message).
                if was_interrupted and not task_completed and not task_errored:
                    self.text_out_queue.put({
                        'type': 'full_response',
                        'content': '',
                        'reasoning': '',
                        'agent_id': task.get('agent_id'),
                        'session_id': session_id,
                        'usage': None,
                        'workspace': task.get('workspace'),
                        'path': task.get('path'),
                        'is_interrupted': True,
                        'duplicate_metadata': False,
                        'blacklisted_tool_format': None,
                        'duplicate_think': False,
                    })
            self.concurrency_limit.release()

    def _execute_task(self, task):
        """Core task execution logic: resolve provider, call API, stream, dispatch."""
        ai_full_response = ""
        usage_data = None
        reasoning_text = ""

        # ── Resolve model and provider ──
        model_key = task.get('model_key') or task.get('model')
        if not model_key or model_key not in LLM_MODELS:
            fallback = self._resolve_model_key(model_key)
            if not fallback:
                raise ValueError(f"Unknown model key: '{model_key}'. Available models: {len(LLM_MODELS)}")
            model_key = fallback

        model_info = LLM_MODELS[model_key]
        provider_name = model_info["provider"]
        model_id = model_info["model_id"]
        provider = self.provider_registry.get(provider_name)

        # ── Extract task fields ──
        context_raw = task.get('context', [])
        agent_id = task.get('agent_id')
        session_id = task.get('session_id')
        workspace = task.get('workspace')
        session_path = task.get('path')
        task_type = task.get('task_type', 'dialogue')
        temperature = task.get('temperature', 0.5)
        max_tokens = task.get('max_tokens', 8000)
        reasoning_params = task.get('reasoning_params') or {}

        # ── Prepare and execute ──
        provider.create_client()
        prepared_messages = provider.prepare_messages(context_raw)
        request_kwargs = provider.prepare_request(
            model_id, prepared_messages,
            temperature=temperature,
            max_tokens=max_tokens,
            reasoning_params=reasoning_params or None,
        )

        # ── Log payload (after prepare_messages — print what the model actually receives) ──
        self._log_payload(model_key, model_id, provider_name, agent_id, session_id,
                          temperature, prepared_messages, reasoning_params)

        # ── Execute API call ──
        client = provider.client

        if self._should_interrupt(session_id):
            ai_full_response = ""
            usage_data = None
            reasoning_text = ""
            dup_meta = False
            blacklisted_tool_format = None
            dup_think = False
        elif provider_name == "gemini":
            response = client.models.generate_content_stream(**request_kwargs)
            # ── Stream processing ──
            ai_full_response, usage_data, reasoning_text, dup_meta, blacklisted_tool_format, dup_think = self._process_stream(
                provider, response, task_type, agent_id, session_id
            )
        else:
            # OpenAI-compatible providers: retry on transient HTTP errors (429, timeout, 401).
            # Gemini is handled above without retry.
            ai_full_response, usage_data, reasoning_text, dup_meta, blacklisted_tool_format, dup_think = \
                self._call_openai_with_retry(client, request_kwargs, provider, task_type, agent_id, session_id)

        if self.stop_event.is_set():
            return

        # ── Dispatch result ──
        if task_type == 'dialogue':
            is_interrupted = session_id in self.interrupt_signals
            self.text_out_queue.put({
                'type': 'full_response',
                'content': ai_full_response,
                'reasoning': reasoning_text,
                'agent_id': agent_id,
                'usage': usage_data,
                'session_id': session_id,
                'workspace': workspace,
                'path': session_path,
                'is_interrupted': is_interrupted,
                'duplicate_metadata': dup_meta,
                'blacklisted_tool_format': blacklisted_tool_format,
                'duplicate_think': dup_think,
            })
        elif task_type in ('summarize', 'director_analysis', 'advice_analysis'):
            self._dispatch_offline_result(task, ai_full_response, usage_data)

    # ──────────────────────────────────────────────
    # Retry helpers (OpenAI-compatible providers only)
    # ──────────────────────────────────────────────

    def _call_openai_with_retry(self, client, request_kwargs, provider, task_type, agent_id, session_id):
        """Call OpenAI-compatible API with exponential backoff retry.

        Retryable errors: RateLimitError (429), APITimeoutError, AuthenticationError (401), InternalServerError (503).
        Other exceptions propagate immediately to _handle_task.

        Delay sequence: 5s → 15s → 60s (3 retries).
        If the error response carries a Retry-After header with a positive integer
        value, that value + 1 second is used instead, capped at 60s.

        Emits a toast notification via socket.io on each retry attempt.
        Checks interrupt signals during sleep so Alt+Q responds within 1 second.
        """
        max_retries = 3
        delays = [5, 15, 60]  # seconds per retry attempt (index = attempt number)

        for attempt in range(max_retries + 1):  # 0 = initial call, 1..3 = retries
            if self._should_interrupt(session_id):
                raise RuntimeError("Task interrupted by user during retry")

            try:
                response = client.chat.completions.create(**request_kwargs)
                # Success — process stream and return results
                return self._process_stream(provider, response, task_type, agent_id, session_id)
            except (openai.RateLimitError, openai.APITimeoutError, openai.AuthenticationError, openai.InternalServerError) as e:
                if attempt >= max_retries:
                    raise  # exhausted all retries, let _handle_task report the error

                delay = self._compute_retry_delay(e, attempt, delays)

                # Notify frontend via toast
                error_name = type(e).__name__
                if self.socketio:
                    self.socketio.emit('notification', {
                        'message': f'Retrying ({attempt + 1}/{max_retries}) after {error_name} — waiting {delay}s…',
                        'isError': False,
                    })
                print(f"[LLM Executor] Retry {attempt + 1}/{max_retries} for agent '{agent_id}' after {error_name}, waiting {delay}s", flush=True)

                # Sleep with interrupt awareness
                self._interruptible_sleep(delay, session_id)

        # Unreachable — the loop either returns on success or raises on final failure
        raise RuntimeError("Unexpected: retry loop exited without result")

    def _compute_retry_delay(self, exception, attempt, delays):
        """Determine retry wait time.

        Priority:
        1. Retry-After header (positive integer) + 1 second, capped at 60s.
        2. Fixed delay sequence: delays[attempt].
        """
        response = getattr(exception, 'response', None)
        if response is not None and hasattr(response, 'headers'):
            retry_after_str = response.headers.get('Retry-After')
            if retry_after_str is not None:
                try:
                    retry_after = int(retry_after_str)
                    if retry_after > 0:
                        return min(retry_after + 1, 60)  # +1 as safety buffer
                except (ValueError, TypeError):
                    pass  # non-integer Retry-After, fall through to fixed sequence

        return delays[min(attempt, len(delays) - 1)]

    def _interruptible_sleep(self, seconds, session_id):
        """Sleep in ~1-second ticks, checking interrupt signals between ticks.

        gevent.sleep(seconds) would block the greenlet for the full duration,
        making Alt+Q (kill_session) unresponsive. Breaking into 1-second
        chunks guarantees interrupt response within at most 1 second.
        """
        deadline = time.time() + seconds
        while time.time() < deadline:
            if self._should_interrupt(session_id):
                raise RuntimeError("Task interrupted by user during retry")
            remaining = deadline - time.time()
            if remaining <= 0:
                break
            gevent.sleep(min(1.0, remaining))

    # ──────────────────────────────────────────────
    # Stream processing
    # ──────────────────────────────────────────────

    # ── Stream processing ──

    def _process_stream(self, provider, response, task_type, agent_id, session_id):
        """
        Process a streaming response from any provider.
        Returns (full_text, usage_data, reasoning_text, duplicate_metadata,
                blacklisted_tool_format, duplicate_think).
        reasoning_text 是模型原生思考链，不属于回复内容，仅供日志和调试。
        duplicate_metadata: 流式层检测到多个 METADATA 信封并截断时为 True。
        blacklisted_tool_format: 检测到非法工具调用格式时为匹配的字符串，否则 None。
        duplicate_think: 流式层检测到多个 Think/Thinking 标签并截断时为 True。
        """
        full_text = ""
        reasoning_text = ""
        usage_data = None
        duplicate_metadata = False
        duplicate_think = False
        blacklisted_tool_format = None
        fence_tracker = FenceTracker()
        batch_buffer = ""
        last_emit = time.time()
        emit_interval = 1.0
        # Reasoning 批处理：与 content 同理，防止逐 token 事件淹没队列和前端。
        # 当前需求：固定 1 秒刷新间隔，避免与正文流叠加造成前端 layout 抖动。
        reasoning_buffer = ""
        reasoning_last_emit = time.time()
        reasoning_emit_interval = 1.0

        for event in provider.process_stream(response):
            # Interrupt check: stop_event is global shutdown;
            # interrupt_signals is per-session user-initiated stop.
            if self.stop_event.is_set():
                break
            if session_id in self.interrupt_signals:
                break

            etype = event["type"]

            if etype == "content":
                content = event["data"]
                full_text += content

                # 熔断：模型使用非法 XML 风格工具调用时立即终止生成。
                # 这三种格式是 DeepSeek/Claude 等模型的常见幻觉，不是本系统的合法通道。
                if not blacklisted_tool_format:
                    for pattern in BLACKLISTED_TOOL_FORMATS:
                        if pattern in full_text:
                            blacklisted_tool_format = pattern
                            print(f"[LLM Executor] Blacklisted tool format detected ('{pattern}'), aborting stream for agent '{agent_id}'")
                            break
                if blacklisted_tool_format:
                    break

                # 熔断：模型重复输出 METADATA 信封说明已陷入循环，立即终止生成以节省 token。
                # FenceTracker 增量追踪围栏深度：代码块内的 METADATA 标签不计入（避免误判）。
                # 算法规则见 src/utils/fence_tracker.py。
                fence_tracker.feed(content)
                if fence_tracker.metadata_count >= 2:
                    print(f"[LLM Executor] Stuck loop detected (duplicate METADATA), aborting stream for agent '{agent_id}'")
                    duplicate_metadata = True
                    break
                if fence_tracker.think_count >= 2:
                    print(f"[LLM Executor] Stuck loop detected (duplicate Think/Thinking tag), aborting stream for agent '{agent_id}'")
                    duplicate_think = True
                    break
                if task_type == 'dialogue':
                    batch_buffer += content
                    now = time.time()
                    if now - last_emit >= emit_interval:
                        self._emit_chunk(batch_buffer, agent_id, session_id)
                        batch_buffer = ""
                        last_emit = now

            elif etype == "reasoning":
                reasoning_text += event["data"]
                # 批处理：累积到阈值或超时才 flush，避免逐 token 入队淹没 Conductor 和前端。
                # 设计决策：reasoning 始终推送前端，不受 show_native_reasoning 门控——
                # 用户在生成期间需要实时视觉反馈，这是确认过的需求，不是遗漏。
                if task_type == 'dialogue':
                    reasoning_buffer += event["data"]
                    now = time.time()
                    if now - reasoning_last_emit >= reasoning_emit_interval:
                        self._emit_reasoning_chunk(reasoning_buffer, agent_id, session_id)
                        reasoning_buffer = ""
                        reasoning_last_emit = now

            elif etype == "usage":
                usage_data = event["data"]
                self._log_usage(usage_data)

        # Flush remaining buffers
        if task_type == 'dialogue':
            if batch_buffer:
                self._emit_chunk(batch_buffer, agent_id, session_id)
            if reasoning_buffer:
                self._emit_reasoning_chunk(reasoning_buffer, agent_id, session_id)

        # Flush 未换行的最后一段。流式 chunk 可能没有以换行收尾，此时 feed()
        # 尚未处理该行；不 flush 会漏掉恰好落在最后一段的第二个非法标签。
        fence_tracker.flush()
        if not duplicate_think and fence_tracker.think_count >= 2:
            print(f"[LLM Executor] Stuck loop detected (duplicate Think/Thinking tag), aborting stream for agent '{agent_id}'")
            duplicate_think = True

        return (full_text, usage_data, reasoning_text,
                duplicate_metadata, blacklisted_tool_format, duplicate_think)

    # ──────────────────────────────────────────────
    # Interrupt check helper
    # ──────────────────────────────────────────────

    def kill_session(self, session_id: str):
        """Force-terminate the task greenlet for a session.

        Sets the interrupt signal AND directly kills the greenlet so the task
        exits even when blocked on network I/O. The greenlet's finally block
        will handle semaphore release and signal cleanup.
        Caller is responsible for UI notifications (agent_thinking_state_changed).
        """
        self.interrupt_signals.add(session_id)
        greenlet = self.active_greenlets.pop(session_id, None)
        if greenlet is not None and not greenlet.dead:
            greenlet.kill()

    def _should_interrupt(self, session_id) -> bool:
        """Check if this session's task should be interrupted before/during I/O."""
        if self.stop_event.is_set():
            return True
        if session_id in self.interrupt_signals:
            return True
        return False

    # ──────────────────────────────────────────────
    # Result dispatch helpers
    # ──────────────────────────────────────────────

    def _emit_chunk(self, content, agent_id, session_id):
        self.text_out_queue.put({
            'type': 'chunk',
            'content': content,
            'agent_id': agent_id,
            'session_id': session_id,
        })

    def _emit_reasoning_chunk(self, content, agent_id, session_id):
        self.text_out_queue.put({
            'type': 'reasoning_chunk',
            'content': content,
            'agent_id': agent_id,
            'session_id': session_id,
        })

    def _dispatch_offline_result(self, task, ai_full_response, usage_data):
        """Dispatch non-dialogue results (summarize, director, advice)."""
        task_type = task['task_type']
        agent_id = task.get('agent_id')
        session_id = task.get('session_id')

        handlers = {
            'summarize': lambda: {
                'type': 'summary_result',
                'content': ai_full_response,
                'agent_id': agent_id,
                'summary_metadata': task.get('summary_metadata', {}),
                'session_id': session_id,
                'workspace': task.get('workspace'),
                'path': task.get('path'),
                'model_key': task.get('model_key'),
                'model': task.get('model'),
                'original_context_for_retry': task.get('original_context_for_retry'),
            },
            'director_analysis': lambda: {
                'type': 'director_result',
                'content': ai_full_response,
                'session_id': session_id,
                'workspace': task.get('workspace'),
                'path': task.get('path'),
            },
            'advice_analysis': lambda: {
                'type': 'advice_result',
                'content': ai_full_response,
                'agent_id': agent_id,
                'session_id': session_id,
                'workspace': task.get('workspace'),
                'path': task.get('path'),
                'inspiration_id': task.get('inspiration_id'),
            },
        }
        handler = handlers.get(task_type)
        if handler:
            self.text_out_queue.put(handler())

    # ──────────────────────────────────────────────
    # Logging
    # ──────────────────────────────────────────────

    def _log_payload(self, model_key, model_id, provider_name, agent_id, session_id,
                     temperature, context_raw, reasoning_params):
        print("\n" + "=" * 80, flush=True)
        print(f"--- BEGIN LLM REQUEST ---", flush=True)
        print(f"Model Key: {model_key} | API Model: {model_id} | Provider: {provider_name}", flush=True)
        print(f"Agent: {agent_id} | Session: {session_id} | Temperature: {temperature}", flush=True)
        if reasoning_params:
            print(f"Reasoning: {json.dumps(reasoning_params, ensure_ascii=False)}", flush=True)
        try:
            print(json.dumps(context_raw, indent=2, ensure_ascii=False), flush=True)
        except Exception:
            print("[Payload log] Could not serialize context", flush=True)
        print("--- END LLM REQUEST ---", flush=True)
        print("=" * 80 + "\n", flush=True)

    def _log_usage(self, usage_data):
        if usage_data:
            print(
                f"[LLM Usage] Prompt: {usage_data.get('prompt_tokens', '?')}, "
                f"Completion: {usage_data.get('completion_tokens', '?')}, "
                f"Cached: {usage_data.get('cached_tokens', 0)}, "
                f"Total: {usage_data.get('total_tokens', '?')}",
                flush=True,
            )

    def _resolve_model_key(self, key_or_bare: str) -> str | None:
        """
        Try to resolve a bare model ID to a full 'provider:model_id' key.
        Returns None if no match or ambiguous.
        """
        if not key_or_bare:
            return None
        candidates = [k for k in LLM_MODELS if k.endswith(f":{key_or_bare}")]
        if len(candidates) == 1:
            return candidates[0]
        if len(candidates) > 1:
            print(f"[LLM Executor] Ambiguous model '{key_or_bare}' matches {candidates}. Use full 'provider:model_id' key.", flush=True)
            return None
        return None