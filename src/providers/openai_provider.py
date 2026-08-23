# src/providers/openai_provider.py
# Provider for OpenAI-compatible APIs (cxaim, etc.)

import os
import sys
import json
import base64
from pathlib import Path
from typing import Generator

import openai

from .base import BaseProvider

sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))
from config import SESSIONS_DIR


class OpenAIProvider(BaseProvider):
    """
    Provider for any OpenAI-compatible chat completions API.
    
    Supports:
    - Standard chat completions with streaming
    - Image attachments (when supports_images=True)
    - extra_body passthrough for provider-specific params
    - reasoning_content extraction from stream deltas
    """

    def __init__(self, provider_config: dict):
        self.config = provider_config
        self.client = None

    def create_client(self):
        if self.client is None:
            self.client = openai.OpenAI(
                api_key=self.config["api_key"],
                base_url=self.config["base_url"],
                timeout=openai.Timeout(connect=20.0, read=180.0, write=10.0, pool=10.0),  
            )
        return self.client

    def prepare_messages(self, openai_messages: list) -> list:
        """Convert OpenAI-format messages, handling image attachments and native reasoning."""
        prepared = []
        for msg in openai_messages:
            role = msg["role"]
            text_content = msg.get("content", "")
            attachments = msg.get("attachments", [])

            # 原生思考链：OpenAI-compatible API 无独立 reasoning 通道，
            # 合并进 content 以 <thinking> 标签包裹（DeepSeek/Anthropic 训练数据中的标准格式）
            reasoning = msg.get("reasoning")
            if reasoning and role == "assistant":
                text_content = f"<thinking>\n{reasoning}\n</thinking>\n\n{text_content}"

            if not attachments or not self.supports_images():
                # Plain text message — keep simple for cache efficiency
                prepared.append({"role": role, "content": text_content})
                if attachments and not self.supports_images():
                    print(f"[OpenAIProvider] Warning: Dropping {len(attachments)} attachment(s) - provider doesn't support images", flush=True)
                continue

            # Multimodal: content becomes an array
            content_list = [{"type": "text", "text": text_content}]
            for att in attachments:
                if att["type"] == "image":
                    img_path = Path(SESSIONS_DIR) / att["path"]
                    if img_path.exists():
                        try:
                            b64 = base64.b64encode(img_path.read_bytes()).decode("utf-8")
                            content_list.append({
                                "type": "image_url",
                                "image_url": {
                                    "url": f"data:{att.get('mime', 'image/png')};base64,{b64}"
                                }
                            })
                        except Exception as e:
                            print(f"[OpenAIProvider] Error encoding image {img_path}: {e}")
            prepared.append({"role": role, "content": content_list})
        return prepared

    def prepare_request(self, model_id: str, messages: list,
                        temperature: float | None = 0.5,
                        max_tokens: int = 8000,
                        reasoning_params: dict = None) -> dict:
        kwargs = {
            "model": model_id,
            "messages": messages,
            "stream": True,
            "max_tokens": max_tokens,
            "stream_options": {"include_usage": True},
        }
        if temperature is not None:
            kwargs["temperature"] = temperature
        if reasoning_params:
            kwargs["extra_body"] = reasoning_params
        return kwargs

    def process_stream(self, response) -> Generator[dict, None, None]:
        """Yield content, usage, and reasoning events from an OpenAI stream."""
        for chunk in response:
            # Usage metadata chunk
            if chunk.usage:
                usage = chunk.usage
                cached = (
                    getattr(usage.prompt_tokens_details, "cached_tokens", 0)
                    if hasattr(usage, "prompt_tokens_details") and usage.prompt_tokens_details
                    else 0
                )
                yield {
                    "type": "usage",
                    "data": {
                        "prompt_tokens": usage.prompt_tokens,
                        "completion_tokens": usage.completion_tokens,
                        "total_tokens": usage.total_tokens,
                        "cached_tokens": cached,
                    }
                }
                continue

            if not chunk.choices:
                continue

            delta = chunk.choices[0].delta

            # Reasoning content (e.g. DeepSeek's reasoning_content field)
            reasoning = getattr(delta, "reasoning_content", None)
            if reasoning:
                yield {"type": "reasoning", "data": reasoning}

            # Visible text content
            if delta.content:
                yield {"type": "content", "data": delta.content}

    def supports_images(self) -> bool:
        return self.config.get("supports_images", True)
