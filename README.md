## This Workspace: Two Projects

This workspace contains two independent but integrated projects:

1. **AI Hub** — the workflow accelerator, at the repository root.
   - File entry point: `.ai_hub/context.manifest`
   - Full project document: `.ai_hub/sessions/v6.3 Side B/summary.md`
2. **Knowledge Graph** — the knowledge-graph system, under `knowledge-graph/`.
   - Entry document: `.ai_hub/sessions/v6.3/summary.md`

Unless specified otherwise, user requests here default to AI Hub.


> This is a personal project aimed at building a **customizable workflow accelerator**. Its purpose is to complete complex, AI-collaborative tasks in the shortest time, with the lowest cognitive load and operational cost.

## How It Accelerates

### **I. Instant & Multimodal Interaction**
The system uses **Voice-First** interaction (STT/TTS) as its core method to reduce the delay associated with typing. It also supports multimodal interaction, such as sending images by pasting.

**Global Hotkeys**
| Key | Action |
| :--- | :--- |
| `Alt + X` | Copies text from the input box to the clipboard and clears the box. |
| `Alt + S` | Sends the text from the input box as a user message. |
| `Alt + Q` | Globally interrupts or pauses/resumes the current TTS playback. |

**Reader Mode**
A dedicated tool to convert any long text block into an audio stream, freeing up the user's eyes.

### **II. Composable Cognitive Workflows**
The layered architecture (`Workspace` -> `Workflow` -> `Agent`) allows for the assembly of effective AI behaviors for different scenarios. This enables rapid iteration and prompt optimization to achieve accountable and modular workflows.

*   **Project Space**: The core is **white-box engineering**. The AI acts as an assistant whose thought processes and decision-making must be transparent and traceable. The UI is organized around a `Project -> Branch -> Session` tree structure and integrated with `summary.md` documents and `context.manifest`.
*   **Roleplay Space**: The core is **believable role-playing**. The AI acts as a character, maintaining behavioral consistency through its `private_state` (subjective STM).

### **III. Agentic Tool Loop**
Project agents can take real actions through a supervised tool loop. Tools (`bash`, `read_file`, `grep`, `glob`, `webfetch`) are requested via `<<<METADATA>>> tool_calls`; a diff-based `apply_diffs` engine handles code edits with backup and rollback. The loop runs until the agent stops requesting tools or a circuit breaker trips (`max_tool_rounds`, repeated diff failures, or oversized retrieved context).

### **IV. Frontend orchestration**
Useful shortcuts like message edit / delete / pin / fork / branch, plus Note-based instruction memory for remind, memory and quick prototype and quick prompt injection as skills. Tune LLM behaviour and fix workflow breakdown on-spot. 

## Engineering-Centric Context Management

*   **External Project Mounting**: Allows any local code repository to be mounted into the workspace.
*   **The `context.manifest`**: A manifest file that gives the user precise control over which code files are aggregated and injected into the AI's context.
*   **Layered Summaries (`summary.md`)**: Provides conceptual, hierarchical overviews using a Level of Detail (LOD) system.


## Intelligent Memory & Architecture

### **Combating Amnesia**
A **Layered Memory System (LTM/MTM/STM)** is designed to fight against the context window limitations of LLMs. The `summary.md` (MTM) and knowledge graph (LTM) are the primary tools for this. The later two are expected to be maintained by human, with good practice and factural checking.

### **Cost Control**
API costs are minimized through a strict **cache-layering strategy** and a **background memory compression** mechanism.

### **Envelope Protocol**
An optional, per-agent output structure. When enabled (`agent.envelope`), responses are organized into tagged blocks delimited by triple angle brackets: `<<<COGNITION>>>`, `<<<SPEECH>>>`, `<<<METADATA>>>`.

The trade-off: envelopes give weaker models a stable output boundary, but on strong models with native thinking and tools they can constrain reasoning depth. Set `envelope` per agent to pick the right mode.

***

## **Setup Guide**

### **Foreword**

Before you get your shoes wet: This is a personal purposed project and there will be language and potentially dependency issues. This project has only been tested in a Windows and Anaconda/Miniconda environment; it has not been tested on any other environment. Although AI may help with that, be prepared, this will take time and space. The entire setup will occupy over 10GB of disk space.

This project currently has support for Chat Completion API providers (`openAI Compatible`, `gemini`, `deepseek`) with models selected by `provider:model_id` keys, limited language support (Chinese, English, and Japanese only), and a specific set of local STT (Whisper) and TTS (Kokoro) models which requires a good graphic card. Integrating any other services/models will require you to write your own code.

### **1. Prerequisites & External Dependencies**

You may need to install the following optional external tools and add their `bin` directories to your system's `PATH` environment variable, you can do this now or later.

*   **FFmpeg**: `pydub` uses this for audio processing.
*   **Rubber Band**: Required if you intend to adjust the playback speed of TTS to a value other than `1.0`.

If you do not have Conda , install it first.

### **2. Environment & Core Installation**

1.  Clone this repository to your local machine.

2.  Create the Conda environment. The name can be anything you want, we used TS as an example.
    ```bash
    conda create -n TS python=3.11
    ```

3.  Activate the environment and **install the PyTorch CUDA suite first.**. Do not use `pip` for this, or CUDA support will be overwritten.
    ```bash
    conda install pytorch torchvision torchaudio pytorch-cuda=12.4 -c pytorch -c nvidia
    ```

### **3. Install Requirements**

The final installation steps differs depending on whether you need TTS Japanese language support.

*   **If you DO NOT need Japanese TTS support:**
    Simply install the project dependencies:
    ```bash
    pip install -r requirements.txt
    ```

*   **If you DO need Japanese TTS support:**
    You must complete the following steps in order **before** installing the main requirements:
    1.  Ensure your PC has a C++ compilation environment (e.g., Visual Studio Build Tools).
    2.  Open `requirements.txt` and uncomment the 3 lines in the middle for the Japanese-specific packages.
    3. Now install all project dependencies.
        ```bash
        pip install -r requirements.txt
        ```
    4.  Install `fugashi` with its dictionary.
        ```bash
        pip install fugashi[unidic]
        ```
    5.  Download the dictionary data.
        ```bash
        python -m unidic download
        ```

### **4. Configuration**

1.  **Modify the Startup Script**

    Before running, you must go to and edit the `start_ai_hub.bat` file. Update the paths to match your system's configuration.

2.  **Set API Keys**

    API keys are stored in `config/providers.py`. Set the `*_API_KEY` values for the services you intend to use (OpenAI compatible, Google Gemini, or DeepSeek). Which model an agent actually calls is resolved through **LLM profiles** in `settings.json`; agents reference a named profile rather than a raw model string. There is no one-click api integration yet.

### **5. First-Time Usage**

1.  Run `start_ai_hub.bat`. You can check the console window to ensure all services have started without critical errors.
2.  Open your browser and navigate to the webUI, the default address is `http://127.0.0.1:5000/`.
3.  You should see the website and you are currently in chat mode. Click the `+` icon on the top left to create a new session. You will be prompted to select a "Workflow"; for a first test, choose "日常闲聊" (the `simple_chat` workflow).
4.  After the new session is created, select it from the list.
5.  To verify your LLM setup, trigger a reply from the default agent, Kokoro. You can do this by typing a message  (or just let them start the conversation in Chinese) and clicking the "Reply" button next to her name under "Active Agents" on the right bar. If she responds, your LLM connection is working.
6.  To have agents reply automatically after you send a message, you can enable the "Auto-Reply" toggle above the chat input box.

### **6. Project Workspace & Context Injection**

1.  **Mounting an External Project**:
Now you are ready to mount your first project
    *   Navigate to the "Project" workspace using the top bar. Currently there should be nothing.
    *   Click the "Global Settings" icon (⚙️) in the top right, then select "Manage External Projects".
    *   You will probably see pre-existing example paths, these are not on your machine, delete it.
    *   Click "Add New Folder" and provide the **absolute path to this project's root directory**. This will usually create a .ai_hub folder in your path, but here it's already present so it will just be linked to that.
    *   Refresh the page. The `KokoroAIHub` project should now appear in the project navigator on the left.

2.  **Context Injection (`CTX`)**:
You just mounted your local project, but what can you do with it?
    *   You can expand the heirarchy and create folders/sessions just like in other editors.
    *   Create a new session inside `KokoroAIHub` and navigate to it, now click the **CTX** button above the chat input. This bundles the source code defined in `context.manifest` and pins it to the conversation.
    *   To control which files are injected, navigate to the project's root or branches in the file tree (e.g., `KokoroAIHub` here), open the `context.manifest` tab on the top of the editor, and you can comment or uncomment file paths. Changes are saved automatically. Now if you go back to your session and click CTX again, a different context will be injected.
    *   **Note**: Clicking `CTX` multiple times will inject the context to LLMs repeatedly. To clear duplicates, right-click the injected message block and select "Delete".
    *   If you want to include other files, simply add its relative path to context.manifest.

3.  **Internal Projects**: You can also create new projects directly from the navigator's `+` button. These projects exist only within this application's data folder and are not linked to any external version-controlled repository or code.

### **7. STT & TTS Guide**

**VRAM Usage Warning**: The STT (Whisper) and TTS (Kokoro) services are GPU-accelerated and consume significant VRAM (averaging 2-3GB each). If you are running games or other models, you may want to disable them or use smaller models. You can manage this under **Global Settings > Service Control**.

*   **STT (Whisper)**: When you speak, the indicator light in the top-left of the input area should change from gray (IDLE) to green (LISTENING). If this fails, check your microphone permissions and review the `stt` service logs in the console for errors. If you're not sure, ask AI for help, provide it with the context, readme, console log and your situation, it will probably come up with something.

*   **TTS (Kokoro)**:
    *   By default, replies from role-playing agents (like Kokoro) are automatically converted to speech. Replies from project-mode agents are not, due to their potential length and inclusion of code.
    *   To have any message read aloud, right-click it and select "Read aloud".
    *   If you hear no audio, check the `tts` service logs in the console. You can also configure volume, playback rate, and language-specific synthesis speeds in **Global Settings > Audio**.
    *   You can configure each character's voice in `blueprints\agents\(mode)\(agent name)\agent.json` under `tts_config.voices` (separate `zh` / `en` / `ja` entries). Use one of the voices from https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md or linear combinations of them. For example, the default voice for English is `0.4*af_heart + 0.6*zf_xiaoyi`.

### **8. Conversation & Features**

*   **Memory & Summarization**: To manage context length and cost, conversations are periodically summarized. To ensure critical information is never forgotten by the AI, right-click a message and **Pin** it. You can manually trigger a full summary by clicking the **PRN** (Prune) button, or wipe the AI's memory entirely with the **CLR** (Clear) button.

*   **Memory Modes**: In Session Settings, you can choose between "Private" (each agent has its own subjective memory) and "Public" (all agents share a single memory pool, reducing cost). For example, Agents won't remember something you just said and deleted, but you can call one roleplay characters and ask them to save this in their own private state before deleting, now you share a secret, this is not guranteed though, they can forget about it, engineering agents don't have private state.

*   **The Director**: This is an external AI that observes the conversation and provides private instructions to agents to guide the narrative. You can configure its model and invocation frequency (`interval`) in Session Settings. Setting the interval to `0` disables it.

*   **Random Speaker**: In the "RND Settings" (accessible from the Session Settings panel), you can configure the `Decay Factor`, which reduces the probability of a recently-spoken agent being chosen again. You can trigger a random agent to speak by enabling "Auto-Reply" and send a message or by clicking the "Random" button.


### **9. Technical Overview & Customization**

#### **9.1 The Core Philosophy: "File System as Truth"**

This project is built on a simple principle: the file system is the single source of truth. There are no databases or complex in-memory states to manage. All configurations—for Agents, Workflows, and Prompts—are derived from physical files in the project directory.

This design choice provides two key advantages:
1.  **Total Transparency**: You can see and modify every aspect of the system's behavior by editing plain text files.
2.  **Rapid Iteration**: All changes made to the `blueprints/` and `prompts/` directories are **loaded in real-time**. You do not need to restart the application to see your new creations come to life.

#### **9.2 Directory Structure**

The project's logic is organized into three key directories:

*   `blueprints/`: Defines **what** exists. This is where you configure the structure and properties of Agents and Workflows.
*   `prompts/`: Defines **how** they behave. This contains the actual instructional text that shapes the AI's personality, role, and output format.
*   `sessions/`: Stores **what happened**. This is where all user conversation data is saved.

#### **9.3 Customizing Agents**

An "Agent" is a configurable AI character. Its definition lives in `blueprints/agents/{workspace}/{agent_id}/`. Agents from `project/` and `roleplay/` share the same format and can be mixed in any workflow.

The core of an Agent is its `agent.json` file, which links its identity to prompts and an LLM profile. Key fields include:
*   `persona_id`: Links to a file in `prompts/agents/personas/`, defining the Agent's personality ("who I am").
*   `role_id`: Links to a file in `prompts/agents/roles/`, defining the Agent's current task ("what I do").
*   `schema_id`: Links to a file in `prompts/agents/schemas/`, defining the required output format.
*   `llm_profile`: The name of a profile in `settings.json`'s `llm_profiles` registry (e.g. `flash`, `coding`). This — not a raw model string — decides which model the agent calls.
*   `tools`: Tool names available to this agent (e.g. `["read_file", "grep", "glob", "bash", "webfetch"]`), consumed by the agentic loop.
*   `envelope`: Whether this agent's responses use the envelope protocol (`true` by default).
*   `model_specific_prompt`: Optional per-`provider:model_id` prompt overrides.
*   `tts_config`: Voice selections (`voices.zh` / `voices.en` / `voices.ja`) when TTS is enabled.
*   `avatar_filename`: The name of the image file (e.g., `avatar.png`) placed in the Agent's directory.
*   `accent_color`: A hex color code for UI theming.

#### **9.4 Customizing Workflows**

A "Workflow" is a ruleset for a conversation, defined in a file at `blueprints/workflows/{workflow_id}.json`.

Key fields include:
*   `workflow_id`: A unique identifier for the workflow.
*   `display_name` & `description`: Text that appears in the UI when creating a new session.
*   `default_active_agent_ids`: A list of Agent IDs that will be active by default in this workflow.
*   `context_prompt_id`: Links to a file in `prompts/workflows/`, providing overarching context for the entire session.
*   `director_prompt_id`: Links to a file in `prompts/directors/`, defining the instructions for the Director AI. You can ignore this if you're not planning on using an external validator.
*   `settings_template`: Session defaults applied when the workflow is selected, including:
    *   `max_tool_rounds`: Tool-loop budget per turn (`0` disables tool use).
    *   `show_native_reasoning`: Whether native model reasoning is surfaced.
    *   `inject_timestamp`: Whether the current time is injected into context.
    *   `memory`: `max_context`, `keep_context`, `consolidation_threshold`, and `mode` (`private_per_agent` or `public_shared`).
    *   `director`: `invocation_interval` (0 disables) and `model`.

You can play with it and prompt engineer any workflow/interactions that you want. The process is iterative and the potential for customization is huge.

You can always ask the AI for help during this process, as it has full context of the project's structure through code and can probably guide you if you get stuck.
