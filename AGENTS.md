# AI Hub 项目指令

## 文档维护说明

本文档是双重维护的。以下 "项目架构与设计哲学" 及 "V6.0 知识图谱系统" 两节的内容来自 `.ai_hub/summary.md` (及 `.ai_hub/v6.3/summary.md`) 的内联——它们的内容和对应的源文件是同一份内容的两个副本。修改本节内容时，**必须同时在 `AGENTS.md` 和对应的 `summary.md` 两处做相同修改**，否则下一次内联更新时会覆盖丢失。在 `AGENTS.md` 里应该仅包含指导性的概览，而不是特定需求实现/项目的过多细节。

**新文件索引原则**：任何非 trivial 的、确认长期保留的新文件（不是工具函数、单引用节点、配置、临时测试等），同时加入以下三处作为索引：
1. `AGENTS.md` 的文件列表
2. 对应项目版本的 `summary.md` 文件列表
3. 对应项目版本的 `context.manifest`

在你想要搜索或explore前请去以下地方读文档：
- AI Hub主项目：`.ai_hub/summary.md`
- Knowledge Graph子项目：`.ai_hub/v6.3/summary.md`
按理来说接到任务后第一件事是读文档/跟着索引去看代码

---

## 两个项目

本工作区包含两个独立但集成的项目：

1. **AI Hub**：工作流加速器，位于根目录
2. **Knowledge Graph**：知识图谱系统，位于 `knowledge-graph/` 子目录

---

### AI Hub 主项目（根目录）

```
# 进程启动器
run.py

# 转发器
main.py

# 核心业务逻辑
src/conductor.py

# 对话数据管理
src/session_manager.py

# 后台服务 (Services)
src/services/stt_recorder_service.py
src/services/stt_whisper_service.py
src/services/tts_service.py
src/services/hotkey_service.py

# 执行单元 (Executors)
src/executors/stt_executor.py
src/executors/llm_executor.py
src/executors/tts_executor.py

# LLM 提供商 (Providers) — Gemini/DeepSeek/OpenAI-compatible 逻辑从 Executors 重构至此
src/providers/__init__.py
src/providers/base.py
src/providers/openai_provider.py
src/providers/gemini_provider.py
src/providers/deepseek_provider.py

# 前端文件
# 主要逻辑
src/web/static/js/app.js
# Quick Prompt Inject（快速注入按钮/抽屉）：输入区的预设 prompt 下拉菜单
src/web/static/js/quick-prompt-inject.js

# 特殊需要时读取
src/web/templates/index.html
src/web/static/css/style.css
src/web/static/js/util.js
src/web/static/js/message-renderer.js

# 文本切块工具
src/utils/text_processing.py
# Context Manifest注入器
src\utils\context_aggregator.py
# 总结者
src\memory_compressor.py
```


#### **1. 核心意图:我们到底在做什么?**

*   **项目名称**: AI Hub
*   **核心目标**: **构建一个工作流加速器**.我们做的所有事最终都服务于在最短的时间内,以最低的认知负荷和运营成本,完成一个复杂的AI协作的任务. 它是一个一站式的平台，通过深度整合语音(STT/TTS)、全局热键和可自定义的工作流，旨在将AI融入用户的各种任务中，无论是工程开发、创意写作还是日常信息处理。
*   **项目scope限制**: 由于时间和LLM能力的限制，项目目前专注于Quality of Life的改进，暂停引入新的颠覆性复杂度。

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
    *   **对抗遗忘**: 我们设计了**分层记忆系统 (LTM/MTM/STM)**.`summary.md` (MTM) 和未来的向量数据库 (LTM) 是我们对抗"上下文冲刷"的武器.
    *   **成本控制**: 我们通过**严格的缓存分层策略**(静态基座 vs 动态增量)和**后台记忆压缩**机制,在保证AI表现力的前提下,将API成本降到最低.

#### **3. 架构的"护栏"与"协议"**

*   **监护人-应用模型**: `run.py`管进程,`main.py`跑业务.这是解决一切并发问题的最终答案,不容置疑.
*   **信封协议 (Envelope Protocol)**: 这是驯化LLM的当前手段。所有LLM的输出都必须被包裹在 `[[[SPEECH]]]` (公开内容), `[[[COGNITION]]]` (思考过程), 和 `[[[METADATA]]]` (系统指令) 等信封中。
*   **失败必须响亮**: 后台任务如果失败，必须在UI上发出明确警报。

#### Session 层级与 Externally Mounted 项目

- **项目存放**：内部（`sessions/projects/`）和外部（`settings.json→external_project_roots`，有 `.ai_hub/` 才算挂载点）
- **树构建**：`_build_project_tree()` 递归。文件夹→folder，`.json`→session
- **Branch ≠ branch session**："branch" 指子文件夹（`ChessTest`），不是 `create_branch_session()`
- **稳定 ID**：所有文件夹有 UUID。位置见 `_get_or_create_folder_id()`

#### 关键工程决策

##### 缓存分层
- **静态基座**：System Prompt，放最前
- **动态增量**：private_state等，放最后

##### 并发控制
- 全局如`llm_task_lock`禁止使用
- 使用独立锁（如`memory_compression_lock`）

---


## Knowledge Graph 子项目（`knowledge-graph/`）

```
# 常用
knowledge-graph/src/App.jsx
knowledge-graph/server.js
knowledge-graph/src/store.js
# 原子连接 Action（连接创建、撤销、重做的前端入口）
knowledge-graph/src/connectionAction.js
# 唯一的数据库初始化脚本（开发阶段数据政策的执行点）
knowledge-graph/seed.js
# 可重复生成 1k 节点 / 5k 边性能测试 Projection，一般不需要修改
knowledge-graph/performance-seed.js
knowledge-graph/src/config.js
knowledge-graph\src\persistence.js
# 常驻性能分析与右上角 HUD
knowledge-graph/src/performanceProfiler.js
knowledge-graph/src/PerformanceHUD.jsx

# 节点/卡片渲染
knowledge-graph\src\renderer\lodRenderer.js

#菜单
knowledge-graph\src\FloatingToolbar.jsx
# 右键菜单
knowledge-graph\src\ContextMenu.jsx
# 类型菜单
knowledge-graph\src\TypeEditor.jsx
# 节点快速创建卡
#knowledge-graph\src\QuickCreate.jsx
# 新建 Projection 弹窗
knowledge-graph/src/CreateProjectionModal.jsx
# 编辑模式
knowledge-graph\src\EditModal.jsx
# 输入选择器
knowledge-graph\src\AutocompleteInput.jsx

# 渲染编辑相关
knowledge-graph/src/Sidebar.jsx
knowledge-graph/src/refEditLayer.js

#力学Worker
knowledge-graph/src/workers/force.worker.js
knowledge-graph/src/useForceWorker.js

# 布局引擎
knowledge-graph\src\layout\schematic.js

# Markdown 渲染
knowledge-graph/src/lib/markdownRenderer.js
knowledge-graph/src/lib/markdown-content.css

# Infrastructure
knowledge-graph/db.js
knowledge-graph/.env
knowledge-graph/vite.config.js
knowledge-graph/src/main.jsx
knowledge-graph/index.html
knowledge-graph/src/index.css
```

### 核心定位
图形思维导图和信息整合工具，帮助用户和AI共同构建、探索和维护动态知识图谱。

### 开发阶段数据政策（禁止 migration / 向后兼容）

- 项目处于开发/测试阶段。知识图谱 Neo4j 里没有任何数据是需要被持久保留的。
- `seed.js` 是唯一的初始化脚本。数据形态有任何变更、或需要任何形式的向后兼容时，唯一要做的事是改 `seed.js` 并重新初始化。绝对不要在代码里写任何 migration、向后兼容、保护已有数据的逻辑。
- `performance-seed.js` 是性能测试专用 seed（1k 节点 / 5k 边），一般不需要修改。
- 判断标准：代码里只要出现 migration、向后兼容、保护已有数据这类东西，它就是错的。

### 用户术语对齐
- **Global settings / 全局设置**：Sidebar 中的应用级全局设置；不属于任何 Projection，也不参与 per-projection inheritance。
- **Projection settings / per-projection settings**：每个 Projection 可单独设置、且拥有 inheritance chain 的设置。
- **Config**：硬编码参数。
- **“写进设置里”**：可能是写进 Config 根据情况和上下文判断；若上下文不能判断，询问用户
- **“拖动”**：默认指鼠标按下后移动；它不自动等同于代码中的 Alt drag 或任何特定 modifier 分支。必须结合最近讨论的、需要按住鼠标移动的操作来确定具体交互路径；无法确定时先询问。

### 它是什么
一个更standalone的工具，用于可视化和管理知识节点之间的关系。用户可以创建节点、连接、容器，形成语义网络。支持多视图（Projection）、力学布局、LOD渲染。后端用Neo4j存储，前端用React+D3渲染SVG。

### 数据模型
- **Neo4j**：单一事实来源，存储所有节点、边、容器
- **节点字段**：name, summary, concept, details, tags
- **边字段**：关系类型, source_text, comment
- **容器**：特殊节点，表示语义分组

### 前端技术栈
- **React**：管理节点数据和同步
- **D3**：负责DOM属性和动画
- **Zustand**：全局状态管理
- **SVG**：渲染引擎，矢量缩放不失真

欲知更多详情或不确定工程需求*请读文档*

---

## 禁止事项

**禁止使用 `task` 工具委托任何子 agent。** 尤其禁止委托 Explore 子 agent 去搜索、列举或阅读代码库。收到任务后，必须先读取对应的 `.ai_hub/summary.md` 文档，并沿文档中的索引直接读取已知相关文件；不要无目的地全仓探索、列出文件清单后再重复读取。用户没有义务每次对话开始提醒你读文档，你应该当做用户已经这样说了并自觉做。

**不要自己重启后端服务器。** 后端进程由用户管理，AI 无权重启。如果后端代码有变更，提醒用户手动重启即可。

**修改文件绝对不可用 Shell/Bash/PowerShell。** "修改文件"指任何写入、改动文件内容、打补丁的操作——这个范围里终端命令、脚本、重定向**纯不行，没有例外**。修改文件只能用提供给你的 Edit/Write/补丁工具。如果修改失败，先回头检查自己写的内容有没有问题，绝不许改用 shell 去绕。背景：弱智模型会在 edit 失败后不反思自己的代码，反而用 shell 把东西搞坏、再用 git revert 彻底搞砸——所以这条路被完全堵死。卡住了只能问用户。

**不要在网页前端使用任何表情符号（emoji）。** 所有需要图标或符号的地方，一律使用 SVG 矢量绘图。emoji 在不同平台渲染不一致，且与项目的视觉风格不协调。

**跑终端命令不是绝对禁止，但必须先经过用户同意。** 包括 git commit / revert / push、运行脚本、build 等。正确的心态不是"我不能跑"，而是"我想跑 X，我应该先问用户"——用户同意就可以跑。仍不要以终端作为工具、环境或操作错误的替代方案；遇到阻塞向用户清楚汇报实际错误和阻塞点，由用户协助解决根因，绝不进入反复尝试终端命令的循环。

常见的修改format坑：1. 不要试图修改中文引号，看到它直接喊用户来，也不要写入中文引号；2. 不要使用单行修改来修正缩进，空格会先被清洗掉，instead，包括更多一行的代码上下文来修复缩进；

**修改前端后的 build：** 小型、局部、高把握的修改不必每次 build；但当改动大于 100 行、跨多个文件时，应主动跑一次 build 验证，这没有副作用因而不必询问用户。knowledge-graph 用 `npx vite build --logLevel error`——加 `--logLevel error` 避免冗长的 asset 列表污染上下文。不要陷入分析 build 大量输出或修复与本次改动无关的报错。

**禁止把验证当作例行收尾。** 不要在每次小型、局部且高把握的修改后自行运行 `git diff --check`、build、lint 或其他验证命令。只有修改复杂、存在明确问题线索、或用户明确要求验证时，才可以选择与问题相关的验证方式；否则不要浪费时间。

**用户口头提供的测试结果，是已经确认的事实。** 不要通过probe重新证明用户已经观察到的现象。应从该观察出发，先确认其中的原子事实与问题边界（向用户询问如果表述不清），再试图解释问题来源；若根因未知，可以编写 probe 收集定位根因所需的原子事实，但加入probe的目的当是解释此一原子事实观察*为什么*发生。写无副作用的Probe无须用户许可。

**使用用户使用的语言回复用户，不要因为思考链是英文而使用英文回复** 
