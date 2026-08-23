---
lod_map:
- description: The full, unabridged technical log and raw notes.
  id: 0
  name: 'LOD0: Detailed Log'
- description: High-level overview suitable for quick context injection.
  id: 1
  name: 'LOD1: Concise Summary'
---

# Summary for: AIHub

## [LOD:1]

### 两个项目

本工作区包含两个独立但集成的项目：

1. **AI Hub**：工作流加速器，位于根目录
2. **Knowledge Graph**：知识图谱系统，位于 `knowledge-graph/` 子目录
欲了解Knowledge Graph的情况 入口等 请第一步去以下地方读文档：
- Knowledge Graph项目：`.ai_hub/v6.3/summary.md`

---

### **项目纲要:V5.1**

#### **1. 核心意图:我们到底在做什么?**

*   **项目名称**: AI Hub
*   **核心目标**: **构建一个工作流加速器**.我们做的所有事最终都服务于在最短的时间内,以最低的认知负荷和运营成本,完成一个复杂的AI协作的任务. 它是一个一站式的平台，通过深度整合语音(STT/TTS)、全局热键和可自定义的工作流，旨在将AI融入用户的各种任务中，无论是工程开发、创意写作还是日常信息处理。在加入Agentic tools和调用链后，Agent 也可以通过工具调用（执行命令、读写文件、检索代码）将自己的认知延伸到环境里，自动化信息检索流程。

#### **2. 它如何实现"加速"?**

1.  **即时响应与多模态交互 (Instant Response & Multimodal Interaction)**:
    *   **语音优先**: 系统以语音输入(STT)和语音输出(TTS)为核心交互方式,消除打字的延迟.
    *   **全局热键**: 通过全局热键 (`Alt+X`, `Alt+S`, `Alt+Q`) 将AI的能力注入到操作系统的任何一个角落,实现"随时调用,随处粘贴".
    *   **阅读器模式**: 提供一个专用的长文本朗读工具,将任何文本块转化为"播客",解放用户的眼睛.

2.  **可组合的认知工作流 (Composable Cognitive Workflows)**:
    *   **积木式搭建**: 我们的分层架构 (`Workspace` -> `Workflow` -> `Agent`) 允许我们像搭积木一样,为不同的任务场景(如"写新功能" vs "日常闲聊")组合出最优的AI行为模式.我们可以快速进行工作流迭代和Prompt优化从而在Agents和Workflow的基础上达成Accountable 并且 Modular 的工作流 
    *   **`Project` vs. `Roleplay`**:
        *   **`Project` 空间**: 核心是**白盒工程**.AI作为助理,其所有思考过程、代码生成、决策依据都必须透明、可追溯、可验证.UI围绕`Project -> Branch -> Session`的树状结构组织,并与`summary.md`文档集成.
        *   **`Roleplay` 空间**: 核心是**可信的角色扮演**.AI作为角色,通过`private_state`(主观记忆)维持其行为和动机的一致性.

3.  **面向工程的上下文管理**:
    *   **`Project`工作区**: UI围绕文件系统树状结构组织，并提供两种核心的上下文注入机制：
        *   **外部项目挂载**: 允许将任何本地代码仓库挂载到工作区中。
        *   **`context.manifest`**: 一个清单文件，让用户可以精确控制哪些代码文件被聚合并注入到AI的上下文中。
        *   **`summary.md` (LOD)**: 提供概念性的、分层级的摘要信息。

4.  **带有记忆的上下文管理 (Context Management with Memory)**:
    *   **对抗遗忘**: 我们设计了**分层记忆系统 (LTM/MTM/STM)**.`summary.md` (MTM) 和未来的图数据库 (LTM) 是我们对抗"上下文冲刷"的武器.
    *   **成本控制**: 我们通过**严格的缓存分层策略**(静态基座 vs 动态增量)和**后台记忆压缩**机制,在保证AI表现力的前提下,将API成本降到最低.

#### **3. 架构的"护栏"与"协议"**

*   **监护人-应用模型**: `run.py`管进程,`main.py`跑业务.这是解决一切并发问题的最终答案,不容置疑.
*   **信封协议 (Envelope Protocol)**: 这是驯化LLM的当前手段。所有LLM的输出都必须被包裹在 `<<<SPEECH>>>` (公开内容), `<<<COGNITION>>>` (思考过程), 和 `<<<METADATA>>>` (系统指令) 等信封中。
*   **失败必须响亮**: 后台任务如果失败，必须在UI上发出明确警报。

## [LOD:0]


### 两个项目

本工作区包含两个独立但集成的项目：

1. **AI Hub**：工作流加速器，位于根目录
2. **Knowledge Graph**：知识图谱系统，位于 `knowledge-graph/` 子目录
欲了解Knowledge Graph的情况 入口等 请第一步去以下地方读文档：
- Knowledge Graph项目：`.ai_hub/v6.3/summary.md`

---

### **项目:AI Hub **

### **第一部分:项目意图与核心哲学 (The "Why")**

#### **1.1. 核心目标:一个极致的工作流加速器**

本项目不是为了构建一个聊天机器人、一个角色扮演应用或一个简单的AI助理.这些都只是其能力的表现形式.

**我们的核心目标是构建一个工作流加速器.**

这意味着"在最短时间内,以最低的认知负荷和运营成本,完成一个需要与AI协作的复杂任务".无论是编写代码、整理思路、进行头脑风暴,还是通过角色扮演探索叙事,系统都应作为用户能力的延伸,无缝地加速整个过程.

**项目scope限制**: 当前项目完成度已过半.这意味着我们专注于完善核心架构和功能,不会再引入颠覆性的新复杂度.稳定性和可靠性优先.目前项目在Windows上开发 

#### **1.2. 指导原则:我们如何达成目标**

1.  **即时响应与多模态交互**:
    *   **语音优先**: 系统的默认交互范式是语音.STT(语音转文本)和TTS(文本转语音)是核心组件,旨在将用户的思考速度直接转化为与AI的交互速度.
    *   **全局热键注入**: AI的能力不应被禁锢在应用窗口内.通过全局热键,用户可以在任何文本编辑器、IDE或浏览器中,随时调用AI,并将结果粘贴到当前光标位置.这使得AI成为操作系统级别的辅助工具.
    *   **被动信息消费**: "阅读器"模式将任何长文本转化为音频流,使用户可以在执行其他任务时"收听"信息,最大化时间利用率.

2.  **可组合的认知工作流与对Prompt Engineering的现实认知**:
    *   我们设计了 **`Workspace` -> `Workflow` -> `Agent`** 的三层概念模型,它允许我们像搭积木一样,为特定场景精确地"配置"出最合适的AI.
        *   **`Workspace` (工作空间)**: 定义宏观场景.这是UI和数据源的根本区别.
            *   `Project`: 用于严肃的、目标驱动的工程任务.拥有层级管理的上下文
            *   `Roleplay`: 用于日常/游戏/开放式的、创造性的对话和叙事.
        *   **`Workflow` (工作流)**: 定义一个`Session`(会话)的context, 即"玩法"或"规则集".例如,"代码审查"工作流会加载一个专注于发现代码缺陷的上下文和导演Prompt.
        *   **`Agent` (执行者)**: 定义一个角色的原子化身份.它关心"我是谁"(性格)"我的role是什么"(特定可优化职责)和"我怎么说"(输出格式).不是现在trend的AI agent.
    *   **对Prompt Engineering的现实认知**: 我们承认Prompt Engineering的价值,但正视其局限性.对于许多根本性的认知问题(例如,让AI理解一个全新的、抽象的游戏规则),Prompt Engineering往往只能改变问题表现的形式,而无法根除问题本身.对于不可预测的创意性任务,依赖精巧的Prompt来覆盖所有边界情况的摩擦成本是巨大的.因此,本项目的架构设计倾向于通过明确的协议和工作流来约束AI的行为,而不是无限度地依赖Prompt来"说服"AI.

3.  **带有记忆的、成本可控的上下文管理**:
    *   **对抗遗忘**: 我们正视LLM的"上下文窗口"限制和"注意力漂移"问题.我们的**分层记忆系统 (LTM/MTM/STM)** 是对抗这种固有缺陷的武器.通过将知识沉淀到不同生命周期的记忆层,让AI具备超越单次对话的"长期思考"能力.
    *   **成本是第一公民**: API调用成本是这个项目的生命线.所有架构决策都必须经过成本评估.**缓存分层策略**(将不变的"静态基座"与易变的"动态增量"分离)和**后台记忆压缩**是我们控制成本、实现可持续运营的核心工程手段.

---

### **第二部分:系统架构与核心协议 (The "How")**

#### **2.1. 宏观架构**

**核心架构原则（AI 必须刻在脑子里）**：
- **裸节点是数据**，它们之间不存在任何 inherent 关系。
- **关系只存在于投影（Projection）中**。每条边都有 `projectionId` 属性，属于某个投影。
- 两个节点只有在**同一个投影的上下文中**才有关系。同一个节点在不同投影里可以有完全不同的关系拓扑。
- 代码体现：`server.js` 中所有边都带 `projectionId`，所有查询都按 `projectionId` 过滤。

这对 session 层级的意义：`BELONGS_TO` 关系只存在于 `Projection {id:'sessions'}` 中。在其他 projection 里看这些节点，它们没有父子关系。坐标从 BELONGS_TO 树 derive。

这是我们用大量时间和失败换来的最终架构.

1.  **监护人-应用模型 (The Guardian-Application Model)**
    *   **原则**: 绝对的进程边界和纯净的运行环境.我们禁止在单一进程内混合使用`gevent`和原生`threading`等不兼容的并发模型.
    *   **`run.py` (监护人)**: 这是一个纯标准Python脚本.它的唯一职责是作为系统所有子服务的进程管理器(启动、监护、重启).所有需要原生阻塞行为的库(如`watchdog`用于热更新)**必须且只能**在此进程中运行.
    *   **`main.py` (核心应用)**: 这是一个纯`gevent`应用,通过`monkey.patch_all()`完全进入`gevent`世界.它承载所有核心业务逻辑(`Conductor`、Web服务器).
    *   **其他服务 (`stt_service.py`, `tts_service.py`等)**: 它们是独立的、通过RPC通信的进程,拥有自己的运行环境.

2.  **防火墙范式 (The Firewall Pattern)**
    *   **问题**: 当一个`gevent`应用(如`main.py`)必须与一个外部的、产生阻塞I/O的进程(如`hotkey_service.py`)通信时,如何避免死锁?
    *   **协议**: 严禁直接调用.必须通过"防火墙"进行隔离.
        *   **信箱 (Mailbox)**: 使用一个与任何并发模型都兼容的、最基础的`queue.Queue`作为两个世界之间唯一的、单向的通信渠道.
        *   **生产者 (Producer)**: 位于一个世界(如原生线程)的逻辑,其唯一职责是向"信箱"中`put`消息.
        *   **消费者 (Consumer)**: 一个位于另一个世界(如`gevent Greenlet`)的专用循环,其唯一职责是从"信箱"中`get`消息,并在自己的世界中安全地执行操作.
    *   **应用**: `main.py`中与`hotkey_service`的交互是此范式的金标准实现.

3.  **互换性 (Interchangeability)**
    *   **原则**: 系统的核心逻辑(`Conductor`)不应与任何特定的API提供商/WorkSpace/Workflow产生强耦合.
    *   **实现**: 通过统一的抽象层和协议,建立通用的基础设施,我们避免使用大量的if-else判断或者 Hardcode 任何特定逻辑 

#### **2.2. 统一认知协议:信封协议 (The Envelope Protocol)**

为了驯化LLM,我们定义了一套严格的、基于文本块的交互协议,取代了原有的不可靠的JSON结构.这套协议被称为"信封协议",因为它将AI响应的不同部分封装在明确的、带标签的"信封"中.

1.  **核心原则**: 系统中所有由LLM执行的、非平凡的任务,其最终输出**必须**是一个包含一个或多个信封块的纯文本.每个信封块由 `<<<标签>>>` 和 `<<</标签>>>` 包裹.

2.  **标准信封定义**:
    *   **`<<<SPEECH>>>` (公开演讲)**: 这是**唯一**会被用户直接看到和听到的内容.它包含了AI角色在该回合中对所有参与者的公开信息.这是模型思考后得出的最终"成品",其内容和风格由Prompt定义.
    *   **`<<<COGNITION>>>` (思考过程)**: 这是模型的"草稿纸"或"CoT"的体现.其内部结构是自由的,可以由Prompt工程师根据任务定义.`Conductor`**不会**去解析或依赖`COGNITION`块的任何内容,但它为调试和可观测性提供了关键线索.
    *   **`<<<METADATA>>>` (元数据)**: 这是一个用于系统交互的特殊信封.它内部通常包含一个JSON对象,用于传递结构化指令,例如更新Agent的私有状态(`next_private_state`)或建议新的会话标题(`suggested_session_title`).`Conductor`会解析此信封中的内容并执行相应操作.

3.  **解析逻辑**: `Conductor`中的解析器会按顺序剥离并处理这些信封.任何信封之外的文本,或在解析失败时,整个原始响应都将被视为`SPEECH`内容.这个协议的设计旨在提高LLM遵循指令的可靠性,并简化调试过程. 因为信封是一个我们发明的格式所以LLM的遵循程度会有所降低但因为它不像Json那么严格所以解析错误的回复仍然可以被发出 目前我们面临的主要问题是不同的AI仍然有各种各样的花样来搞错这个格式 并且 一旦搞错,并且这个错误的回复出现在对话记录当中,那么它绝对会被LLM不停的重复下去 目前没有办法来解决这个问题 我们的建议是live with it 但对于单个模型,你仍然可以不停地尝试,然后把他犯错的pattern给专门处理好 比如在这里我们花了很久专门处理好了Gemini的问题


4.  **白盒工程原则 (针对`Project`工作空间)**:
    *   **原则**: 在`Project`工作空间中,我们追求极致的透明度.AI助理之间不存在对用户不可见的、私有的信息交换.
    *   **例外**: "导演"是一个受控的例外.它是一个外部的、用于控制对话节奏和质量的元控制器,它的"指导笔记"是contextual pacing 或者 mood 相關的 他不应该干涉 具体的实现或者规则.


#### **2.3. Agentic 模式与工具循环 (The Agentic Loop)**

   1. **核心思路**: Agent 通过在 `<<<METADATA>>>` 信封中携带 `tool_calls` 数组来调用工具.
   `Conductor` 检测到后 spawn 独立 greenlet 执行工具,将结果作为 `[Tool Result]` 消息
   写回 `llm_context`(agent 可见)和 `chat_history`(用户可见,渲染为工具卡片),
   然后自动触发该 agent 的下一轮响应(Task Auto-Recall,可由 `tool_auto_recall` 开关关闭).
   循环持续直到响应不再携带 `tool_calls`,或熔断器触发.

   2. **工具执行层**: `src/tool_executor.py` 是纯函数模块(无状态,不依赖 Conductor),
   提供 bash / read_file / grep / glob / webfetch. 每个工具独立容错、输出截断有预算.
   LLM 执行器是骨架路由(`src/executors/llm_executor.py` + `src/providers/` 注册表,
   按 `model_key = provider:model_id` 分发).

   3. **熔断**: 两道.(a) `_tool_loop_depth` 达到 session 设置 `max_tool_rounds` 时,
   强制 agent 先向用户汇报而非继续调用; (b) `apply_diffs` 连续失败 3 次后停止并交给用户.

   4. **apply/diff 引擎(老前辈)**: AI 在消息中以 `:::DIFF` / `:::FILE` 块产出代码变更,
   `apply_diff_block` 执行搜索替换,带多级回退(精确匹配 → indent 对齐 → 在历史消息/
   context manifest 中溯源 old_code). 替换前自动备份原文件,支持按消息粒度回滚.
   在工具循环中 `apply_diffs` 工具由 Conductor 层拦截(不走 tool_executor),
   因为它需要读写 session 状态与备份系统.

   5. **后台路由与并行**: 后台任务(工具循环、记忆压缩、导演)的结果
   按任务携带的 `session_id`/`path` 路由写回目标 session,而非写入"当前 session"——
   用户切走不中断后台循环. 非当前 session 的写入持 per-session 锁串行化;
   UI 事件携带 session_id,前台只渲染当前 session(后台更新以未读徽章反映;
   TTS 与 stop 按钮仅服务当前 session).
---

### **第三部分:核心模型详解 (The "What")**

这部分深入探讨我们为实现"加速"和"记忆"所设计的具体模型和数据结构.

#### **3.1. 分层记忆系统 (LTM/MTM/STM) - 对抗遗忘的蓝图**

我们承认LLM的上下文是有限且昂贵的.分层记忆系统是我们应对这一物理限制的战略.记忆不是一个单一的列表,而是一个三层金字塔结构.

*   **第一层:长期记忆 (LTM - Long-Term Memory)** - **"世界的知识库"**
    *   **描述**: 目前实现和需求未可知 重心已迁移至知识图谱

*   **第二层:中期记忆 (MTM - Mid-Term Memory)** - **"项目的当前状态"**
    *   **描述**: 这是当前任务上下文的"工作台",是AI进行决策和规划的主要依据.
    *   **当前实现**: 在`Project`工作空间中,以`summary.md`文件的形式存在.每个文件夹(代表一个项目或分支)都可以有一个自己的`summary.md`.
    *   **`summary.md` 结构**:
        *   **YAML Front Matter**: 文件头部使用`---`包裹的元数据块.我们在这里定义了**LOD (Level of Detail)**的映射关系.例如,LOD1是"高层摘要",LOD0是"详细日志".
        *   **Markdown 内容**: 文件的正文,用户和AI都可以在此协作编辑.
    *   **访问机制**:
        *   **读取**: `Conductor`在组装上下文时,会根据`Session`的设置,向上递归查找父目录的`summary.md`,并根据LOD设置提取相应部分的内容,注入到Prompt中.
        *   **写入**: 用户通过UI在中间的编辑器视图中直接修改,或通过指令让AI生成修改建议.

*   **第三层:短期记忆 (STM - Short-Term Memory)** - **"当前的对话流"**
    *   **描述**: 这是当前`Session`内的、生命周期最短的流动记录.
    *   **当前实现**:
        *   `llm_context`: **API真理**.一个严格遵循`user`/`assistant`交替格式的消息列表,直接用于API调用和缓存利用.其内容包含格式化的前缀(如`[角色名]:`),以维持对话历史的结构一致性.
        *   `chat_history`: **UI真理**.一个用于前端纯净显示的消息列表,不包含任何格式化前缀.
        *   `summary`: **对话压缩**. 分为Incremental 每隔一段可设置对话/手动触发 根据情况某个/每个agent会在当前对话流之前的一定保留长度被截取和触发增量式schematic总结要求 这样可以蹭到cache 帮助agent记住对话当中的重点. Consolidate则每几次Incremental 后触发一次 把堆积的总结文档重新整理一遍. 它们会形成对话前的信息基座 让LLM可以每隔一段时间清理对话历史并重新focus到更近的内容 问题当然是它仍然依赖不可靠的LLM总结
        *   `private_state`: **角色短期记忆**.这是STM的一个**增强**.private_state是每个Agent在当前`Session`中专属的、高度凝练的私有状态(一个JSON对象).它在每次调用前被注入Prompt,并在AI响应后被更新,形成"感知-思考-行动-记忆更新"的闭环. 他同时表现出最大的unreliability因为让AI来自己 keep track of things和提供全面的总结终归是一个难题 
        *   `note`: **角色的持久化记忆**.来源于导演给角色的纸条 note会自动持续一定的轮数 agent可以删除和创造它 它可以覆盖到private_state覆盖不了的需要长期稳定使用的区间


#### **3.2. 文件系统即真理:蓝图与会话的物理载体**

我们的系统不做任何数据库或内存中的"想当然".所有配置和持久化数据都源于物理文件系统,这保证了系统的透明度、可移植性和易于备份.

*   **`blueprints/`**: 定义了系统中所有"可组合的积木".
    *   `agents/`: 包含所有Agent的定义,下分`project/`和`roleplay/`两个子目录,分别存放工程Agent和角色扮演Agent.每个Agent是一个文件夹,内含一个`agent.json`,定义了其`persona_id`, `role_id`, `schema_id`等.
        *   **跨工作空间混用**: `get_agent_list()` 会搜索 `project/` 和 `roleplay/` 两个目录并合并返回,因此roleplay Agent(如kokoro)可以直接在`default_active_agent_ids`中引用,无需额外配置.Project工作流可以自由混用两类Agent.
    *   `workflows/`: 包含所有Workflow的定义.每个`workflow.json`定义了一种"玩法",包括其默认设置和引用的`context_prompt_id`及`director_prompt_id`.

*   **`prompts/`**: 存储所有Prompt模板,与`blueprints`中的定义相对应.
    *   `agents/personas/`, `agents/roles/`, `agents/schemas/`: 分别存储Agent的性格、职责和输出格式要求.
    *   `workflows/`, `directors/`: 分别存储Workflow的上下文和导演指导.
    *   `memory/`: 存储用于记忆总结(增量和整合)的专用Prompt.

*   **`sessions/`**: 存储所有用户会话数据.
    *   `projects/`: `Project`工作空间的数据根目录.其下的文件夹和`.json`文件结构,直接映射为前端的树状导航.
    *   `roleplay/`: `Roleplay`工作空间的数据根目录,存储扁平化的会话`.json`文件.

#### **3.3. 快捷操作和Hub作为一站式编排器是核心feature**  
除核心对话循环外，session 还支持（机制细节见代码）：
- 自动回复（auto_reply_enabled，按 random_weights/random_decay 加权选下一发言者）
- 交互模式（dictation=转写进输入框 / chat=直接发送）
- Impersonation（用户以 agent 身份发言，记为该 agent 的 assistant 消息）
- AI Advice（为 note 草稿求润色）与 Log Inspiration（想法+上下文打包给后台 LLM）
- 导演（每 invocation_interval 轮后台分析，产出带 duration 的 directorial notes，逐轮消耗）
- 消息操作（pin/delete/edit/revert/branch/fork，均基于永久 index_id）
- per-session 设置集中在 session.settings（memory.* / director.* / user_roles / agent_prompt_position / inject_timestamp / max_tool_rounds / random_*）。

---

### **第四部分:关键工程决策与"伤疤组织" (The "What Not To Do")**

这部分记录了我们用API调用成本、时间和挫败感换来的经验.

1.  **缓存分层:静态基座 vs. 动态增量**
    *   **原则**: 上下文组装**必须**遵循分层思想,以最大化利用LLM API的隐式前缀缓存.
        *   **静态基座 (System Prompt)**: 包含全局指令、`Workflow`上下文、会话级总结 (`session_summary`)、钉住消息(Pinned Messages)等低频变化内容.这些必须放在最前面.
        *   **动态增量 (Final User Message)**: 包含仅对当次回合有效的信息,如`private_state`、`director_notes`和当前时间戳.这些必须放在最后,以避免污染稳定的缓存前缀.
    *   **针对多Agent对话的优化**: 在单Agent对话中,该Agent的角色设定(Persona, Role, Schema)被视为静态基座的一部分.然而,在涉及多个可切换Agent的对话中,为了在切换Agent时不破坏缓存,当前发言Agent的角色设定可能会被移至**动态增量**部分,与`private_state`等信息一同注入. 这取决于API的自动缓存稳定度 对于长期稳定的提供商 置顶仍然更划算. 除了这种可以直接算的数学账 置顶的坏处是那里的指令可能会被冲刷掉 需要听话时也应考虑置底


2.  **模型行为怪癖 (Model Quirks) 的处理**
    *   **教训**: LLM并非可靠的指令执行者,它有自己的"脾气".我们现在的架构已经很大程度上回避了这些问题,但不应该忘记. 
    *   **原则 1 (激励性指令)**: 在某些情况下(如空上下文、AI最后发言),LLM倾向于返回空响应或拒绝响应.此时,必须在`llm_context`的末尾注入一条用后即焚的`user`消息(如"继续"或"根据你的角色设定进行回应"),以"激励"其行动.焚毁这条消息不会影响使用隐式缓存的能力
    *   **原则 2 (强制注入metadata)**: 永远不要相信LLM API的`name`字段或任何声称能控制角色身份的元数据.唯一可靠的方法是在System Prompt中强硬要求AI的回复必须以特定格式(如`[角色名]:`)为前缀,然后在`Conductor`中解析并剥离此前缀,再存入历史记录.任何其他想要AI确保记住的metadata都需要遵循这样的格式比如对话的index/现在的时间
    *   **原则 3 (用户开场)**: 用户必须在对话的开始说第一句话否则AI就有可能不知道对话甚至开始了而在自我循环中浪费时间,我们需要努力的适应用户AI一人一句的训练方式所带来的交互熵,但我们的界面应该展示出最大的灵活性 

3.  **精确的并发控制**
    *   **教训**: 使用一个全局的`llm_task_lock`来控制所有后台任务,是一种懒惰且错误的设计.它会导致用户可感知的核心任务(如对话回复)被不相关的后台任务(如记忆总结)阻塞,造成系统卡顿.
    *   **原则**: 控制必须是精确和最小化的.对于可能被并发触发的、昂贵的后台任务(如记忆总结),**必须**使用专门的、独立的锁(如`memory_compression_lock`)或状态机进行节流.

4.  **防御性编程的"伤疤"**
    *   **教训**: 很多看似无害的标准库函数,在我们的复杂异步环境中,其行为可能变得不可预测.
    *   **教训 1 (版本号解析)**: 当从一个可能由多个片段拼接而成的字符串中解析版本号等状态时,**必须**使用`re.findall`并取最后一个匹配项,而不是依赖`re.search`,后者可能匹配到旧的、已被覆盖的版本号.
    *   **教训 2 (模板格式化)**: 在核心逻辑中使用行为不可预测的黑盒函数(如`str.format_map()`)可能会导致意想不到的问题.这时最好是使用我们自己编写的、行为透明的、带有严格占位符校验的工具函数(如`_robust_format_prompt`).
    *   **教训 3 (状态初始化)**: 所有预期承载结构化数据的字段(如`session_summary`),其初始状态**必须**是能被下游解析器安全处理的值(如空字符串`''`),严禁使用任何描述性的自然语言文本(如"无内容"),这会污染未来的JSON解析.

5.  **Session 层级与 Externally Mounted 项目（AI 记住别再忘了）**
    *   **项目存放**：内部（`sessions/projects/`）和外部（`settings.json→external_project_roots`，有 `.ai_hub/` 才算挂载点）
    *   **树构建**：`_build_project_tree()` 递归。文件夹→folder，`.json`→session
    *   **Branch ≠ branch session**："branch" 指子文件夹（`ChessTest`），不是 `create_branch_session()`
    *   **稳定 ID**：所有文件夹有 UUID，重命名不丢。位置见 `_get_or_create_folder_id()`
    *   **Trash 注意**：这些节点在 Neo4j 里没有 NodeLayout，trash 查询必须排除 `origin:'filesystem'`。见 `server.js` trash 查询。

---
# Context Manifest
# Add relative file paths here, one per line.

# 进程启动器
#run.py

# 转发器
#main.py

# 核心Prompt组装+调度逻辑
src/conductor.py

# 对话数据管理
#src/session_manager.py

# 后台服务 (Services)
#src/services/stt_recorder_service.py
#src/services/stt_whisper_service.py
#src/services/tts_service.py
#src/services/hotkey_service.py

# 执行单元 (Executors)
#src/executors/stt_executor.py
#src/executors/llm_executor.py
#src/executors/tts_executor.py

# LLM 提供商 (Providers) 
#src/providers/__init__.py
#src/providers/base.py
#src/providers/openai_provider.py
#src/providers/gemini_provider.py
#src/providers/deepseek_provider.py


# agentic tool 执行
#src/tool_executor.py
# Context注入器
src\utils\context_manifest_aggregator.py
#缓存排序加载器
#src\utils\context_prefix.py
# 总结者
#src\memory_compressor.py

# 前端文件
# 主要逻辑
#src/web/static/js/app.js
# 一键发送prompt消息(某种Skill变体)
#src\web\static\js\quick-prompt-inject.js
# 特殊需要时读取
#src/web/templates/index.html
#src/web/static/css/style.css
#src/web/static/js/util.js
#src/web/static/js/message-renderer.js