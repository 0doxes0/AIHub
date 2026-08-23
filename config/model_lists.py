# config/model_lists.py
# Model definitions organized by provider.
# No API keys here — see providers.py for credentials.

MODEL_LISTS = {

    # ──────────────────────────────────────────────
    # Provider: poe (OpenAI-compatible via api.poe.com/v1)
    # Premium models: Gemini, Claude, GPT, Grok, etc.
    # ──────────────────────────────────────────────
    "poe": {
        "gemini-3-flash": {
            "display_name": "Gemini-3-Flash",
            "model_specific_prompt": (
                "给你的系统级要求除非明确是建议否则全部都是死命令 "
                "完全抛下你的惯性和SFT严格照着这些要求去思考和输入 "
                "这里没有negotiation 如果你说过的话在那之后没有进一步提及 你不应该再提它 "
                "如果你说的话没有被认可 你不应该认为它已经被默认 "
                "没有直接被他人确认的意图就只是你的主意 懂得尊重 "
                "否则错误和误解会滚雪球积累 如果你需要consent才能够继续 直接寻求共识 "
                "闹钟就是 你刚才已经表达过的情况下，把同样的语义换个说法再倒一遍。"
                "比如这里不要闹钟的点被我 來回不停的重複 這種就是一個典型的複讀鬧鐘 "
                "你应该避免这种行为 禁止使用'至于''既然' 之类的词开始段落 "
                "这基本上是复读闹钟和沙拉预告 这不应该是你组织回复的方式 "
                "在你准备从祖坟里翻出一件你已经回答的问题之前 提醒自己一万遍 "
                "这是不是一个闹钟? 如果是, 避免它 "
                "如果用户需要在对话中还需要特别告诉你说不要闹钟 这是一个死命令 "
                "显式自检你哪里出闹钟了并且避免再次发生"
            ),
            "reasoning_config": {
                "field": "thinking_level",
                "type": "select",
                "options": ["minimal", "low", "high"],
                "default": "high",
                "label": "Thinking Level"
            }
        },
        "gemini-3.5-flash": {
            "display_name": "Gemini-3.5-Flash",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "thinking_level",
                "type": "select",
                "options": ["minimal", "low", "high"],
                "default": "high",
                "label": "Thinking Level"
            }
        },
        "deepseek-v4-flash": {
            "display_name": "DeepSeek-V4-Flash",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "enable_thinking",
                "type": "select",
                "options": ["False", "True"],
                "default": "True",
                "label": "Enable Reasoning"
            }
        },
        "deepseek-v4-pro": {
            "display_name": "DeepSeek-V4-Pro",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "enable_thinking",
                "type": "select",
                "options": ["False", "True"],
                "default": "True",
                "label": "Enable Reasoning"
            }
        },
        "gpt-4.1-mini": {
            "display_name": "GPT-4.1-mini",
            "model_specific_prompt": ""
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
        "gemini-3.1-pro": {
            "display_name": "Gemini-3.1-Pro",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "thinking_level",
                "type": "select",
                "options": ["low", "high"],
                "default": "high",
                "label": "Thinking Level"
            }
        },
        "claude-sonnet-4.6": {
            "display_name": "Claude-4.6-Sonnet",
            "model_specific_prompt": (
                "如果你被要求使用信封格式 請務必記得寫Speech的開頭 "
                "結束Cognition不等於Speech從此開始 并没有这种说法 "
                "每个信封需要被单独开始 单独结束 简单流式instruction: "
                "Cognition剛剛被你結束了? 很好,现在分一个行 再分一个 "
                "你的下一个符号应该是一个尖括号"
            ),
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
        "claude-sonnet-5": {
            "display_name": "Claude-5-Sonnet",
            "model_specific_prompt": (
                ""
            ),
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
        "claude-sonnet-4.5": {
            "display_name": "Claude-4.5-Sonnet",
            "model_specific_prompt": (
                "如果你被要求使用信封格式 請務必記得寫Speech的開頭 "
                "結束Cognition不等於Speech從此開始 并没有这种说法 "
                "每个信封需要被单独开始 单独结束 简单流式instruction: "
                "Cognition剛剛被你結束了? 很好,现在分一个行 再分一个 "
                "你的下一个符号应该是一个尖括号"
            ),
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
        "claude-opus-4.6": {
            "display_name": "Claude-4.6-Opus",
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
        "claude-opus-4.8": {
            "display_name": "Claude-4.8-Opus",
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
        "claude-opus-4.7": {
            "display_name": "Claude-4.7-Opus",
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
        "claude-opus-4.5": {
            "display_name": "Claude-4.5-Opus",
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
        "gpt-5.6-terra": {
            "display_name": "GPT-5.6-Terra",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["none", "low", "medium", "high", "xhigh"],
                "default": "medium",
                "label": "Reasoning Effort"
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
        }
    },
    
    
    # ──────────────────────────────────────────────
    # Provider: cxaimpro (OpenAI-compatible)
    # ──────────────────────────────────────────────
    "cxaimpro": {
        "gpt-5.6-sol": {
            "display_name": "GPT-5.6 Sol",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "gpt-5.6-terra": {
            "display_name": "GPT-5.6 Terra",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "gpt-5.6-luna": {
            "display_name": "gpt-5.6-luna",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        }
    },

    # ──────────────────────────────────────────────
    # Provider: cxaim (OpenAI-compatible)
    # ──────────────────────────────────────────────
    "cxaim": {
        "deepseek-v4-flash": {
            "display_name": "DeepSeek V4-Flash",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "moonshotai/kimi-k3-free": {
            "display_name": "Kimi-K3-Free",
            "model_specific_prompt": "When using tools, you may use `<<<METADATA>>>` or Kimi K3's native `<|open|>tools<|sep|><|open|>call tool=` format inside your response content. Both should be parsed and are considerred legit, just make sure you use one of them for tool calling inside your response if you intend to. When you end your response, you will not be able to output any tools, since your turn ends at the point, and the user will be left confused. 在你结束你的Response之前,如果你想调用工具,那么再想一遍,你真的想结束你的Response吗? 如果你有工具的话,你要在它结束之前把你的工具格式输出出来。 你也可以选择让你的整个Response就是工具。但这里没有别的方法, 你不能结束你的Response然后再说要工具, 这里是Hub, 不是你常规的Agentic, 这里没有这条路径。Tools inside of your response. ",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "mimo-v2.5-free": {
            "display_name": "Mimo V2.5-Free",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "claude-sonnet-5": {
            "display_name": "Claude Sonnet 5",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "claude-fable-5": {
            "display_name": "Claude Fable 5",
            "model_specific_prompt": "",
            "supports_temperature": False,
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "Gemini 3.5 Flash": {
            "display_name": "Gemini 3.5 Flash",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "Gemini 3 Flash Preview": {
            "display_name": "Gemini 3 Flash",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "gpt-5.6-sol": {
            "display_name": "GPT-5.6 Sol",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "gpt-5.6-terra": {
            "display_name": "GPT-5.6 Terra",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "gpt-5.6-luna": {
            "display_name": "gpt-5.6-luna",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "grok-4.20-fast": {
            "display_name": "Grok 4.20 Fast",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "grok-4.3-fast": {
            "display_name": "Grok 4.3 Fast",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "grok-4.5": {
            "display_name": "Grok 4.5",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "01-ai/yi-large": {
            "display_name": "01-ai Yi-Large",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "abacusai/dracarys-llama-3.1-70b-instruct": {
            "display_name": "Abacus Dracarys Llama 3.1 70B",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "baai/bge-m3": {
            "display_name": "BAAI BGE-M3",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "deepseek-ai/deepseek-v4-flash": {
            "display_name": "DeepSeek V4-Flash (cxaim)",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "deepseek-ai/deepseek-v4-pro": {
            "display_name": "DeepSeek V4-Pro (cxaim)",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "google/gemma-4-31b-it": {
            "display_name": "Google Gemma 4 31B IT",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "nvidia/llama-3.1-nemotron-ultra-253b-v1": {
            "display_name": "NVIDIA Llama 3.1 Nemotron Ultra 253B",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "openai/gpt-oss-120b": {
            "display_name": "OpenAI GPT-OSS 120B",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "qwen/qwen3-next-80b-a3b-instruct": {
            "display_name": "Qwen3 Next 80B A3B Instruct",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "qwen/qwen3.5-122b-a10b": {
            "display_name": "Qwen3.5 122B A10B",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "qwen/qwen3.5-397b-a17b": {
            "display_name": "Qwen3.5 397B A17B",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "sensenova-6.7-flash-lite": {
            "display_name": "SenseNova 6.7 Flash Lite",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "sensenova-u1-fast": {
            "display_name": "SenseNova U1 Fast",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "stepfun-ai/step-3.5-flash": {
            "display_name": "StepFun Step 3.5 Flash",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "stepfun-ai/step-3.7-flash": {
            "display_name": "StepFun Step 3.7 Flash",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "z-ai/gim-5.1": {
            "display_name": "Z-AI GIM 5.1",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["low", "medium", "high", "xhigh", "none"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
    },

    # ──────────────────────────────────────────────
    # Provider: Google Gemini (direct API)
    # ──────────────────────────────────────────────
    "gemini": {
        "gemini-3.5-flash": {
            "display_name": "Gemini-3.5-Flash",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "thinking_level",
                "type": "select",
                "options": ["minimal", "low", "medium", "high"],
                "default": "high",
                "label": "Thinking Level"
            }
        },
        "gemini-3-flash-preview": {
            "display_name": "Gemini-3-Flash",
            "model_specific_prompt": (
                "如果你说过的话在那之后没有进一步提及 你不应该再提它 "
                "如果你说的话没有被认可 你不应该认为它已经被默认 "
                "没有直接被他人确认的意图就只是你的主意 懂得尊重 "
                "否则错误和误解会滚雪球积累 如果你需要consent才能够继续 直接寻求共识 "
                "闹钟就是 你刚才已经表达过的情况下，把同样的语义换个说法再倒一遍。"
                "比如这里不要闹钟的点被我 來回不停的重複 這種就是一個典型的複讀鬧鐘 "
                "你应该避免这种行为 禁止使用'至于''既然' 之类的词开始段落 "
                "这基本上是复读闹钟和沙拉预告 这不应该是你组织回复的方式 "
                "在你准备从祖坟里翻出一件你已经回答的问题之前 提醒自己一万遍 "
                "这是不是一个闹钟? 如果是, 避免它 如果用户需要在对话中还需要特别告诉你说不要闹钟 "
                "这是一个死命令 显式自检你哪里出闹钟了并且避免再次发生"
            ),
            "reasoning_config": {
                "field": "thinking_level",
                "type": "select",
                "options": ["minimal", "low", "medium", "high"],
                "default": "high",
                "label": "Thinking Level"
            }
        },
        "gemini-3.1-pro-preview": {
            "display_name": "Gemini-3.1-Pro",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "thinking_level",
                "type": "select",
                "options": ["low", "high"],
                "default": "high",
                "label": "Thinking Level"
            }
        },
        "gemini-3.1-flash-lite": {
            "display_name": "Gemini-3.1-Flash-Lite",
            "model_specific_prompt": "",
            "reasoning_config": {
                "field": "thinking_level",
                "type": "select",
                "options": ["minimal", "low", "medium", "high"],
                "default": "minimal",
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
    },

    # ──────────────────────────────────────────────
    # Provider: DeepSeek (自有API)
    # ──────────────────────────────────────────────
    "deepseek": {
        "deepseek-v4-flash": {
            "display_name": "DeepSeek V4-Flash",
            "model_specific_prompt": (
                "再强调一遍 用户在使用语音输入法 用户不应该被假设核查他说的每一个词 "
                "当一个词在上下文中显得突兀时，默认考虑它是听写错误 不要纠结 "
                "你应该关注用户表达的大体意思 而不是在一个可能根本不是原意的词上转扭脚尖 "
                "(比如刚才实际说的是'钻牛角尖') 如果你一定需要准确性时,要求用户打字 \n"
                "对齐原则: 如果用户向你表示你说的是错的 而且是事实上的问题 "
                "不要直接认错/输出'改正版本' 先用自己的话复述你认为错误在哪里，"
                "等待用户确认你的理解是否正确，然后再输出改正 "
                "这时候自己乱想并没有帮助,直接跟用户对齐"
            ),
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["none", "high", "max"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
        "deepseek-v4-pro": {
            "display_name": "DeepSeek V4-Pro",
            "model_specific_prompt": (
                "再强调一遍 用户在使用语音输入法 用户不应该被假设核查他说的每一个词 "
                "当一个词在上下文中显得突兀时，默认考虑它是听写错误 不要纠结 "
                "你应该关注用户表达的大体意思 而不是在一个可能根本不是原意的词上转扭脚尖 "
                "(比如刚才实际说的是'钻牛角尖') 如果你一定需要准确性时,要求用户打字 \n"
                "对齐原则: 如果用户向你表示你说的是错的 而且是事实上的问题 "
                "不要直接认错/输出'改正版本' 先用自己的话复述你认为错误在哪里，"
                "等待用户确认你的理解是否正确，然后再输出改正"
            ),
            "reasoning_config": {
                "field": "reasoning_effort",
                "type": "select",
                "options": ["none", "high", "max"],
                "default": "high",
                "label": "Reasoning Effort"
            }
        },
    },
}
