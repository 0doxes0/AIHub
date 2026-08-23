# src/providers/gemini_provider.py
# Provider for Google Gemini API (using google-genai SDK).

import os
import sys
from pathlib import Path
from typing import Generator

from google import genai
from google.genai import types

from .base import BaseProvider

sys.path.append(os.path.join(os.path.dirname(__file__), '..', '..'))
from config import SESSIONS_DIR


class GeminiProvider(BaseProvider):
    """
    Provider for Google Gemini API.
    
    Uses the google-genai SDK (google.genai.client).
    Converts OpenAI-format messages to Gemini's Content/Parts structure.
    """

    def __init__(self, provider_config: dict):
        self.config = provider_config
        self.client = None

    def create_client(self):
        if self.client is None:
            self.client = genai.Client(
                api_key=self.config["api_key"],
                http_options=types.HttpOptions(timeout=120000),  # 总请求超时120秒(单位ms), Gemini只有total timeout
            )
        return self.client

    def prepare_messages(self, openai_messages: list) -> tuple:
        """
        Convert OpenAI-format messages to Gemini format.
        
        Returns:
            (gemini_contents, system_instruction)
            gemini_contents: list of types.Content
            system_instruction: str or None
        """
        system_instruction = None
        gemini_contents = []

        for msg in openai_messages:
            role = msg["role"]
            if role == "system":
                system_instruction = msg["content"]
                continue

            gemini_role = "user" if role == "user" else "model"
            parts = []

            # 原生思考链：Gemini 支持 thought part，直接作为独立 Part 传入
            reasoning = msg.get("reasoning")
            if reasoning and gemini_role == "model":
                parts.append(types.Part.from_text(text=reasoning, thought=True))

            parts.append(types.Part.from_text(text=msg["content"]))

            # Handle attachments
            for att in msg.get("attachments", []):
                if att["type"] == "image":
                    img_path = Path(SESSIONS_DIR) / att["path"]
                    if img_path.exists():
                        try:
                            img_bytes = img_path.read_bytes()
                            parts.append(types.Part.from_bytes(
                                data=img_bytes,
                                mime_type=att.get("mime", "image/png")
                            ))
                        except Exception as e:
                            print(f"[GeminiProvider] Error reading image {img_path}: {e}")

            gemini_contents.append(types.Content(role=gemini_role, parts=parts))

        return gemini_contents, system_instruction

    def prepare_request(self, model_id: str, messages: tuple,
                        temperature: float | None = 0.5,
                        max_tokens: int = 10000,
                        reasoning_params: dict = None) -> dict:
        """
        messages is the (gemini_contents, system_instruction) tuple from prepare_messages.
        """
        gemini_contents, system_instruction = messages

        # Build ThinkingConfig if reasoning params present
        thinking_config = None
        if reasoning_params:
            thinking_config = types.ThinkingConfig(include_thoughts=True)
            if "thinking_budget" in reasoning_params:
                try:
                    thinking_config.thinking_budget = int(reasoning_params["thinking_budget"])
                except (ValueError, TypeError):
                    pass
            if "thinking_level" in reasoning_params:
                level_val = str(reasoning_params["thinking_level"]).upper()
                try:
                    thinking_config.thinking_level = getattr(
                        types.ThinkingConfigThinkingLevel, level_val
                    )
                except AttributeError:
                    thinking_config.thinking_level = level_val

        config_kwargs = {
            "system_instruction": system_instruction,
            "max_output_tokens": max_tokens,
        }
        if temperature is not None:
            config_kwargs["temperature"] = temperature
        if thinking_config:
            config_kwargs["thinking_config"] = thinking_config

        return {
            "model": model_id,
            "contents": gemini_contents,
            "config": types.GenerateContentConfig(**config_kwargs),
        }

    def process_stream(self, response) -> Generator[dict, None, None]:
        """Yield content and usage events from a Gemini stream."""
        for chunk in response:
            # Check for valid candidates
            if not chunk.candidates or not chunk.candidates[0].content.parts:
                continue

            for part in chunk.candidates[0].content.parts:
                if part.text:
                    # include_thoughts=True 时，thinking parts 的 thought 属性为 True
                    if getattr(part, 'thought', False):
                        yield {"type": "reasoning", "data": part.text}
                    else:
                        yield {"type": "content", "data": part.text}

            # Usage metadata
            if chunk.usage_metadata:
                m = chunk.usage_metadata
                yield {
                    "type": "usage",
                    "data": {
                        "prompt_tokens": m.prompt_token_count,
                        "completion_tokens": m.candidates_token_count,
                        "total_tokens": m.total_token_count,
                        "cached_tokens": getattr(m, "cached_content_token_count", 0) or 0,
                    }
                }

    def supports_images(self) -> bool:
        return True
