# src/providers/base.py
# Abstract base class for LLM API providers.

from abc import ABC, abstractmethod
from typing import Generator, Any


class BaseProvider(ABC):
    """Interface that every LLM API provider must implement."""

    @abstractmethod
    def create_client(self):
        """Initialize and return the API client for this provider."""
        ...

    @abstractmethod
    def prepare_messages(self, openai_messages: list) -> Any:
        """
        Convert OpenAI-format messages to the provider's native format.
        
        Args:
            openai_messages: list of dicts with role, content, attachments, etc.
        
        Returns:
            Provider-specific message format.
        """
        ...

    @abstractmethod
    def prepare_request(self, model_id: str, messages: Any,
                        temperature: float | None = 0.5,
                        max_tokens: int = 8000,
                        reasoning_params: dict = None) -> dict:
        """
        Build the keyword arguments for the API call.
        
        Args:
            model_id: bare model ID string (e.g. "gemini-3.5-flash")
            messages: messages in provider-native format (from prepare_messages)
            temperature: sampling temperature (None = omit from request)
            max_tokens: maximum output tokens
            reasoning_params: provider-specific reasoning config (e.g. {"thinking_level": "high"})
        
        Returns:
            dict of kwargs to pass to the client's create/generate method.
        """
        ...

    @abstractmethod
    def process_stream(self, response) -> Generator[dict, None, None]:
        """
        Yield events from a streaming API response.
        
        Each yielded dict has:
            {"type": "content", "data": "text_chunk"}   — visible text
            {"type": "reasoning", "data": "thinking..."} — CoT / reasoning (if supported)
            {"type": "usage", "data": {...}}             — token usage metadata
        
        Args:
            response: the raw stream response object from the API call.
        
        Yields:
            Event dicts as described above.
        """
        ...

    @abstractmethod
    def supports_images(self) -> bool:
        """Whether this provider supports image attachments in messages."""
        ...
