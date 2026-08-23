# src/providers/deepseek_provider.py
# Provider for DeepSeek's own API (api.deepseek.com).
# Extends OpenAIProvider with DeepSeek-specific reasoning param mapping.

from .openai_provider import OpenAIProvider


class DeepSeekProvider(OpenAIProvider):
    """
    DeepSeek API provider.

    Differences from standard OpenAI-compatible:
    - Does NOT support image attachments
    - Reasoning params need mapping: reasoning_effort="none" → thinking=disabled
    - Stream may include reasoning_content field
    - reasoning 回传使用 <think> / </think> 标签（DeepSeek V4 原生 thinking token）
    """

    def prepare_messages(self, openai_messages: list) -> list:
        """DeepSeek 专用：reasoning 以 <think> / </think> 标签回传，不处理图片。"""
        prepared = []
        for msg in openai_messages:
            role = msg["role"]
            text_content = msg.get("content", "")

            reasoning = msg.get("reasoning")
            if reasoning and role == "assistant":
                text_content = (
                    "<think>\n"
                    + reasoning
                    + "\n</think>\n\n"
                    + text_content
                )

            prepared.append({"role": role, "content": text_content})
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
            extra_body = {}
            reasoning_value = reasoning_params.get("reasoning_effort")
            if reasoning_value == "none":
                extra_body["thinking"] = {"type": "disabled"}
            elif reasoning_value in ("high", "max"):
                extra_body["thinking"] = {"type": "enabled"}
                extra_body["reasoning_effort"] = reasoning_value
            # Pass through any other reasoning params
            for k, v in reasoning_params.items():
                if k != "reasoning_effort":
                    extra_body[k] = v
            kwargs["extra_body"] = extra_body if extra_body else None

        return kwargs
