# config/providers.py
# API keys and provider definitions.
# This file contains sensitive credentials — do not commit.

# ── Provider: Poe (OpenAI-compatible) ──
POE_API_KEY = ""
POE_BASE_URL = "https://api.poe.com/v1"

# ── Provider: Google Gemini ──
GEMINI_API_KEY = ""

# ── Provider: DeepSeek (自有API) ──
DEEPSEEK_API_KEY = ""
DEEPSEEK_BASE_URL = "https://api.deepseek.com"

# ── Directory paths (non-sensitive) ──
SESSIONS_DIR = "sessions"
AGENTS_DIR = "blueprints/agents"

# ── Provider registry ──
PROVIDERS = {
    "poe": {
        "type": "openai",
        "api_key": POE_API_KEY,
        "base_url": POE_BASE_URL,
        "supports_images": True,
    },
    "gemini": {
        "type": "gemini",
        "api_key": GEMINI_API_KEY,
    },
    "deepseek": {
        "type": "deepseek",
        "api_key": DEEPSEEK_API_KEY,
        "base_url": DEEPSEEK_BASE_URL,
        "supports_images": False,
    },
}
