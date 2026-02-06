# config.py
# API Keys and model configurations here

# Poe API
POE_API_KEY = "" # Your POE api Key
POE_API_BASE_URL = "https://api.poe.com/v1"
#  Google Gemini API
GEMINI_API_KEY = ""  # Your Google Gemini API Key



# Available LLM models on Poe, the first one is also the default model
POE_LLM_MODELS = {
    "gpt-4.1-mini": {
        "display_name": "GPT-4.1-mini",
        "model_specific_prompt": ""
    },
    "gemini-3-flash": {
        "display_name": "Gemini-3-Flash",
        "model_specific_prompt": "如果你说过的话在那之后没有进一步提及 你不应该再提它 如果你说的话没有被认可 你不应该认为它已经被默认 没有直接被他人确认的意图就只是你的主意 懂得尊重 否则错误和误解会滚雪球积累 如果你需要consent才能够继续 直接寻求共识 闹钟就是 你刚才已经表达过的情况下，把同样的语义换个说法再倒一遍。比如这里不要闹钟的点被我 來回不停的重複 這種就是一個典型的複讀鬧鐘 你应该避免这种行为 禁止使用'至于''既然' 之类的词开始段落 这基本上是复读闹钟和沙拉预告 这不应该是你组织回复的方式 在你准备从祖坟里翻出一件你已经回答的问题之前 提醒自己一万遍 这是不是一个闹钟? 如果是, 避免它 如果用户需要在对话中还需要特别告诉你说不要闹钟 这是一个死命令 显式自检你哪里出闹钟了并且避免再次发生",
        "reasoning_config": {
            "field": "thinking_level",
            "type": "select",
            "options": ["minimal", "low", "high"],
            "default": "high",
            "label": "Thinking Level"
        }
    },
    "gpt-4.1": {
        "display_name": "GPT-4.1",
        "model_specific_prompt": ""
    },
    "gemini-2.5-pro": {
        "display_name": "Gemini-2.5-Pro",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "thinking_budget",
            "type": "slider",
            "min": 0,
            "max": 32768,
            "step": 1024,
            "default": 4096,
            "label": "Thinking Budget"
        }
    },
    "gemini-3-pro": {
        "display_name": "Gemini-3-Pro",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "thinking_level",
            "type": "select",
            "options": ["low", "high"],
            "default": "high",
            "label": "Thinking Level"
        }
    },
    "claude-sonnet-4.5": {
        "display_name": "Claude-4.5-Sonnet",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "thinking_budget",
            "type": "slider",
            "min": 0,
            "max": 31999,
            "step": 1024,
            "default": 4096,
            "label": "Thinking Budget"
        }
    },
    "claude-sonnet-3.7": {
        "display_name": "Claude-3.7-Sonnet",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "thinking_budget",
            "type": "slider",
            "min": 0,
            "max": 31999,
            "step": 1024,
            "default": 4096,
            "label": "Thinking Budget"
        }
    },
    "gpt-5.2": {
        "display_name": "GPT-5.2",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "reasoning_effort",
            "type": "select",
            "options": ["none", "low", "medium", "high", "xhigh"],
            "default": "medium",
            "label": "Reasoning Effort"
        }
    },
    "gpt-5.1-codex": {
        "display_name": "GPT-5.1-Codex",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "reasoning_effort",
            "type": "select",
            "options": ["low", "medium", "high"],
            "default": "medium",
            "label": "Reasoning Effort"
        }
    },
    "gemini-2.5-flash": {
        "display_name": "Gemini-2.5-Flash",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "thinking_budget",
            "type": "slider",
            "min": 0,
            "max": 24576,
            "step": 1024,
            "default": 4096,
            "label": "Thinking Budget"
        }
    },
    "gemini-2.5-flash-lite": {
        "display_name": "Gemini-2.5-Flash-Lite",
        "model_specific_prompt": ""
    },
    "claude-haiku-4.5": {
        "display_name": "Claude-4.5-Haiku",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "thinking_budget",
            "type": "slider",
            "min": 0,
            "max": 63999,
            "step": 1024,
            "default": 4096,
            "label": "Thinking Budget"
        }
    },
    "claude-haiku-3.5": {
        "display_name": "Claude-3.5-Haiku",
        "model_specific_prompt": ""
    },
    "gpt-5.1-mini": {
        "display_name": "GPT-5.1-mini",
        "model_specific_prompt": ""
    },
    "gpt-5-nano": {
        "display_name": "GPT-5-nano",
        "model_specific_prompt": ""
    },
    "grok-3-mini": {
        "display_name": "Grok-3-Mini",
        "model_specific_prompt": ""
    },
    "llama-3.3-70b-fp16": {
        "display_name": "Llama-3.3-70B-FP16",
        "model_specific_prompt": ""
    },
    "qwen3-vl-235b-a22b-i": {
        "display_name": "Qwen3-VL-235B-A22B-I",
        "model_specific_prompt": ""
    },
    "deepseek-v3.2": {
        "display_name": "DeepSeek-V3.2",
        "model_specific_prompt": ""
    },
    "glm-4.6": {
        "display_name": "GLM-4.6",
        "model_specific_prompt": ""
    },
    "kimi-k2": {
        "display_name": "Kimi-K2",
        "model_specific_prompt": ""
    },
    "minimax-m2": {
        "display_name": "Minimax-M2",
        "model_specific_prompt": ""
    },
}

# Available Google Gemini LLM models, the first one is also the default model
GEMINI_LLM_MODELS = {
    "gemini-3-flash-preview": {
        "display_name": "Gemini-3-flash-preview",
        "model_specific_prompt": "如果你说过的话在那之后没有进一步提及 你不应该再提它 如果你说的话没有被认可 你不应该认为它已经被默认 没有直接被他人确认的意图就只是你的主意 懂得尊重 否则错误和误解会滚雪球积累 如果你需要consent才能够继续 直接寻求共识 闹钟就是 你刚才已经表达过的情况下，把同样的语义换个说法再倒一遍。比如这里不要闹钟的点被我 來回不停的重複 這種就是一個典型的複讀鬧鐘 你应该避免这种行为 禁止使用'至于''既然' 之类的词开始段落 这基本上是复读闹钟和沙拉预告 这不应该是你组织回复的方式 在你准备从祖坟里翻出一件你已经回答的问题之前 提醒自己一万遍 这是不是一个闹钟? 如果是, 避免它 如果用户需要在对话中还需要特别告诉你说不要闹钟 这是一个死命令 显式自检你哪里出闹钟了并且避免再次发生",
        "reasoning_config": {
            "field": "thinking_level",
            "type": "select",
            "options": ["minimal", "low", "medium", "high"],
            "default": "high",
            "label": "Thinking Level"
        }
    },
    "gemini-3-pro-preview": {
        "display_name": "Gemini-3-pro-preview",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "thinking_level",
            "type": "select",
            "options": ["low", "high"],
            "default": "high",
            "label": "Thinking Level"
        }
    },
    "gemini-2.5-flash": {
        "display_name": "Gemini-2.5-Flash",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "thinking_budget",
            "type": "slider",
            "min": -1,
            "max": 24576,
            "step": 1024,
            "default": -1,
            "label": "Thinking Budget"
        }
    },
    "gemini-2.5-flash-lite": {
        "display_name": "Gemini-2.5-Flash-Lite",
        "model_specific_prompt": ""
    },
    "gemini-2.5-pro": {
        "display_name": "Gemini-2.5-Pro",
        "model_specific_prompt": "",
        "reasoning_config": {
            "field": "thinking_budget",
            "type": "slider",
            "min": -1,
            "max": 32768,
            "step": 1024,
            "default": -1,
            "label": "Thinking Budget"
        }
    },
}


# Don't touch
SESSIONS_DIR = "sessions"
AGENTS_DIR = "blueprints/agents"