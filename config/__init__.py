# config/__init__.py
# Aggregated configuration: builds a unified LLM_MODELS dict from per-provider model lists.
#
# Model key format: "provider:model_id" (e.g. "gemini:gemini-3.5-flash", "cxaim:deepseek-v4-flash")
# - provider  → routes to the correct API handler
# - model_id  → the string sent to the API as the model name
# - display_name → human-readable name shown in the UI

from copy import deepcopy

from .providers import PROVIDERS, SESSIONS_DIR, AGENTS_DIR
from .model_lists import MODEL_LISTS

# summarizer_priority: public_shared 记忆压缩的总结者优选权重。
# 0/缺失 = 不参与优选（仅在无 ranked 候选时兜底）；正数越大越优先。
# 间隔 10 是为了后续插入新档位时不需重排已有值。
DEFAULT_LLM_PROFILES = {
    "flash": {
        "model": "cxaim:deepseek-v4-flash",
        "temperature": 0.1,
        "max_tokens": 8000,
        "params": {"reasoning_effort": "high"},
        "summarizer_priority": 10,
    },
    "roleplay": {
        "model": "deepseek:deepseek-v4-pro",
        "temperature": 0.5,
        "max_tokens": 8000,
        "params": {"reasoning_effort": "high"},
        "summarizer_priority": 20,
    },
    "coding": {
        "model": "deepseek:deepseek-v4-pro",
        "temperature": 0.15,
        "max_tokens": 8000,
        "params": {"reasoning_effort": "high"},
        "summarizer_priority": 50,
    },
    "envelope": {
        "model": "deepseek:deepseek-v4-pro",
        "temperature": 0.15,
        "max_tokens": 8000,
        "params": {"reasoning_effort": "none"},
        "summarizer_priority": 30,
    },
    "orchestrator": {
        "model": "deepseek:deepseek-v4-pro",
        "temperature": 0.1,
        "max_tokens": 8000,
        "params": {"reasoning_effort": "high"},
        "summarizer_priority": 40,
    },
}


def get_default_llm_profiles() -> dict:
    """Return an independent default profile registry for settings migration."""
    return deepcopy(DEFAULT_LLM_PROFILES)


# ── Build aggregated model dictionary ──
# Each entry:
#   key = "provider:model_id"
#   value = model config dict + "provider" + "model_id" (the bare API name)
LLM_MODELS: dict = {}
for provider_name, models in MODEL_LISTS.items():
    for model_id, config in models.items():
        key = f"{provider_name}:{model_id}"
        LLM_MODELS[key] = {
            **config,
            "provider": provider_name,
            "model_id": model_id,          # bare ID sent to the API
        }


def get_model_id_from_key(key: str) -> str:
    """Extract the bare model ID from a 'provider:model_id' key."""
    return key.split(":", 1)[1] if ":" in key else key


def get_provider_from_key(key: str) -> str:
    """Extract the provider name from a 'provider:model_id' key."""
    return key.split(":", 1)[0] if ":" in key else ""


def resolve_model_key(key_or_bare: str) -> str:
    """
    Resolve a value to a valid model_key in LLM_MODELS.

    - If already a valid key (e.g. 'gemini:gemini-3.5-flash'), return as-is.
    - If a bare model_id (e.g. 'gemini-3.5-flash'), try to find exactly one
      match in LLM_MODELS.
    - If empty, raises KeyError — no silent fallback.

    Raises KeyError if ambiguous, not found, or empty.
    """
    if not key_or_bare:
        raise KeyError(
            "No model specified. Configure a valid model in the selected "
            "LLM profile (e.g. 'deepseek:deepseek-v4-pro')."
        )
    if key_or_bare in LLM_MODELS:
        return key_or_bare
    candidates = [k for k in LLM_MODELS if k.endswith(f":{key_or_bare}")]
    if len(candidates) == 1:
        return candidates[0]
    if len(candidates) > 1:
        raise KeyError(
            f"Model '{key_or_bare}' is ambiguous: matches {candidates}. "
            "Use full 'provider:model_id' format."
        )
    raise KeyError(f"Model '{key_or_bare}' not found in any provider. Available: {len(LLM_MODELS)} models.")


def resolve_llm_task_config(global_settings: dict, agent_config: dict) -> dict:
    """
    Resolve the complete LLM invocation configuration for an Agent.

    Global override remains an independent temporary control plane and takes
    precedence over every profile. Without it, an Agent must reference one
    named entry from settings.json's llm_profiles registry.
    """
    global_override = global_settings.get("global_llm_override", {})
    override_enabled = global_override.get("enabled", False)

    if override_enabled:
        source_config = global_override
        source_name = "global_llm_override"
    else:
        profile_name = agent_config.get("llm_profile", "")
        profiles = global_settings.get("llm_profiles", {})

        if not profile_name:
            raise KeyError(
                f"Agent '{agent_config.get('agent_id', '<unknown>')}' has no "
                "'llm_profile'. Assign a named profile in its Blueprint."
            )
        if not isinstance(profiles, dict) or profile_name not in profiles:
            raise KeyError(
                f"Agent '{agent_config.get('agent_id', '<unknown>')}' references "
                f"unknown llm_profile '{profile_name}'."
            )

        source_config = profiles[profile_name]
        if not isinstance(source_config, dict):
            raise TypeError(f"llm_profile '{profile_name}' must be an object.")
        source_name = profile_name

    model_key = resolve_model_key(source_config.get("model", ""))
    model_info = LLM_MODELS[model_key]
    temperature = source_config.get("temperature", 0.5)
    if model_info.get("supports_temperature") is False:
        temperature = None

    configured_params = source_config.get("params", {})
    if not isinstance(configured_params, dict):
        raise TypeError(f"LLM configuration '{source_name}' has non-object params.")

    reasoning_params = {}
    reasoning_config = model_info.get("reasoning_config")
    if reasoning_config:
        field = reasoning_config["field"]
        value = configured_params.get(field, reasoning_config.get("default"))
        if value is not None:
            reasoning_params[field] = value

    return {
        "source": source_name,
        "model_key": model_key,
        "model": get_model_id_from_key(model_key),
        "temperature": temperature,
        "max_tokens": source_config.get("max_tokens", 8000),
        "reasoning_params": reasoning_params,
    }


# ── Re-export for backward compatibility with scripts that import ──
# Scripts importing SESSIONS_DIR, AGENTS_DIR will continue to work.
__all__ = [
    "PROVIDERS", "SESSIONS_DIR", "AGENTS_DIR",
    "LLM_MODELS",
    "get_model_id_from_key", "get_provider_from_key",
    "resolve_model_key", "resolve_llm_task_config",
    "DEFAULT_LLM_PROFILES", "get_default_llm_profiles",
]