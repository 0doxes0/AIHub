# src/providers/__init__.py
# Provider registry — maps provider names to handler instances.

from config import PROVIDERS
from .openai_provider import OpenAIProvider
from .gemini_provider import GeminiProvider
from .deepseek_provider import DeepSeekProvider


class ProviderRegistry:
    """
    Manages all LLM provider instances.
    
    Usage:
        registry = ProviderRegistry()
        provider = registry.get("cxaim")
        client = provider.create_client()
        ...
    """

    def __init__(self):
        self._providers = {}

    def get(self, provider_name: str):
        """Get or create a provider handler by name (e.g. 'cxaim', 'gemini', 'deepseek')."""
        if provider_name not in self._providers:
            config = PROVIDERS.get(provider_name)
            if not config:
                raise KeyError(f"Unknown provider: '{provider_name}'. Available: {list(PROVIDERS.keys())}")
            self._providers[provider_name] = self._build(config)
        return self._providers[provider_name]

    def _build(self, config: dict):
        ptype = config["type"]
        if ptype == "openai":
            return OpenAIProvider(config)
        elif ptype == "gemini":
            return GeminiProvider(config)
        elif ptype == "deepseek":
            return DeepSeekProvider(config)
        else:
            raise ValueError(f"Unknown provider type: '{ptype}'")

    def list_providers(self) -> list[str]:
        return list(PROVIDERS.keys())

    def get_provider_for_model(self, model_key: str) -> str:
        """Extract provider name from a 'provider:model_id' key."""
        from config import get_provider_from_key
        return get_provider_from_key(model_key)


# Singleton for convenience
_default_registry = None

def get_registry() -> ProviderRegistry:
    global _default_registry
    if _default_registry is None:
        _default_registry = ProviderRegistry()
    return _default_registry
