// src/web/static/js/app.js

function debounce(func, delay) {
    let timeout;
    return function (...args) {
        const context = this;
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(context, args), delay);
    };
}

const normalizePath = (p) => p ? p.replace(/\\/g, '/').toLowerCase() : null;

document.addEventListener('DOMContentLoaded', () => {
    const socket = io();

    // --- 编辑模式状态机 ---
    let editState = {
        isEditing: false,
        targetIndex: null,
        originalInputContent: ""
    };

    const getInitialEditorState = () => ({
        path: null,
        activeTab: 'summary',
        files: {
            summary: { content: '', isDirty: false },
            manifest: { content: '', isDirty: false }
        }
    });

    let activeEditorState = getInitialEditorState();

    let activeNodePath = null;

    let audioUnlocked = false;
    function unlockAudio() {
        if (audioUnlocked) return;
        const context = new (window.AudioContext || window.webkitAudioContext)();
        if (context.state === 'suspended') {
            context.resume();
        }
        const buffer = context.createBuffer(1, 1, 22050);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.start(0);
        audioUnlocked = true;
        console.log("Audio context unlocked.");
    }

    // --- 全局状态与缓存 ---
    let activeSessionId = null;
    let availableAgents = [];
    let availableWorkflows = [];
    let agentLookupMap = {};
    let workflowLookupMap = {};
    let cachedSessions = [];
    let cachedCurrentSession = null;
    let cachedGlobalSettings = null;
    let cachedInitialStates = null;
    let activeWorkspace = 'roleplay';
    let debouncedSave = null;

    // --- 控制标志 ---
    let isDOMLoaded = false;
    let isInitialStateReceived = false;

    // 存放 File 对象
    let pendingAttachments = [];

    // --- 朗读器相关元素 ---
    const readerInputBox = document.getElementById('reader-input-box');
    const readerDisplayArea = document.getElementById('reader-display-area');
    const readerControlButton = document.getElementById('reader-control-button');
    const readerStopButton = document.getElementById('reader-stop-button');

    // --- 工作流选择模态框元素 ---
    const workflowModal = document.getElementById('workflow-modal-overlay');
    const workflowListContainer = document.getElementById('workflow-selection-list');
    const confirmWorkflowBtn = document.getElementById('confirm-workflow-selection-btn');
    const closeWorkflowModalBtn = document.getElementById('close-workflow-modal-btn');

    // --- 工程导航器相关元素 ---
    const projectNavigatorComponent = document.getElementById('ProjectNavigatorComponent');
    const sessionListComponent = document.getElementById('SessionListComponent');
    const projectNavigatorTree = document.getElementById('project-navigator-tree');
    const projectContextMenu = document.getElementById('project-navigator-context-menu');

    const attachmentRail = document.getElementById('attachment-rail');
    const inputBox = document.getElementById('input-box');

    const uiState = {
        getExpandedFolders: function (workspace) {
            try {
                const stored = sessionStorage.getItem(`uiState_expanded_${workspace}`);
                return stored ? new Set(JSON.parse(stored)) : new Set();
            } catch (e) {
                return new Set();
            }
        },
        setExpandedFolders: function (workspace, expandedSet) {
            try {
                sessionStorage.setItem(`uiState_expanded_${workspace}`, JSON.stringify(Array.from(expandedSet)));
            } catch (e) {
                console.error("Failed to save UI state:", e);
            }
        },
        toggleFolder: function (workspace, path) {
            const expanded = this.getExpandedFolders(workspace);
            if (expanded.has(path)) {
                expanded.delete(path);
            } else {
                expanded.add(path);
            }
            this.setExpandedFolders(workspace, expanded);
        }
    };

    // =================================================================
    //                         核心UI渲染/更新函数
    // =================================================================

    function showToast(message, isError = false) {
        const container = document.getElementById('toast-container');
        if (!container) return;
        const toast = document.createElement('div');
        toast.className = `toast ${isError ? 'error' : ''}`;
        toast.textContent = message;
        container.appendChild(toast);
        setTimeout(() => toast.classList.add('show'), 10);
        setTimeout(() => {
            toast.classList.remove('show');
            toast.addEventListener('transitionend', () => toast.remove());
        }, 5000);
    }

    function switchWorkspace(targetWorkspace) {
        if (activeWorkspace === targetWorkspace) return;

        // 只做一件事：告诉后端我们要切换了。
        // 后端会返回一个 force_sync_state 事件，由那个事件的处理器来完成所有UI更新。
        console.log(`Requesting to switch workspace to: ${targetWorkspace}`);
        socket.emit('switch_workspace', { workspace_id: targetWorkspace });
    }

    function renderNavigatorAndApplyHighlight() {
        if (activeWorkspace === 'project') {
            // 核心：调用 renderProjectTree 并传入当前激活的会话，以便它能正确处理子节点的渲染
            renderProjectTree(cachedSessions || [], projectNavigatorTree, activeWorkspace, cachedCurrentSession);
        } else {
            // 对于 roleplay，也需要更新高亮
            updateSessionList(cachedSessions || [], activeSessionId);
        }
    }

    function renderProjectTree(nodes, container, workspace, currentSession) {
        container.innerHTML = '';
        const expandedFolders = uiState.getExpandedFolders(workspace);

        nodes.forEach(node => {
            const nodeEl = document.createElement('div');
            nodeEl.classList.add('tree-node', node.type);
            nodeEl.dataset.path = node.path;
            nodeEl.dataset.type = node.type;

            if (node.type === 'session' && node.workflow_id) {
                const workflow = workflowLookupMap[node.workflow_id];
                const color = workflow ? workflow.color : '#8e8e93';
                nodeEl.style.setProperty('--workflow-color', color);
            }


            if (activeNodePath && normalizePath(node.path) === normalizePath(activeNodePath)) {
                nodeEl.classList.add('selected');
            }

            if (node.type === 'folder') {
                nodeEl.classList.toggle('collapsed', !expandedFolders.has(node.path));
                const arrowEl = document.createElement('div');
                arrowEl.classList.add('tree-node-arrow');
                nodeEl.appendChild(arrowEl);
                const nameEl = document.createElement('span');
                nameEl.classList.add('tree-node-label');
                nameEl.textContent = node.name;
                nodeEl.appendChild(nameEl);
            } else if (node.type === 'session') {

                // ======================= DIAGNOSTIC PROBE v2 =======================
                console.log(`[PROBE] Rendering session node: "${node.name}", Workflow ID:`, node.workflow_id);
                // ====
                // 让 session 节点可拖拽, 以便更改目录
                nodeEl.draggable = true;
                const nameEl = document.createElement('span');
                nameEl.classList.add('tree-node-label', 'session-label');
                nameEl.textContent = node.name;
                nodeEl.appendChild(nameEl);
            }

            container.appendChild(nodeEl);

            if (node.type === 'folder' && node.children && node.children.length > 0) {
                const childrenContainer = document.createElement('div');
                childrenContainer.classList.add('tree-children');
                childrenContainer.classList.toggle('collapsed', !expandedFolders.has(node.path));
                container.appendChild(childrenContainer);
                renderProjectTree(node.children, childrenContainer, workspace, currentSession);
            }
        });
    }

    function updateSessionList(sessions, currentSessionId) {
        const list = document.getElementById('session-list');
        if (!list) return;
        list.innerHTML = '';
        sessions.forEach(session => {
            const li = document.createElement('li');
            li.textContent = session.title;
            li.dataset.sessionId = session.session_id;
            li.classList.toggle('active', session.session_id === currentSessionId);
            list.appendChild(li);
        });
    }

    function updateChatHistory(history, pinnedMessages = []) {
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;

        const pinnedIndexIds = new Set(pinnedMessages.map(msg => msg.index_id));
        chatHistory.innerHTML = '';
        history.forEach(msg => {
            if (!msg) return;
            addMessageToChat(msg);
            if (pinnedIndexIds.has(msg.index_id)) {
                const messageEl = chatHistory.querySelector(`.message[data-index="${msg.index_id}"]`);
                if (messageEl) messageEl.classList.add('pinned');
            }
        });
        // 初始化渲染时也安置一次分割线
        if (cachedCurrentSession?.metadata?.last_summarized_index !== undefined) {
            updateSummaryDivider(cachedCurrentSession.metadata.last_summarized_index);
        }
    }

    // 链路监控点 C：负责在 DOM 树里物理移动分割线
    function updateSummaryDivider(lastIndex) {
        console.log(`[DEBUG-LINK] 进入 updateSummaryDivider, 目标 index: ${lastIndex}`);

        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) {
            console.error("[DEBUG-LINK] 找不到 chat-history 容器");
            return;
        }

        if (lastIndex === undefined || lastIndex === null) {
            console.log("[DEBUG-LINK] lastIndex 为空，取消操作");
            return;
        }

        // 1. 寻找那个作为水位线的消息块
        const targetMsg = chatHistory.querySelector(`.message[data-index="${lastIndex}"]`);

        if (!targetMsg) {
            console.warn(`%c[DEBUG-LINK] DOM 查找失败: 没找到 data-index="${lastIndex}" 的消息节点`, "color: #ff0000;");
            return;
        }

        console.log(`[DEBUG-LINK] 成功找到锚点节点:`, targetMsg);

        // 2. 寻找或创建分割线挂件
        let divider = chatHistory.querySelector('.summary-divider');
        if (!divider) {
            console.log("[DEBUG-LINK] 创建新的分割线 DOM 元素");
            divider = document.createElement('div');
            divider.className = 'summary-divider';
            divider.innerHTML = '<span class="line"></span><span class="text">Memory Boundary</span><span class="line"></span>';
        }

        // 3. 物理位移：把线插到目标消息的后面
        targetMsg.after(divider);
        console.log(`[DEBUG-LINK] 分割线已成功挂载到消息 ${lastIndex} 之后。`);
    }


    function renderMessageInner(messageDiv, message) {
        messageDiv.innerHTML = ''; // 清空旧内容

        const pinIndicator = document.createElement('img');
        pinIndicator.src = '/static/icons/pin.png';
        pinIndicator.classList.add('pin-indicator');
        messageDiv.appendChild(pinIndicator);

        const contentWrapper = document.createElement('div');
        contentWrapper.classList.add('message-content-wrapper');

        if (message.role === 'assistant') {
            const agent = agentLookupMap[message.agent_id];
            const speakerName = agent ? agent.name : "AI";
            const avatarUrl = agent ? agent.avatar_url : null;

            const speakerInfoDiv = document.createElement('div');
            speakerInfoDiv.classList.add('speaker-info');
            if (avatarUrl) {
                const avatarImg = document.createElement('img');
                avatarImg.classList.add('speaker-avatar');
                avatarImg.src = avatarUrl;
                avatarImg.alt = speakerName;
                speakerInfoDiv.appendChild(avatarImg);
            }
            const speakerNameDiv = document.createElement('div');
            speakerNameDiv.classList.add('speaker-name');
            speakerNameDiv.textContent = speakerName;
            speakerNameDiv.style.color = agent && agent.accent_color ? agent.accent_color : 'inherit';
            speakerInfoDiv.appendChild(speakerNameDiv);
            contentWrapper.appendChild(speakerInfoDiv);
        }

        const contentDiv = document.createElement('div');
        contentDiv.classList.add('message-content');

        let rawContent = message.content || "";
        const placeholders = [];

        // 辅助函数：检查字符串是否包含 LaTeX 特征指纹
        const hasMathFingerprint = (str) => {
            return /[\\_^\{]/.test(str) || /\\(?:begin|end|sum|frac|sqrt|alpha|beta|gamma|delta|mu|theta)/.test(str);
        };

        // 1. 优先级 0: 保护代码块 (绝对隔离，不解析内部任何内容)
        rawContent = rawContent.replace(/(```[\s\S]*?```|`[^`\n]+`)/g, (match) => {
            const id = `@@@CODE_PLACEHOLDER_${placeholders.length}@@@`;
            placeholders.push({ id, content: match, type: 'code' });
            return id;
        });

        // 2. 优先级 1: 提取块级公式 $$...$$ (增加预解析校验)
        rawContent = rawContent.replace(/\$\$\s*([\s\S]+?)\s*\$\$/g, (match, formula) => {
            try {
                // 预解析检查：如果 KaTeX 无法解析这段文本，则不将其视为公式
                katex.renderToString(formula, { throwOnError: true, displayMode: true });
                const id = `@@@MATH_BLOCK_${placeholders.length}@@@`;
                placeholders.push({ id, content: formula, type: 'math', display: true });
                return id;
            } catch (e) {
                return match; // 解析失败，说明不是公式，原样保留
            }
        });

        // 3. 优先级 2: 提取行内公式 $...$ (严格履行承诺 + 预解析校验)
        // 规则：不跨行、首尾无空格、必须能被 KaTeX 成功解析
        rawContent = rawContent.replace(/(?<!\$)\$([^\s\$](?:[^\$\n]*?[^\s\$])?)\$(?!\$)/g, (match, formula) => {
            try {
                // 预解析检查：这是防止“普通话误伤”的最强指纹
                // 如果里面只是普通中文，KaTeX 会报错，从而触发 catch 分支
                katex.renderToString(formula, { throwOnError: true, displayMode: false });
                const id = `@@@MATH_INLINE_${placeholders.length}@@@`;
                placeholders.push({ id, content: formula, type: 'math', display: false });
                return id;
            } catch (e) {
                return match; // 解析失败，不予保护，交给 Markdown 渲染
            }
        });

        // 4. 在交给 Markdown 渲染前，只还原代码块占位符
        // 这样 Markdown 就能看到反引号并生成 pre/code，而公式依然被占位符保护，躲开 Markdown 的干扰
        let contentToParse = rawContent;
        placeholders.forEach(p => {
            if (p.type === 'code') {
                contentToParse = contentToParse.split(p.id).join(p.content);
            }
        });

        // 5. Markdown 渲染
        let htmlResult = marked.parse(contentToParse);

        // 6. 最终还原：把数学公式占位符替换为真正的 KaTeX 渲染结果
        placeholders.forEach(p => {
            if (p.type === 'math') {
                let replacement;
                try {
                    replacement = katex.renderToString(p.content, {
                        displayMode: p.display,
                        throwOnError: false,
                        strict: false
                    });
                } catch (e) {
                    replacement = p.display ? `$$${p.content}$$` : `$${p.content}$`;
                }
                
                // 核心修复：Markdown 可能会转义占位符中的特殊字符
                // 我们同时尝试替换原始 ID 和可能的转义版本，确保公式能“回填”成功
                htmlResult = htmlResult.split(p.id).join(replacement);
                const escapedId = p.id.replace(/@/g, '&#64;');
                if (htmlResult.includes(escapedId)) {
                    htmlResult = htmlResult.split(escapedId).join(replacement);
                }
            }
        });

        // 6. 安全清洗与注入
        const interceptedHtml = htmlResult.replace(/<(style|script|iframe|html|body)/gi, '&lt;$1');
        contentDiv.innerHTML = DOMPurify.sanitize(interceptedHtml);

        // 2. 渲染附件 (图片)
        if (message.attachments && message.attachments.length > 0) {
            const attachmentsDiv = document.createElement('div');
            attachmentsDiv.className = 'message-attachments';
            message.attachments.forEach(att => {
                if (att.type === 'image') {
                    const img = document.createElement('img');
                    const srcPath = att.path.replace(/^media\//, '');
                    img.src = `/media/${srcPath}`;
                    img.loading = 'lazy';
                    img.onclick = () => window.open(img.src, '_blank');
                    attachmentsDiv.appendChild(img);
                }
            });
            contentDiv.prepend(attachmentsDiv); // 图片放在文字上方
        }
        contentDiv.querySelectorAll('pre code').forEach((block) => {
            hljs.highlightElement(block);

            const pre = block.parentElement;
            const btnContainer = document.createElement('div');
            btnContainer.className = 'code-btn-container';

            const rawText = block.innerText;

            // 1. VS-Find: 兼容性搜索 (转义元字符 + \r?\n)
            const findBtn = document.createElement('button');
            findBtn.className = 'copy-win-btn';
            findBtn.textContent = 'VS-Find';
            findBtn.title = 'For VS Code FIND box (Regex mode)';
            findBtn.onclick = (e) => {
                e.stopPropagation();
                const escaped = rawText
                    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                    .replace(/\r?\n/g, '\\r?\\n');
                navigator.clipboard.writeText(escaped).then(() => {
                    findBtn.textContent = 'Find OK!';
                    setTimeout(() => { findBtn.textContent = 'VS-Find'; }, 2000);
                });
            };

            // 2. VS-Repl: 专用替换 (仅处理换行符为 \n，不转义其他)
            const replBtn = document.createElement('button');
            replBtn.className = 'copy-regex-btn';
            replBtn.textContent = 'VS-Repl';
            replBtn.title = 'For VS Code REPLACE box (Only escapes newlines)';
            replBtn.onclick = (e) => {
                e.stopPropagation();
                const escaped = rawText.replace(/\r?\n/g, '\\n');
                navigator.clipboard.writeText(escaped).then(() => {
                    replBtn.textContent = 'Repl OK!';
                    setTimeout(() => { replBtn.textContent = 'VS-Repl'; }, 2000);
                });
            };

            // 3. Copy: 原始文本
            const copyBtn = document.createElement('button');
            copyBtn.className = 'copy-code-btn';
            copyBtn.textContent = 'Copy';
            copyBtn.onclick = (e) => {
                e.stopPropagation();
                navigator.clipboard.writeText(rawText).then(() => {
                    copyBtn.textContent = 'Copied!';
                    setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
                });
            };

            btnContainer.appendChild(findBtn);
            btnContainer.appendChild(replBtn);
            btnContainer.appendChild(copyBtn);
            pre.appendChild(btnContainer);
        });

        contentWrapper.appendChild(contentDiv);
        messageDiv.appendChild(contentWrapper);
    }

    function addMessageToChat(message) {
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return null;

        // 处理静态分界线 (CLR 产生)
        if (message.type === 'divider') {
            const divider = document.createElement('div');
            // 使用完全不同的类名，防止被 updateSummaryDivider 误触
            divider.className = 'context-clear-line';
            divider.innerHTML = `<span class="line"></span><span class="text">${message.content}</span><span class="line"></span>`;
            chatHistory.appendChild(divider);
            chatHistory.scrollTop = chatHistory.scrollHeight;
            return divider;
        }

        const messageIndexId = message.index_id;
        if (typeof messageIndexId === 'undefined') return null;

        const messageDiv = document.createElement('div');
        messageDiv.classList.add('message', `${message.role}-message`);
        messageDiv.dataset.index = messageIndexId;

        renderMessageInner(messageDiv, message);

        chatHistory.appendChild(messageDiv);

        // 插入总结分界线
        const lastSummarizedIndex = cachedCurrentSession?.metadata?.last_summarized_index;
        if (typeof lastSummarizedIndex !== 'undefined' && messageIndexId === lastSummarizedIndex) {
            const divider = document.createElement('div');
            divider.className = 'summary-divider';
            divider.innerHTML = '<span class="line"></span><span class="text">Memory Boundary (Summarized)</span><span class="line"></span>';
            chatHistory.appendChild(divider);
        }

        chatHistory.scrollTop = chatHistory.scrollHeight;
        return messageDiv;
    }

    function enterEditMode(messageIndex, messageContent) {
        const inputBox = document.getElementById('input-box');
        const inputArea = inputBox.closest('.input-area');
        editState.isEditing = true;
        editState.targetIndex = messageIndex;
        editState.originalInputContent = inputBox.value;
        inputBox.value = messageContent;
        inputBox.focus();
        inputArea.classList.add('editing-mode');
    }

    function exitEditMode() {
        const inputBox = document.getElementById('input-box');
        const inputArea = inputBox.closest('.input-area');
        inputBox.value = editState.originalInputContent;
        editState.isEditing = false;
        editState.targetIndex = null;
        editState.originalInputContent = "";
        inputArea.classList.remove('editing-mode');
    }

    // [新函数] 动态渲染推理/智商设置控件
    function renderReasoningControl(modelId, currentSettings, dataPathPrefix) {
        const modelsMetadata = cachedInitialStates?.models_metadata;
        if (!modelsMetadata || !modelsMetadata[modelId]) return '';

        const config = modelsMetadata[modelId].reasoning_config;
        if (!config) return ''; // 该模型没有特殊推理参数

        const field = config.field;
        // 从 settings 中读取，如果没有则用默认值
        const currentValue = currentSettings[field] !== undefined ? currentSettings[field] : config.default;
        const fullPath = `${dataPathPrefix}.${field}`;

        let html = `<div class="setting-item reasoning-control-block">
            <label>${config.label}</label>`;

        if (config.type === 'select') {
            const options = config.options.map(opt =>
                `<option value="${opt}" ${opt == currentValue ? 'selected' : ''}>${opt.toUpperCase()}</option>`
            ).join('');
            html += `<select class="settings-select" data-path="${fullPath}">${options}</select>`;
        } else if (config.type === 'slider') {
            // 处理 Gemini 的 -1 (Dynamic) 特殊显示
            const displayValue = (currentValue == -1) ? "DYNAMIC" : currentValue;
            html += `
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                    <span class="slider-value-display" style="color: var(--accent-color); font-weight: bold;">${displayValue}</span>
                </div>
                <input type="range" min="${config.min}" max="${config.max}" step="${config.step}" 
                       value="${currentValue}" class="settings-slider reasoning-slider" data-path="${fullPath}">`;
        }

        html += `</div>`;
        return html;
    }

    function renderSessionSettings(sessionData) {
        console.groupCollapsed(`%c[PROBE] renderSessionSettings Called`, 'color: #33cc33; font-weight: bold;');
        console.log('Session Data:', sessionData ? JSON.parse(JSON.stringify(sessionData)) : null);
        console.groupEnd();

        const container = document.getElementById('session-settings-container');
        if (!container || !sessionData || !sessionData.settings) {
            if (container) container.innerHTML = '<p>No session settings available.</p>';
            return;
        }

        const settings = sessionData.settings;
        container.innerHTML = ''; // 清空旧内容

        // --- 渲染 Workflow, Title 等通用设置 (这部分逻辑不变) ---
        const workflowOptions = availableWorkflows
            .map(w => `<option value="${w.id}" ${w.id === settings.workflow_id ? 'selected' : ''}>${w.name}</option>`)
            .join('');
        const workflowHtml = `
            <div class="setting-item">
                <label for="session-workflow-select">Workflow</label>
                <select id="session-workflow-select" class="settings-select" data-path="workflow_id">${workflowOptions}</select>
            </div>`;
        container.insertAdjacentHTML('beforeend', workflowHtml);

        const titleHtml = `
            <div class="setting-item">
                <label for="session-title-input">Title</label>
                <input type="text" id="session-title-input" name="title" value="${sessionData.title || ''}" data-path="title">
            </div>`;
        container.insertAdjacentHTML('beforeend', titleHtml);

        const timestampHtml = `
            <div class="setting-item">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                    <label for="session-timestamp-toggle" style="margin-bottom: 0;">Inject Timestamp</label>
                    <label class="switch">
                        <input type="checkbox" id="session-timestamp-toggle" data-path="inject_timestamp" ${settings.inject_timestamp ? 'checked' : ''}>
                        <span class="slider round"></span>
                    </label>
                </div>
            </div>`;
        container.insertAdjacentHTML('beforeend', timestampHtml);

        // --- 渲染新的 Agent 管理界面 ---
        const activeAgentIds = sessionData.metadata.active_agent_ids || [];
        let agentListHtml = '<div id="active-agent-list" class="active-agent-list">';

        if (activeAgentIds.length > 0) {
            activeAgentIds.forEach(agentId => {
                const agent = agentLookupMap[agentId];
                if (agent) {
                    agentListHtml += `
                    <div class="active-agent-item" data-agent-id="${agentId}">
                        <span class="agent-name">${agent.name}</span>
                        <div class="agent-actions">
                            <span class="thinking-indicator" id="thinking-indicator-${agentId}"></span>
                            <button class="request-reply-btn" data-agent-id="${agentId}">Reply</button>
                            <button class="remove-agent-btn" data-agent-id="${agentId}">&times;</button>
                        </div>
                    </div>
                `;
                }
            });
        } else {
            agentListHtml += '<p class="no-agents-text">No agents in this session.</p>';
        }
        agentListHtml += '</div>';

        const agentManagementHtml = `
            <div class="setting-item">
                <label>Active Agents</label>
                <div class="random-control-row" style="display: flex; gap: 8px; margin-bottom: 12px; justify-content: flex-end;">
                    <button id="open-random-settings-btn" class="request-reply-btn" style="width: auto; padding: 4px 12px; border-radius: 12px;">RNDSetting</button>
                    <button id="trigger-random-reply-btn" class="request-reply-btn" style="width: auto; padding: 4px 12px; border-radius: 12px;">Random</button>
                </div>
                ${agentListHtml}
                <button id="add-agent-button" class="add-agent-button">Add Agent...</button>
            </div>
        `;



        container.insertAdjacentHTML('beforeend', agentManagementHtml);

        // --- 渲染LOD选择器 ---
        const parentLodInfo = cachedCurrentSession?.parent_lod_info; // 在 force_sync_state 时缓存
        if (parentLodInfo && Object.keys(parentLodInfo).length > 0) {
            let lodHtml = '<div class="setting-item"><label style="margin-bottom: 16px; font-weight: bold;">Context Injection (LOD)</label>';

            // 对父节点进行排序，确保UI顺序稳定
            const sortedParentPaths = Object.keys(parentLodInfo).sort((a, b) => a.length - b.length);

            for (const path of sortedParentPaths) {
                const info = parentLodInfo[path];
                const currentSelection = settings.context_injection?.parent_lod_selections?.[path] ?? 1;

                // [修改] 在 lod_map 的选项前，手动添加一个 "None" 选项
                let lodOptions = `<option value="-1">None (Do not inject)</option>`;

                lodOptions += info.lod_map
                    .map(lod => `<option value="${lod.id}" ${lod.id == currentSelection ? 'selected' : ''}>${lod.name}</option>`)
                    .join('');

                lodHtml += `
                    <div class="setting-item" style="padding-left: 10px; margin-bottom: 15px;">
                        <label for="lod-select-${path.replace(/[\/\.]/g, '-')}" style="font-size: 13px; color: var(--text-primary);">${info.name}</label>
                        <select id="lod-select-${path.replace(/[\/\.]/g, '-')}" class="settings-select" data-path="context_injection.parent_lod_selections.${path}">
                            ${lodOptions}
                        </select>
                    </div>
                `;
            }
            lodHtml += '</div>';
            container.insertAdjacentHTML('beforeend', lodHtml);
        }

        // --- 2. 渲染导演设置 (如果存在) ---
        if (settings.director) {
            // --- 核心修复：添加导演模型选择器 ---
            const modelOptions = (cachedInitialStates?.available_models || [])
                .map(m => `<option value="${m.id}" ${m.id === settings.director.model ? 'selected' : ''}>${m.name}</option>`)
                .join('');

            const directorHtml = `
            <div class="setting-item">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                    <label for="session-director-interval-slider" style="margin-bottom: 0;">Director Interval</label>
                    <span id="session-director-interval-value">${settings.director.invocation_interval}</span>
                </div>
                <input type="range" min="0" max="20" value="${settings.director.invocation_interval}" class="settings-slider" id="session-director-interval-slider" data-path="director.invocation_interval">
                
                <label for="session-director-model-select" style="margin-top: 12px;">Director Model</label>
                <select id="session-director-model-select" class="settings-select" data-path="director.model">
                    ${modelOptions}
                </select>
            </div>
        `;
            container.insertAdjacentHTML('beforeend', directorHtml);
        }

        // --- 3. 渲染记忆设置 (如果存在) ---
        if (settings.memory) {
            const memoryMode = settings.memory.mode || 'private_per_agent'; // 提供默认值
            const memoryHtml = `
            <div class="setting-item">
                <label style="margin-bottom: 16px; font-weight: bold;">Memory Policy</label>
                
                <!-- 新增的模式选择器 -->
                <div style="margin-bottom: 16px;">
                    <label for="session-memory-mode-select" style="margin-bottom: 8px;">Mode</label>
                    <select id="session-memory-mode-select" class="settings-select" data-path="memory.mode">
                        <option value="private_per_agent" ${memoryMode === 'private_per_agent' ? 'selected' : ''}>Private (Per Agent)</option>
                        <option value="public_shared" ${memoryMode === 'public_shared' ? 'selected' : ''}>Public (Shared)</option>
                    </select>
                </div>

                <div style="margin-bottom: 12px;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <label for="session-memory-max-context-slider" style="margin-bottom: 0;">Max Context (trigger)</label>
                        <span id="session-memory-max-context-value">${settings.memory.max_context}</span>
                    </div>
                    <input type="range" min="5" max="100" step="1" value="${settings.memory.max_context}" class="settings-slider" id="session-memory-max-context-slider" data-path="memory.max_context">
                </div>
                <div style="margin-bottom: 12px;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <label for="session-memory-keep-context-slider" style="margin-bottom: 0;">Keep Context (prune)</label>
                        <span id="session-memory-keep-context-value">${settings.memory.keep_context}</span>
                    </div>
                    <input type="range" min="3" max="50" step="1" value="${settings.memory.keep_context}" class="settings-slider" id="session-memory-keep-context-slider" data-path="memory.keep_context">
                </div>
                <div>
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <label for="session-memory-consolidation-slider" style="margin-bottom: 0;">Consolidation Threshold</label>
                        <span id="session-memory-consolidation-value">${settings.memory.consolidation_threshold}</span>
                    </div>
                    <input type="range" min="2" max="10" step="1" value="${settings.memory.consolidation_threshold}" class="settings-slider" id="session-memory-consolidation-slider" data-path="memory.consolidation_threshold">
                </div>
            </div>
            `;
            container.insertAdjacentHTML('beforeend', memoryHtml);
        }
    }

    function updateGlobalSettingsPanel(settings) {
        if (!settings) return;

        const overrideToggle = document.getElementById('panel-global-model-override-toggle');
        const modelSelect = document.getElementById('panel-global-model-select');

        const sttSelect = document.getElementById('panel-stt-model-select');
        const ttsSelect = document.getElementById('panel-tts-model-select');
        if (sttSelect) sttSelect.value = settings.stt_model || 'None';
        if (ttsSelect) ttsSelect.value = settings.tts_model || 'None';

        if (settings.global_llm_override) {
            overrideToggle.checked = settings.global_llm_override.enabled;
            modelSelect.value = settings.global_llm_override.model;
            modelSelect.disabled = !settings.global_llm_override.enabled;

            // 清理旧的动态控件（如果有）
            const parent = modelSelect.parentElement;
            const oldControl = parent.querySelector('.reasoning-dynamic-control');
            if (oldControl) oldControl.remove();

            // 如果开启了覆盖，则动态渲染并插入
            if (settings.global_llm_override.enabled) {
                // 注意：我们将 params 容器传给渲染函数，并指定路径前缀包含 .params
                const controlHtml = renderReasoningControl(
                    settings.global_llm_override.model,
                    settings.global_llm_override.params || {},
                    'global_llm_override.params'
                );
                if (controlHtml) {
                    const tempDiv = document.createElement('div');
                    tempDiv.innerHTML = controlHtml;
                    const newControl = tempDiv.firstElementChild;
                    newControl.classList.add('reasoning-dynamic-control');
                    parent.appendChild(newControl);
                }
            }
        }

        if (settings.audio) {
            const volumeSlider = document.getElementById('panel-audio-volume-slider');
            const volumeValue = document.getElementById('panel-audio-volume-value');
            volumeSlider.value = settings.audio.global_volume;
            volumeValue.textContent = Math.round(settings.audio.global_volume * 100) + '%';

            const rateSlider = document.getElementById('panel-audio-playback-rate-slider');
            const rateValue = document.getElementById('panel-audio-playback-rate-value');
            rateSlider.value = settings.audio.global_playback_rate;
            rateValue.textContent = parseFloat(settings.audio.global_playback_rate).toFixed(2) + 'x';

            if (settings.audio.synthesis_speeds) {
                document.querySelectorAll('.synthesis-speed-slider').forEach(slider => {
                    const lang = slider.dataset.lang;
                    const value = settings.audio.synthesis_speeds[lang];
                    slider.value = value;
                    slider.nextElementSibling.textContent = parseFloat(value).toFixed(2);
                });
            }
        }
    }

    function updateMainViewVisibility(workspace, currentSession, editorState) {
        /**
         * [v2 修正] 统一管理主工作区的视图可见性。
         * 之前版本的错误在于混合使用了 classList.toggle('active') 和 style.display，
         * 导致了互相覆盖和逻辑混乱，尤其是在 'reader' 模式下。
         * 
         * 新逻辑的原则：
         * 1. 这个函数是唯一一个可以切换工作区可见性的地方。
         * 2. 它只做一件事：根据传入的 `workspace` 参数，为对应的工作区div添加 'active' 类，
         *    并移除所有其他工作区div的 'active' 类。
         * 3. 所有的显示/隐藏逻辑都由CSS中的 .workspace 和 .workspace.active 规则来处理。
         * 4. 对于 'project' 工作区内部的子视图（聊天 vs 编辑器 vs 占位符），我们在这里进行额外的、排他性的控制。
         */
        console.log(`[ViewManager] Updating main view visibility for workspace: ${workspace}`);

        const workspaces = {
            chat: document.getElementById('chat-workspace'),
            reader: document.getElementById('reader-workspace'),
            project: document.getElementById('project-workspace'),
        };

        // 步骤 1: 重置所有主工作区的 'active' 状态
        Object.values(workspaces).forEach(ws => {
            if (ws) ws.classList.remove('active');
        });

        // 步骤 2: 激活当前工作区
        if (workspaces[workspace]) {
            workspaces[workspace].classList.add('active');
            console.log(`[ViewManager] Activated main workspace: #${workspaces[workspace].id}`);
        }

        // 步骤 3: 处理 'project' 工作区内部的子视图切换
        if (workspace === 'project') {
            const editorView = document.getElementById('md-editor-view');
            const projectPlaceholder = workspaces.project.querySelector('.workspace-placeholder');
            const chatViewInsideProject = workspaces.chat; // 聊天视图现在被 project 视图“借用”

            const showEditor = editorState && editorState.path;
            const showChat = !showEditor && !!currentSession;
            const showPlaceholder = !showEditor && !currentSession;

            if (editorView) editorView.style.display = showEditor ? 'flex' : 'none';
            if (chatViewInsideProject) chatViewInsideProject.style.display = showChat ? 'flex' : 'none';
            if (projectPlaceholder) projectPlaceholder.style.display = showPlaceholder ? 'flex' : 'none';
        } else {
            // 当不处于 'project' 模式时，确保聊天视图的 display 状态不被 project 模式的逻辑污染
            if (workspaces.chat) workspaces.chat.style.display = ''; // 移除内联样式，让CSS类接管
        }
    }

    function applyStateChanges(prevState, newState) {


        // ======================= DIAGNOSTIC PROBE v1 =======================
        console.log(
            `%c[PROBE] applyStateChanges CALLED`,
            'color: #ffff00; font-weight: bold;',
            {
                newStateWorkspace: newState.workspace,
                timestamp: performance.now()
            }
        );
        // ===================================================================
        console.groupCollapsed(`%c[PROBE] applyStateChanges Triggered`, 'color: #ff6600; font-weight: bold;');
        console.log('%cPREVIOUS STATE:', 'color: #999;', JSON.parse(JSON.stringify(prevState)));
        console.log('%cNEW STATE:', 'color: #00aaff;', JSON.parse(JSON.stringify(newState)));
        console.groupEnd();

        const isWorkspaceSwitch = prevState.workspace !== newState.workspace;
        const isInitialLoad = !prevState.isInitialStateReceived && newState.isInitialStateReceived;
        const isSessionChange = prevState.currentSession?.session_id !== newState.currentSession?.session_id;
        const isSessionListChange = JSON.stringify(prevState.sessions) !== JSON.stringify(newState.sessions);

        if (isInitialLoad || isWorkspaceSwitch) {
            console.log(`%c[applyStateChanges] Hard reset triggered.`, 'color: #ff00ff; font-weight: bold;');
            renderLayout(newState.workspace);
            renderNavigator(newState.workspace, newState.sessions, newState.currentSession);
            // [删除] renderMainView(newState.workspace, newState.currentSession);
            document.getElementById('chat-workspace').style.display = '';
            updateMainViewVisibility(newState.workspace, newState.currentSession, activeEditorState); // [新增]
            renderSidePanel(newState.currentSession);
            if (isInitialLoad) {
                renderInitialStaticUI(newState.initialStates, newState.globalSettings);
            }
        } else {
            console.log(`%c[applyStateChanges] Incremental update triggered.`, 'color: #00ffff;');

            if (isSessionListChange || (newState.workspace === 'project' && isSessionChange)) {
                renderNavigator(newState.workspace, newState.sessions, newState.currentSession);
            }

            if (isSessionChange) {
                // [删除] renderMainView(newState.workspace, newState.currentSession);
                document.getElementById('chat-workspace').style.display = '';
                updateMainViewVisibility(newState.workspace, newState.currentSession, activeEditorState); // [新增]
                renderSidePanel(newState.currentSession);
            } else if (JSON.stringify(prevState.currentSession?.settings) !== JSON.stringify(newState.currentSession?.settings)) {
                renderSidePanel(newState.currentSession);
            }
        }
    }

    function renderLayout(workspace) {
        // ======================= DIAGNOSTIC PROBE v1 =======================
        console.log(
            `%c[PROBE] renderLayout CALLED`,
            'color: #00ffff; font-weight: bold;',
            {
                workspaceArgument: workspace,
                timestamp: performance.now()
            }
        );
        // ===================================================================
        // ================= PROBE 3: LAYOUT INPUT ===================
        console.log(`%c[PROBE] renderLayout Called with workspace: "${workspace}"`, 'color: #ff6600;');
        // ==========================================================


        console.log(` -> Rendering layout for: ${workspace}`);
        const appContainer = document.querySelector('.app-container');
        if (!appContainer) return;

        // [关键修正] 更新顶部标签页高亮
        document.querySelectorAll('.tab-button').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.workspace === workspace);
        });

        // 废弃 MODE_CONFIG，直接在这里实现布局逻辑
        if (workspace === 'reader') {
            appContainer.classList.add('reader-mode-active');
        } else {
            appContainer.classList.remove('reader-mode-active');
        }

        // 更新主题色
        const targetButton = document.querySelector(`.tab-button[data-workspace="${workspace}"]`);
        if (targetButton) {
            const themeColor = targetButton.dataset.themeColor || '#0a84ff';
            document.documentElement.style.setProperty('--accent-color', themeColor);

            // 将十六进制颜色转换为RGB值，供动画使用
            const rgbMatch = themeColor.match(/\w\w/g);
            if (rgbMatch) {
                const rgb = rgbMatch.map(x => parseInt(x, 16));
                document.documentElement.style.setProperty('--accent-color-rgb', rgb.join(', '));
            }
        }
    }

    function renderNavigator(workspace, sessions, currentSession) {
        console.log(` -> Rendering navigator for: ${workspace}`);
        const showProjectNav = workspace === 'project';
        projectNavigatorComponent.classList.toggle('active', showProjectNav);
        sessionListComponent.classList.toggle('active', !showProjectNav);

        if (showProjectNav) {
            // [核心修正] 将 currentSession 直接传递给 renderProjectTree
            if (projectNavigatorTree) renderProjectTree(sessions || [], projectNavigatorTree, workspace, currentSession);
        } else if (workspace === 'roleplay') {
            // [核心修正] 确保 currentSession.session_id 被正确使用
            updateSessionList(sessions || [], currentSession ? currentSession.session_id : null);
        }
    }

    function renderMainView() {
        const chatWorkspace = document.getElementById('chat-workspace');
        const editorView = document.getElementById('md-editor-view');
        const projectPlaceholder = document.getElementById('project-workspace').querySelector('.workspace-placeholder');

        // 根据 mainViewTarget 的状态，排他性地显示一个视图
        chatWorkspace.style.display = mainViewTarget.type === 'chat' ? 'flex' : 'none';
        editorView.style.display = mainViewTarget.type === 'editor' ? 'flex' : 'none';
        projectPlaceholder.style.display = mainViewTarget.type === 'placeholder' ? 'flex' : 'none';
    }

    function renderSidePanel(currentSession) {
        // ================= PROBE 2: SIDEPANEL INPUT =================
        console.groupCollapsed(`%c[PROBE] renderSidePanel Called`, 'color: #ff6600;');
        if (currentSession) {
            console.log('%cWith Session Data:', 'color: #00aaff;');
            console.log(JSON.parse(JSON.stringify(currentSession)));
        } else {
            console.log('%cWith NO Session Data (null)', 'color: #999;');
        }
        console.groupEnd();
        // ==========================================================

        console.log(` -> Rendering side panel.`);

        // [关键修正] 确保组件容器是可见的
        const sidePanelComponent = document.getElementById('SessionSettingsComponent');
        if (sidePanelComponent) {
            // 只有当有会话时，右侧面板才应该显示
            sidePanelComponent.classList.toggle('active', !!currentSession);
        }

        renderSessionSettings(currentSession);
    }

    function renderInitialStaticUI(initialStates, globalSettings) {
        console.log(` -> Rendering initial static UI components.`);
        if (initialStates) {
            const modelOptions = (initialStates.available_models || []).map(m => `<option value="${m.id}">${m.name}</option>`).join('');
            const globalModelSelect = document.getElementById('panel-global-model-select');
            if (globalModelSelect) globalModelSelect.innerHTML = modelOptions;

            document.getElementById('auto-reply-toggle').checked = initialStates.auto_reply_enabled;
            document.getElementById('interaction-mode-toggle').checked = initialStates.interaction_mode_enabled;
        }
        if (globalSettings) {
            updateGlobalSettingsPanel(globalSettings);
        }
    }

    function openAddAgentModal() {
        const modal = document.getElementById('add-agent-modal-overlay');
        const listContainer = document.getElementById('agent-selection-list');
        const confirmBtn = document.getElementById('confirm-agent-selection-btn');

        if (!modal || !listContainer || !confirmBtn) return;

        // 过滤掉已在当前会话中的 agent
        const activeAgentIds = new Set(cachedCurrentSession?.metadata?.active_agent_ids || []);
        const availableAgentsForSelection = availableAgents.filter(agent => !activeAgentIds.has(agent.id));

        listContainer.innerHTML = '';
        if (availableAgentsForSelection.length > 0) {
            availableAgentsForSelection.forEach(agent => {
                const item = document.createElement('div');
                item.classList.add('workflow-item'); // 复用样式
                item.dataset.agentId = agent.id;
                // 显示更丰富的信息
                item.innerHTML = `<h4>${agent.name}</h4><p>Workspace: ${agent.workspace}</p>`;
                listContainer.appendChild(item);
            });
        } else {
            listContainer.innerHTML = '<p>No other agents available to add.</p>';
        }

        confirmBtn.disabled = true;
        modal.style.display = 'flex';
    }

    function renderExternalProjectsList(paths) {
        const listContainer = document.getElementById('external-projects-list');
        if (!listContainer) return;

        listContainer.innerHTML = ''; // Clear old list

        if (paths.length === 0) {
            listContainer.innerHTML = '<p style="color: var(--text-secondary); text-align: center;">No external projects mounted.</p>';
            return;
        }

        paths.forEach(path => {
            const item = document.createElement('div');
            item.className = 'active-agent-item'; // Reuse a suitable style
            item.style.padding = '8px';
            item.style.border = '1px solid var(--border-color)';
            item.style.borderRadius = '6px';

            item.innerHTML = `
            <span class="agent-name" style="word-break: break-all;">${path}</span>
            <button class="remove-external-project-btn" data-path="${path}" title="Remove Path">&times;</button>
        `;
            listContainer.appendChild(item);
        });
    }

    // 多媒体相关
    function renderAttachments() {
        attachmentRail.innerHTML = '';
        pendingAttachments.forEach((file, index) => {
            const url = URL.createObjectURL(file);
            const div = document.createElement('div');
            div.className = 'attachment-preview';
            div.innerHTML = `
            <img src="${url}">
            <button class="remove-btn" data-index="${index}">&times;</button>
        `;
            attachmentRail.appendChild(div);
        });
    }

    function fileToBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.readAsDataURL(file);
            reader.onload = () => resolve({
                data: reader.result.split(',')[1], // 只要数据部分
                mime: file.type
            });
            reader.onerror = error => reject(error);
        });
    }

    function forceSaveCurrentEditor() {
        const path = activeEditorState.path;
        if (!path) return;

        // 遍历所有文件类型进行检查
        Object.keys(activeEditorState.files).forEach(fileType => {
            const fileData = activeEditorState.files[fileType];
            if (fileData.isDirty) {
                console.log(`[ForceSave] Saving ${fileType} for ${path}`);
                socket.emit('save_summary', {
                    path: path,
                    content: fileData.content,
                    file_type: fileType
                });
                fileData.isDirty = false;
            }
        });
        document.getElementById('md-save-status').textContent = 'Saved';
    }

    function switchEditorTab(tabName) {
        if (activeEditorState.activeTab === tabName) return;

        const textarea = document.getElementById('md-editor-textarea');
        const deleteBtn = document.getElementById('delete-manifest-button');

        // 1. 同步当前内容到状态
        activeEditorState.files[activeEditorState.activeTab].content = textarea.value;

        // 2. 切换 Tab 标识
        activeEditorState.activeTab = tabName;
        document.querySelectorAll('.editor-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tabName));

        // 控制删除按钮显示：仅在 Manifest 标签且有路径时显示
        if (deleteBtn) {
            deleteBtn.style.display = (tabName === 'manifest' && activeEditorState.path) ? 'block' : 'none';
        }

        // 3. 检查目标 Tab 是否有内容，如果没有且有路径，则去后端抓取
        if (!activeEditorState.files[tabName].content && activeEditorState.path) {
            document.getElementById('md-save-status').textContent = 'Loading...';
            socket.emit('open_project_document', {
                path: activeEditorState.path,
                file_type: tabName
            });
        } else {
            textarea.value = activeEditorState.files[tabName].content || '';
            const isDirty = activeEditorState.files[tabName].isDirty;
            document.getElementById('md-save-status').textContent = isDirty ? 'Unsaved changes' : 'Saved';
        }
    }
    


    // =================================================================
    //                      SOCKET.IO EVENT HANDLERS
    // =================================================================

    socket.on('connect', () => console.log('Connected to server.'));

    socket.on('force_sync_state', (data) => {
        console.log('%c[ATOMIC SYNC] Received authoritative state.', 'color: orange; font-weight: bold;', data);

        const isInitialLoad = !isInitialStateReceived;

        // 1. 立即更新所有全局缓存变量，这是新的真理之源
        const { current_session, sessions, agents, workflows, global_settings, initial_states, workspace } = data;
        cachedCurrentSession = current_session;
        if (cachedCurrentSession && data.parent_lod_info) {
            cachedCurrentSession.parent_lod_info = data.parent_lod_info;
        }
        cachedSessions = sessions;
        cachedGlobalSettings = global_settings;
        cachedInitialStates = initial_states;
        availableAgents = agents || [];
        availableWorkflows = workflows || [];
        agentLookupMap = {};
        workflowLookupMap = {};
        availableAgents.forEach(agent => { agentLookupMap[agent.id] = agent; });
        availableWorkflows.forEach(wf => { workflowLookupMap[wf.id] = wf; });
        activeSessionId = current_session ? current_session.session_id : null;
        activeWorkspace = workspace || 'roleplay';

        // --- [核心修复] ---
        // 抛弃复杂的 applyStateChanges，直接根据收到的权威状态重绘UI。
        // 这样可以保证所有组件（左、中、右）的状态永远同步。

        // 2. 渲染整体布局和主题色
        renderLayout(activeWorkspace);

        // 3. 渲染左侧导航器 (这会处理高亮)
        renderNavigator(activeWorkspace, cachedSessions, cachedCurrentSession);

        // 4. 渲染右侧设置面板
        renderSidePanel(cachedCurrentSession);

        // 5. 决定中间主视图的可见性
        updateMainViewVisibility(activeWorkspace, cachedCurrentSession, activeEditorState);

        // 6. 填充聊天记录或清空它
        const chatHistory = document.getElementById('chat-history');
        if (chatHistory) {
            if (cachedCurrentSession) {
                updateChatHistory(
                    cachedCurrentSession.chat_history || [],
                    cachedCurrentSession.metadata?.pinned_messages || []
                );
            } else {
                chatHistory.innerHTML = '';
            }
        }

        // 守卫：确保 activeEditorState 结构永远不会被破坏
        if (!activeEditorState || !activeEditorState.files) {
            activeEditorState = getInitialEditorState();
        }

        // 7. 如果是首次加载，渲染一次性的静态UI
        if (isInitialLoad) {
            renderInitialStaticUI(cachedInitialStates, cachedGlobalSettings);
        }
        isInitialStateReceived = true;
    });

    socket.on('session_list', (data) => {
        cachedSessions = data.sessions;
        updateSessionList(cachedSessions, activeSessionId);
    });

    socket.on('session_loaded', (sessionData) => {
        console.log('[FOCUS SETTER] session_loaded received. Setting main view focus.');

        // 1. 更新状态
        cachedCurrentSession = sessionData;
        activeSessionId = sessionData.session_id;
        activeNodePath = sessionData.path;

        // 2. 更新主视图 - 使用你定义的工厂函数
        activeEditorState = getInitialEditorState();
        updateMainViewVisibility(activeWorkspace, cachedCurrentSession, activeEditorState);

        // 3. 渲染聊天记录
        updateChatHistory(
            cachedCurrentSession.chat_history || [],
            cachedCurrentSession.metadata?.pinned_messages || []
        );

        // 4. 立即触发渲染以应用高亮
        renderNavigatorAndApplyHighlight();
    });

    // 在 app.js 中，重新添加这个处理器
    socket.on('session_loaded', (sessionData) => {
        // 这个事件现在只负责一件事：更新缓存和 activeSessionId
        // 它不再触碰DOM，避免了竞争条件
        console.log('[DEPRECATED-LITE] session_loaded received. Updating cache only.');
        cachedCurrentSession = sessionData;
        activeSessionId = sessionData.session_id;
        mainViewTarget = { type: 'chat', path: sessionData.path };
        renderMainView();

    });


    socket.on('session_updated', (sessionData) => {
        // 链路监控点 B：接收后端广播的数据
        console.log("%c[DEBUG-LINK] 收到 session_updated 广播", "color: #00ff00; font-weight: bold;", {
            sessionId: sessionData.session_id,
            lastSummarizedIndex: sessionData.metadata?.last_summarized_index
        });

        if (activeSessionId && sessionData.session_id === activeSessionId) {
            cachedCurrentSession = sessionData;

            // 更新右侧面板设置
            if (typeof renderSessionSettings === 'function') {
                renderSessionSettings(sessionData);
            }

            // 执行水位线安置
            const lastIndex = sessionData.metadata?.last_summarized_index;
            updateSummaryDivider(lastIndex);
        }
    });


    // 追踪正在流式输出的消息节点
    let streamingMessages = {};

    socket.on('llm_chunk', (data) => {
        const { agent_id, content } = data;
        if (!agent_id || !content) return;

        let messageDiv = streamingMessages[agent_id];

        // 如果该 Agent 还没有流式节点，创建一个
        if (!messageDiv) {
            const chatHistory = document.getElementById('chat-history');
            messageDiv = document.createElement('div');
            messageDiv.classList.add('message', 'assistant-message', 'streaming');
            messageDiv.dataset.agentId = agent_id;

            // 简易初始化结构
            const contentWrapper = document.createElement('div');
            contentWrapper.classList.add('message-content-wrapper');
            const contentDiv = document.createElement('div');
            contentDiv.classList.add('message-content');
            contentDiv.style.fontFamily = 'monospace'; // 流式阶段用等宽字体方便看标签
            contentDiv.style.whiteSpace = 'pre-wrap';

            contentWrapper.appendChild(contentDiv);
            messageDiv.appendChild(contentWrapper);
            chatHistory.appendChild(messageDiv);
            streamingMessages[agent_id] = messageDiv;
        }

        // 追加内容
        const targetDiv = messageDiv.querySelector('.message-content');
        if (targetDiv) {
            const chatHistory = document.getElementById('chat-history');

            // 智能滚动判断：如果用户距离底部超过 100px，就认为他在阅读，不强制滚动
            const isAtBottom = chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight < 100;

            targetDiv.textContent += content;

            if (isAtBottom) {
                chatHistory.scrollTop = chatHistory.scrollHeight;
            }
        }
    });

    socket.on('new_message', (data) => {
        // 当正式消息到达时，如果存在流式占位符，先把它删掉
        if (data.role === 'assistant' && streamingMessages[data.agent_id]) {
            streamingMessages[data.agent_id].remove();
            delete streamingMessages[data.agent_id];
        }

        addMessageToChat(data);
        if (cachedCurrentSession) {
            cachedCurrentSession.chat_history[data.index_id] = data;
        }
    });
    socket.on('append_to_input_box', (data) => {
        const textToInsert = data.text;
        const inputBox = document.getElementById('input-box');
        const interactionMode = document.getElementById('interaction-mode-toggle');
        if (!textToInsert.trim() || !inputBox || !interactionMode) return;
        if (interactionMode.checked) {
            if (editState.isEditing) {
                showToast("正在编辑，已忽略语音输入。", true);
                return;
            }
            socket.emit('user_text_input', { 'text': textToInsert.trim() });
            return;
        }
        let newText, newCursorPosition;
        if (document.hasFocus() && document.activeElement === inputBox) {
            const currentSelectionStart = inputBox.selectionStart;
            const currentSelectionEnd = inputBox.selectionEnd;
            newText = inputBox.value.slice(0, currentSelectionStart) + textToInsert + inputBox.value.slice(currentSelectionEnd);
            newCursorPosition = currentSelectionStart + textToInsert.length;
        } else {
            newText = inputBox.value + textToInsert;
            newCursorPosition = newText.length;
        }
        inputBox.value = newText;
        if (document.hasFocus() && document.activeElement === inputBox) {
            inputBox.focus();
            inputBox.setSelectionRange(newCursorPosition, newCursorPosition);
        }
    });
    socket.on('clear_input_box', () => { document.getElementById('input-box').value = ''; });
    socket.on('request_input_box_text', (callback) => { callback({ text: document.getElementById('input-box').value }); });
    socket.on('stt_state_changed', (data) => {
        const dot = document.getElementById('stt-status-dot');
        const text = document.getElementById('stt-status-text');
        if (!dot || !text) return;
        const stateColors = { 'IDLE': '#8e8e93', 'LISTENING': '#34c759', 'PROCESSING': '#ff9500' };
        dot.style.backgroundColor = stateColors[data.state] || '#8e8e93';
        text.textContent = data.state;
    });
    socket.on('play_notification_sound', (data) => { document.getElementById(data.sound_name === 'stt_finished' ? 'notification-sound' : 'error-sound')?.play().catch(e => console.error("Audio playback failed:", e)); });
    socket.on('system_error', (data) => { showToast(data.message, true); if (data.sound === 'error') { document.getElementById('error-sound')?.play().catch(e => console.error("Error sound playback failed:", e)); } });
    socket.on('notification', (data) => {
        showToast(data.message);
        const saveStatus = document.getElementById('md-save-status');
        if (saveStatus && data.message.includes('Summary for') && data.message.includes('saved')) {
            saveStatus.textContent = 'Saved';
            activeEditorState.isDirty = false; // [新增] 标记为干净
        }
    });

    socket.on('summary_content', (data) => {
        const { path, content, file_type } = data;
        const type = file_type || 'summary';

        // 1. 更新状态
        activeNodePath = path;
        activeEditorState.path = path;

        if (!activeEditorState.files) activeEditorState.files = getInitialEditorState().files;

        activeEditorState.files[type].content = content;
        activeEditorState.files[type].isDirty = false;

        // 只有当返回的文件类型匹配当前激活的 Tab 时，才更新文本框
        if (activeEditorState.activeTab === type) {
            const editorTextarea = document.getElementById('md-editor-textarea');
            editorTextarea.value = content;
            document.getElementById('md-save-status').textContent = 'Saved';
        }

        // 2. 更新主视图
        updateMainViewVisibility(activeWorkspace, cachedCurrentSession, activeEditorState);

        // 3. 填充编辑器
        const editorView = document.getElementById('md-editor-view');
        const editorTextarea = document.getElementById('md-editor-textarea');
        const editorTitle = document.getElementById('md-editor-title');
        const saveStatus = document.getElementById('md-save-status');

        editorTitle.textContent = `Editing: ${path}`;
        editorTextarea.value = content;
        editorView.dataset.path = path;
        saveStatus.textContent = 'Saved';
        editorTextarea.focus();

        // ... 自动保存的逻辑保持不变 ...
        if (debouncedSave) {
            editorTextarea.removeEventListener('input', debouncedSave);
        }
        debouncedSave = debounce(() => {
            const currentTab = activeEditorState.activeTab || 'summary';
            // 检查当前 Tab 是否真的脏了
            if (activeEditorState.files && activeEditorState.files[currentTab].isDirty) {
                saveStatus.textContent = `Saving ${currentTab}...`;
                socket.emit('save_project_document', {
                    path: editorView.dataset.path,
                    content: editorTextarea.value,
                    file_type: currentTab
                });
                activeEditorState.files[currentTab].isDirty = false;
            }
        }, 2000);

        editorTextarea.addEventListener('input', () => {
            const currentTab = activeEditorState.activeTab || 'summary';
            saveStatus.textContent = 'Unsaved changes';
            if (activeEditorState.files && activeEditorState.files[currentTab]) {
                activeEditorState.files[currentTab].isDirty = true;
                activeEditorState.files[currentTab].content = editorTextarea.value; // 同步内容到状态
            }
            debouncedSave();
        });


        // 4. 立即触发渲染以应用高亮
        renderNavigatorAndApplyHighlight();
    });
    
    // --- 处理工作流列表响应 ---
    socket.on('workflow_list_response', (data) => {
        availableWorkflows = data.workflows || [];
        if (!workflowListContainer) return;

        workflowListContainer.innerHTML = '';

        availableWorkflows.forEach(wf => {
            const item = document.createElement('div');
            item.classList.add('workflow-item');
            item.dataset.workflowId = wf.id;
            item.innerHTML = `<h4>${wf.name}</h4><p>${wf.description}</p>`;
            // 点击 item 的逻辑在 initializeEventListeners 中统一处理
            workflowListContainer.appendChild(item);
        });

        // 只管显示模态框
        if (workflowModal) workflowModal.style.display = 'flex';
    });

    socket.on('tts_status_changed', (data) => {
        const controlBtn = document.getElementById('reader-control-button');
        const progressBar = document.getElementById('reader-progress-bar');
        const progressText = document.getElementById('reader-progress-text');
        if (!controlBtn || !progressBar || !progressText) return;
        controlBtn.dataset.state = data.state;
        switch (data.state) {
            case 'PLAYING': controlBtn.textContent = '暂停'; break;
            case 'PAUSED': controlBtn.textContent = '继续'; break;
            case 'IDLE': controlBtn.textContent = '朗读'; break;
        }
        if (data.total_sentences > 0) {
            const progress = data.current_index / data.total_sentences;
            progressBar.style.width = `${progress * 100}%`;
            progressText.textContent = `${data.current_index} / ${data.total_sentences}`;
        } else {
            progressBar.style.width = '0%';
            progressText.textContent = '';
        }
    });
    socket.on('reader_content_ready', (data) => {
        const { structured_segments = [] } = data || {};
        if (!readerDisplayArea) return;
        readerDisplayArea.innerHTML = '';
        structured_segments.forEach(paragraph => {
            const p = document.createElement('p');
            (paragraph || []).forEach(sentence => {
                const span = document.createElement('span');
                span.id = sentence.id;
                span.textContent = sentence.text + ' ';
                p.appendChild(span);
            });
            readerDisplayArea.appendChild(p);
        });
        readerInputBox.style.display = 'none';
        readerDisplayArea.style.display = 'block';
    });
    socket.on('tts_highlight_update', (data) => {
        const { segment_id } = data;
        if (!segment_id) return;
        const oldHighlight = readerDisplayArea.querySelector('.highlighted');
        if (oldHighlight) oldHighlight.classList.remove('highlighted');
        const newHighlight = document.getElementById(segment_id);
        if (newHighlight) {
            newHighlight.classList.add('highlighted');
            newHighlight.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    });
    socket.on('message_deleted', (data) => { const messageEl = document.querySelector(`.message[data-index="${data.index}"]`); if (messageEl) { messageEl.remove(); showToast(`Message at index ${data.index} was deleted.`); } });
    socket.on('message_edited', (data) => {
        const messageEl = document.querySelector(`.message[data-index="${data.index_id}"]`);
        if (messageEl && data.message) {
            // 1. 核心修复：同步本地缓存，确保下次编辑拿到的是新底稿
            if (cachedCurrentSession && cachedCurrentSession.chat_history) {
                cachedCurrentSession.chat_history[data.index_id] = data.message;
            }

            // 2. 重新渲染 UI
            renderMessageInner(messageEl, data.message);
            showToast(`Message ${data.index_id} has been updated.`);
        }
    });
    socket.on('message_state_updated', (data) => { const messageEl = document.querySelector(`.message[data-index="${data.index_id}"]`); if (messageEl) { messageEl.classList.toggle('pinned', data.is_pinned); showToast(`Message ${data.index_id} has been ${data.is_pinned ? 'pinned' : 'unpinned'}.`); } });
    socket.on('global_settings_changed', (settings) => {
        console.log('Global settings updated from server:', settings);
        // --- 核心修复：更新本地缓存 ---
        cachedGlobalSettings = settings;
        updateGlobalSettingsPanel(settings);
        renderExternalProjectsList(settings?.external_project_roots || []);
    });

    socket.on('random_weights_result', (data) => {
        const display = document.getElementById('random-weights-display');
        if (!display) return;
        display.innerHTML = '';
        Object.entries(data.weights).forEach(([aid, w]) => {
            const item = document.createElement('div');
            item.style.display = 'flex';
            item.style.justifyContent = 'space-between';
            item.style.padding = '4px 0';
            item.innerHTML = `<span>${aid}</span><span style="font-weight: bold; color: var(--accent-color);">${w}</span>`;
            display.appendChild(item);
        });
    });

    // 监听随机衰减滑块的实时变化
    document.body.addEventListener('input', (e) => {
        if (e.target.id === 'random-decay-slider') {
            const val = e.target.value;
            document.getElementById('random-decay-value').textContent = parseFloat(val).toFixed(1);
            // 实时请求后端重新计算预览
            socket.emit('request_random_speaker_weights', { 
                session_id: activeSessionId, 
                decay_factor: val 
            });
        }
    });

    socket.on('workspace_updated', (data) => {
        console.log('Workspace updated from server:', data);
        cachedSessions = data.sessions; // 更新缓存
        if (activeWorkspace === 'project') {
            // [核心修复] 将 activeWorkspace 传递给 renderProjectTree
            renderProjectTree(data.sessions, projectNavigatorTree, activeWorkspace);
        } else {
            updateSessionList(data.sessions, activeSessionId);
        }
    });

    socket.on('agent_thinking_state_changed', (data) => {
        const { agent_id, is_thinking } = data;

        // 1. 仅控制悬浮停止按钮的显示
        const stopBtn = document.getElementById('stop-generation-button');
        if (stopBtn) {
            stopBtn.style.display = is_thinking ? 'flex' : 'none';
        }

        // 2. 更新特定 Agent 的思考指示器
        if (agent_id === 'ALL') {
            document.querySelectorAll('.thinking-indicator').forEach(el => el.classList.remove('thinking'));
        } else {
            const indicator = document.getElementById(`thinking-indicator-${agent_id}`);
            if (indicator) {
                indicator.classList.toggle('thinking', is_thinking);
            }
        }

        // 3. 提示音逻辑
        if (!is_thinking) {
            const sound = document.getElementById('llm_response_sound');
            if (sound) {
                sound.play().catch(e => console.error("LLM response sound playback failed:", e));
            }
        }
    });


    socket.on('summarization_state_changed', (data) => {
        const indicator = document.getElementById('background-task-indicator');
        if (indicator) {
            indicator.style.display = data.is_summarizing ? 'block' : 'none';
        }
    });

    // =================================================================
    //                 EVENT LISTENER INITIALIZATION (ONCE)
    // =================================================================

    function initializeEventListeners() {
        console.log("Initializing event listeners using a unified delegation model...");
        document.body.addEventListener('click', unlockAudio, { once: true });

        const externalProjectsModal = document.getElementById('external-projects-modal-overlay');

        let currentContextMenuTarget = null; // 这个变量现在只服务于右键菜单
        projectNavigatorTree.addEventListener('dragstart', (e) => {
            const node = e.target.closest('.tree-node.session');
            if (node) {
                e.dataTransfer.setData('text/plain', node.dataset.path);
                e.dataTransfer.effectAllowed = 'move';
                node.classList.add('dragging'); // 用于视觉反馈
            }
        });

        projectNavigatorTree.addEventListener('dragend', (e) => {
            const node = e.target.closest('.tree-node.session');
            if (node) {
                node.classList.remove('dragging');
            }
        });

        projectNavigatorTree.addEventListener('dragover', (e) => {
            e.preventDefault(); // 必须阻止默认行为才能触发 drop
            e.dataTransfer.dropEffect = 'move';
        });

        projectNavigatorTree.addEventListener('dragenter', (e) => {
            const folder = e.target.closest('.tree-node.folder');
            if (folder) {
                folder.classList.add('drop-target');
            }
        });

        projectNavigatorTree.addEventListener('dragleave', (e) => {
            const folder = e.target.closest('.tree-node.folder');
            if (folder) {
                folder.classList.remove('drop-target');
            }
        });

        projectNavigatorTree.addEventListener('drop', (e) => {
            e.preventDefault();
            const targetFolder = e.target.closest('.tree-node.folder');
            if (targetFolder) {
                targetFolder.classList.remove('drop-target');
                const sourcePath = e.dataTransfer.getData('text/plain');
                const destPath = targetFolder.dataset.path;

                if (sourcePath && destPath && !sourcePath.startsWith(destPath)) {
                    console.log(`Moving ${sourcePath} -> ${destPath}`);
                    socket.emit('move_node', { source_path: sourcePath, dest_path: destPath });
                }
            }
        });

        // --- 统一的 Click 事件委托 ---
        document.body.addEventListener('click', (e) => {
            const target = e.target;
            const closest = (selector) => target.closest(selector);

            // 1. 首先处理菜单关闭逻辑
            // 如果点击的不是菜单项本身，则关闭所有上下文菜单
            if (!closest('#message-context-menu') && !closest('#project-navigator-context-menu')) {
                const msgCtxMenu = document.getElementById('message-context-menu');
                const projCtxMenu = document.getElementById('project-navigator-context-menu');
                if (msgCtxMenu) msgCtxMenu.style.display = 'none';
                if (projCtxMenu) projCtxMenu.style.display = 'none';
            }

            window.addEventListener('beforeunload', (e) => {
                const editorView = document.getElementById('md-editor-view');
                const editorTextarea = document.getElementById('md-editor-textarea');

                // 检查编辑器是否可见，并且是否有未保存的更改
                if (editorView.style.display === 'flex' && activeEditorState.isDirty) {
                    const path = editorView.dataset.path;
                    const content = editorTextarea.value;

                    // 使用 navigator.sendBeacon 发送一个可靠的、异步的、非阻塞的请求
                    // 这是在页面关闭时发送数据的标准方法
                    const data = JSON.stringify({ path, content });
                    const blob = new Blob([data], { type: 'application/json' });

                    // 我们需要一个专门的HTTP端点来接收这个请求
                    navigator.sendBeacon('/api/save_summary_on_exit', blob);

                    console.log(`[Beacon] Sent final save request for ${path} on exit.`);
                }
            });

            // [核心修复] 我们将这个最关键、最容易出错的逻辑放在最前面处理。
            // 并且不再依赖于动态绑定，而是依赖于点击时检查当前的工作空间状态。
            if (closest('#confirm-workflow-selection-btn')) {
                console.log("%c[PROBE] Workflow modal 'Confirm' button clicked.", "color: #ff00ff; font-weight: bold;");

                const selectedItem = workflowListContainer.querySelector('.workflow-item.selected');
                if (!selectedItem) return;

                const workflowId = selectedItem.dataset.workflowId;

                // 通过检查一个临时存储在模态框上的数据来决定发送哪个事件
                const modal = document.getElementById('workflow-modal-overlay');
                const projectPath = modal.dataset.projectPath;

                if (projectPath) {
                    // 如果存在 projectPath，说明这是为 project 模式打开的
                    console.log(`%c[PROBE] Executing PROJECT context action. Path: ${projectPath}`, "color: #00aaff;");
                    socket.emit('create_session_in_path', { path: projectPath, workflow_id: workflowId });
                } else {
                    // 否则，就是为 roleplay 模式打开的
                    console.log("%c[PROBE] Executing ROLEPLAY context action.", "color: #ff9500;");
                    socket.emit('new_session', { workflow_id: workflowId });
                }

                // 清理并关闭模态框
                modal.style.display = 'none';
                delete modal.dataset.projectPath; // 清除上下文信息
                document.getElementById('confirm-workflow-selection-btn').disabled = true;

                return; // 处理完毕，终止事件流
            }

            // 2. 按优先级处理UI交互，每个处理后都应尽早返回
            const tabButton = closest('.tab-button');
            if (tabButton) {
                switchWorkspace(tabButton.dataset.workspace);
                return;
            }
            const treeNodeArrow = closest('.tree-node-arrow');
            if (treeNodeArrow) {
                const nodeEl = treeNodeArrow.closest('.tree-node');
                if (nodeEl && nodeEl.dataset.type === 'folder') {
                    // 这是点击“左边”的行为：展开/折叠
                    uiState.toggleFolder(activeWorkspace, nodeEl.dataset.path);
                    nodeEl.classList.toggle('collapsed');
                    const childrenContainer = nodeEl.nextElementSibling;
                    if (childrenContainer && childrenContainer.classList.contains('tree-children')) {
                        childrenContainer.classList.toggle('collapsed');
                    }
                }
                return; // 只处理箭头点击，然后返回
            }
            const treeNodeLabel = closest('.tree-node-label');
            if (treeNodeLabel) {
                const nodeEl = treeNodeLabel.closest('.tree-node');
                const path = nodeEl.dataset.path;
                const type = nodeEl.dataset.type;

                // 切换节点前，如果编辑器是脏的，强制保存
                if (activeEditorState && activeEditorState.path && (activeEditorState.files.summary.isDirty || activeEditorState.files.manifest.isDirty)) {
                    forceSaveCurrentEditor();
                }

                activeNodePath = path;
                renderNavigatorAndApplyHighlight();

                if (type === 'session') {
                    socket.emit('load_session', { path: path });
                } else if (type === 'folder') {
                    // 重置编辑器状态并根据当前 Tab 加载
                    activeEditorState = getInitialEditorState();
                    activeEditorState.path = path;
                    activeEditorState.activeTab = document.querySelector('.editor-tab.active')?.dataset.tab || 'summary';

                    socket.emit('open_project_document', {
                        path: path,
                        file_type: activeEditorState.activeTab
                    });
                }
                return;
            }


            if (closest('#save-summary-button')) {
                const editorView = document.getElementById('md-editor-view');
                const path = editorView.dataset.path;
                const content = document.getElementById('md-editor-textarea').value;
                const fileType = activeEditorState.activeTab || 'summary';
                const saveStatus = document.getElementById('md-save-status');
                saveStatus.textContent = `Saving ${fileType}...`;
                socket.emit('save_project_document', { path, content, file_type: fileType });
                return;
            }

            if (closest('#delete-manifest-button')) {
                const path = activeEditorState.path;
                if (path && confirm(`Are you sure you want to PERMANENTLY delete the manifest for ${path}?`)) {
                    socket.emit('delete_project_file', { path: path, file_type: 'manifest' });
                }
                return;
            }

            if (closest('#new-project-button')) {
                const projectName = prompt("Enter new project name:");
                if (projectName && projectName.trim()) {
                    socket.emit('create_project', { name: projectName.trim() });
                }
                return;
            }

            if (closest('#cancel-edit-button')) {
                exitEditMode();
                return; // 处理完就结束，不往下走了
            }

            if (closest('#send-button')) {
                const inputBox = document.getElementById('input-box');
                if (editState.isEditing) {
                    if (inputBox && inputBox.value.trim() && editState.targetIndex !== null) {
                        socket.emit('edit_message', { index: editState.targetIndex, new_content: inputBox.value.trim() });
                    }
                    exitEditMode();
                } else {
                    const text = inputBox.value.trim();
                    if (text || pendingAttachments.length > 0) {
                        console.log(`[Client] Preparing to send ${pendingAttachments.length} images...`);
                        // 异步处理图片转换
                        Promise.all(pendingAttachments.map(fileToBase64)).then(images => {
                            socket.emit('user_text_input', { text, images });
                            // 立即清理，防止重复发送
                            inputBox.value = '';
                            pendingAttachments = [];
                            renderAttachments();
                        }).catch(err => {
                            console.error("[Client] Image processing failed:", err);
                            showToast("图片处理失败，请重试。", true);
                        });
                    }
                }
                return;
            }

            if (closest('#open-random-settings-btn')) {
                const modal = document.getElementById('random-settings-modal-overlay');
                if (modal) {
                    modal.style.display = 'flex';
                    // 渲染 Modal 内部的 Base Weights 滑块
                    const container = document.getElementById('random-agent-weights-container');
                    const activeAgentIds = cachedCurrentSession?.metadata?.active_agent_ids || [];
                    const baseWeights = cachedCurrentSession?.settings?.random_weights || {};
                    
                    container.innerHTML = '';
                    activeAgentIds.forEach(aid => {
                        const agent = agentLookupMap[aid];
                        const weight = baseWeights[aid] !== undefined ? baseWeights[aid] : 1.0;
                        const item = document.createElement('div');
                        item.className = 'setting-item';
                        item.innerHTML = `
                            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                                <label style="font-size: 13px;">${agent ? agent.name : aid}</label>
                                <span class="weight-val" style="font-weight: bold; color: var(--accent-color);">${weight.toFixed(1)}</span>
                            </div>
                            <input type="range" min="0" max="1" step="0.1" value="${weight}" class="settings-slider base-weight-slider" data-agent-id="${aid}">
                        `;
                        container.appendChild(item);
                    });
                }
                return;
            }

            if (closest('#trigger-random-reply-btn')) {
                console.log("[Action] Triggering random speaker reply...");
                socket.emit('execute_random_speaker', { session_id: activeSessionId });
                return;
            }

            if (closest('#close-random-modal-btn')) {
                document.getElementById('random-settings-modal-overlay').style.display = 'none';
                return;
            }

            if (closest('#add-agent-button')) {
                console.log("%c[PROBE] 'Add Agent' button clicked.", "color: #34c759; font-weight: bold;");
                openAddAgentModal();
                return;
            }

            if (closest('.remove-agent-btn')) {
                const agentId = closest('.remove-agent-btn').dataset.agentId;
                if (agentId && confirm(`Remove agent ${agentId} from this session?`)) {
                    socket.emit('remove_agent_from_session', { agent_id: agentId });
                }
                return;
            }

            if (closest('#close-add-agent-modal-btn')) {
                document.getElementById('add-agent-modal-overlay').style.display = 'none';
                return;
            }

            const agentItem = closest('#agent-selection-list .workflow-item');
            if (agentItem) {
                const currentSelected = document.querySelector('#agent-selection-list .selected');
                if (currentSelected) currentSelected.classList.remove('selected');
                agentItem.classList.add('selected');
                document.getElementById('confirm-agent-selection-btn').disabled = false;
                return;
            }

            if (closest('#confirm-agent-selection-btn')) {
                const selectedItem = document.querySelector('#agent-selection-list .selected');
                if (selectedItem) {
                    const agentId = selectedItem.dataset.agentId;
                    socket.emit('add_agent_to_session', { agent_id: agentId });
                    document.getElementById('add-agent-modal-overlay').style.display = 'none';
                }
                return;
            }

            if (closest('#reader-control-button')) {
                const button = closest('#reader-control-button');
                const state = button.dataset.state;
                if (state === 'IDLE' && readerInputBox && readerInputBox.value.trim()) { socket.emit('start_reading', { text: readerInputBox.value.trim() }); }
                else if (state === 'PLAYING') { socket.emit('pause_reading'); }
                else if (state === 'PAUSED') { socket.emit('resume_reading'); }
                return;
            }

            if (closest('#reader-stop-button')) {
                socket.emit('stop_reading');
                readerDisplayArea.style.display = 'none';
                readerDisplayArea.innerHTML = '';
                readerInputBox.style.display = 'block';
                return;
            }

            if (closest('#new-session-button')) {
                console.log("%c[PROBE] Roleplay '+' button clicked.", "color: #ff9500; font-weight: bold;");
                const modal = document.getElementById('workflow-modal-overlay');
                delete modal.dataset.projectPath; // 确保没有 project 上下文
                socket.emit('request_workflow_list');
                return;
            }

            if (closest('#session-list li')) {
                socket.emit('load_session', { 'session_id': closest('#session-list li').dataset.sessionId });
                return;
            }

            if (closest('#delete-session-button')) {
                if (activeSessionId && confirm('Are you sure?')) {
                    // 对于 roleplay 模式，我们没有 path，所以只传 id
                    const payload = activeWorkspace === 'project'
                        ? { session_id: activeSessionId, path: cachedCurrentSession.path }
                        : { session_id: activeSessionId };
                    socket.emit('delete_session', payload);
                }
                return;
            }

            if (closest('#force-summarize-button')) {
                if (confirm('This will summarize the entire conversation history and prune the context. Continue?')) {
                    socket.emit('force_summarize');
                }
                return;
            }

            if (closest('#restart-button')) {
                if (confirm('Are you sure?')) {
                    socket.emit('restart_main_service');
                }
                return;
            }

            if (closest('.request-reply-btn')) {
                socket.emit('request_specific_reply', { agent_id: closest('.request-reply-btn').dataset.agentId });
                return;
            }

            if (closest('#reader-display-area span[id^="frag-"]')) {
                socket.emit('seek_to_segment', { segment_id: closest('span[id^="frag-"]').id });
                return;
            }

            if (closest('#stop-generation-button')) {
                console.log("[UI] Requesting to stop generation...");
                socket.emit('interrupt_chat', { session_id: activeSessionId });
                return;
            }

            // --- 右键菜单项的点击处理 ---
            const messageContextItem = closest('#message-context-menu li');
            if (messageContextItem) {
                handleMessageContextMenuClick(messageContextItem, currentContextMenuTarget);
                document.getElementById('message-context-menu').style.display = 'none';
                return;
            }

            const projectContextItem = closest('#project-navigator-context-menu li');
            if (projectContextItem) {
                handleProjectContextMenuClick(projectContextItem, currentContextMenuTarget);
                document.getElementById('project-navigator-context-menu').style.display = 'none';
                return;
            }

            const sessionContextItem = closest('#session-context-menu li');
            if (sessionContextItem) {
                handleSessionContextMenuClick(sessionContextItem, currentContextMenuTarget);
                document.getElementById('session-context-menu').style.display = 'none';
                return;
            }

            // --- 全局设置面板的开关 ---
            if (closest('#open-settings-panel-btn')) {
                document.getElementById('global-settings-panel').classList.add('visible');
                return;
            }
            if (closest('#close-settings-panel-btn')) {
                document.getElementById('global-settings-panel').classList.remove('visible');
                return;
            }

            // --- 工作流模态框的开关 ---
            if (closest('#close-workflow-modal-btn')) {
                document.getElementById('workflow-modal-overlay').style.display = 'none';
                return;
            }
            const workflowItem = closest('.workflow-item');
            if (workflowItem) {
                const currentSelected = workflowListContainer.querySelector('.selected');
                if (currentSelected) currentSelected.classList.remove('selected');
                workflowItem.classList.add('selected');
                document.getElementById('confirm-workflow-selection-btn').disabled = false;
                return;
            }


            if (closest('#manage-external-projects-btn')) {
                if (externalProjectsModal) {
                    renderExternalProjectsList(cachedGlobalSettings?.external_project_roots || []);
                    externalProjectsModal.style.display = 'flex';
                }
                return;
            }
            if (closest('#close-external-projects-modal-btn')) {
                if (externalProjectsModal) externalProjectsModal.style.display = 'none';
                return;
            }
            if (closest('#add-external-project-btn')) {
                const path = prompt("Enter the full, absolute path to the project folder:");
                if (path && path.trim()) {
                    socket.emit('add_external_project', { path: path.trim() });
                }
                return;
            }
            const removeExtBtn = closest('.remove-external-project-btn');
            if (removeExtBtn) {
                const pathToRemove = removeExtBtn.dataset.path;
                console.log("[JS] Clicking remove for external path:", pathToRemove);
                if (pathToRemove && confirm(`Unmount this project?\n${pathToRemove}`)) {
                    socket.emit('remove_external_project', { path: pathToRemove });
                }
                return;
            }


            const tab = e.target.closest('.editor-tab');
            if (tab) {
                switchEditorTab(tab.dataset.tab);
                return;
            }

            // 总结并剪枝按钮监听 (PRN)
            if (e.target.closest('#prune-context-btn')) {
                if (activeSessionId && confirm('Summarize and prune context now?')) {
                    socket.emit('force_summarize');
                }
                return;
            }

            // 清理上下文按钮监听 (CLR)
            if (e.target.closest('#clear-context-btn')) {
                if (activeSessionId && confirm('Clear AI memory and start fresh?')) {
                    socket.emit('clear_context');
                }
                return;
            }

            // 注入按钮监听
            if (e.target.closest('#inject-context-btn')) {
                if (activeSessionId) {
                    showToast("Injecting context from manifest...");
                    socket.emit('inject_context_from_manifest', { session_id: activeSessionId });
                } else {
                    showToast("No active session to inject context into.", true);
                }
                return;
            }
        });

        // --- 统一的 ContextMenu 事件委托 ---
        document.body.addEventListener('contextmenu', (e) => {
            const messageEl = e.target.closest('.message');
            const treeNode = e.target.closest('.tree-node');
            const sessionListItem = e.target.closest('#session-list li');

            const msgCtxMenu = document.getElementById('message-context-menu');
            const projCtxMenu = document.getElementById('project-navigator-context-menu');
            const sessionCtxMenu = document.getElementById('session-context-menu');

            // [核心修复] 无论发生什么，首先隐藏所有菜单。这是重置。
            if (msgCtxMenu) msgCtxMenu.style.display = 'none';
            if (projCtxMenu) projCtxMenu.style.display = 'none';
            if (sessionCtxMenu) sessionCtxMenu.style.display = 'none';

            // 辅助函数，用于定位和显示菜单。它必须被调用。
            const showMenu = (menu, event) => {
                menu.style.top = `${event.clientY}px`;
                menu.style.left = `${event.clientX}px`;
                menu.style.display = 'block';
            };

            if (messageEl) {
                e.preventDefault();
                currentContextMenuTarget = messageEl;
                const pinMenuItem = document.getElementById('context-menu-pin');
                pinMenuItem.textContent = messageEl.classList.contains('pinned') ? 'Unpin Message' : 'Pin Message';
                showMenu(msgCtxMenu, e);
            } else if (treeNode) {
                e.preventDefault();
                currentContextMenuTarget = treeNode;
                const type = treeNode.dataset.type;
                projCtxMenu.querySelector('#context-menu-new-folder').style.display = (type === 'folder') ? 'block' : 'none';
                projCtxMenu.querySelector('#context-menu-new-session').style.display = (type === 'folder') ? 'block' : 'none';
                showMenu(projCtxMenu, e);
            } else if (sessionListItem) {
                e.preventDefault();
                currentContextMenuTarget = sessionListItem;
                showMenu(sessionCtxMenu, e); // 为 Roleplay 列表项调用
            }
        });

        // 将菜单点击逻辑提取到辅助函数中
        function handleMessageContextMenuClick(item, target) {
            if (!target) return;
            const messageIndex = parseInt(target.dataset.index, 10);
            const isPinned = target.classList.contains('pinned');

            switch (item.id) {
                case 'context-menu-copy-all':
                    const msgData = cachedCurrentSession?.chat_history[messageIndex];
                    if (msgData && msgData.content) {
                        navigator.clipboard.writeText(msgData.content).then(() => {
                            showToast('Message copied to clipboard');
                        });
                    }
                    break;
                case 'context-menu-pin':
                    if (isPinned) { socket.emit('unpin_message', { index: messageIndex }); }
                    else { socket.emit('pin_message', { index: messageIndex }); }
                    break;
                case 'context-menu-delete':
                    if (confirm(`Are you sure?`)) { socket.emit('delete_message', { index: messageIndex }); }
                    break;
                case 'context-menu-edit':
                    // 1. 从缓存的会话数据中找到原始消息对象
                    const messageToEdit = cachedCurrentSession?.chat_history[messageIndex];
                    if (messageToEdit && messageToEdit.content) {
                        // 2. 使用原始的、未经渲染的 Markdown 内容来进入编辑模式
                        enterEditMode(messageIndex, messageToEdit.content);
                    } else {
                        showToast("Could not find original message content to edit.", true);
                    }
                    break;
                case 'context-menu-read-aloud':
                    // 实现右键朗读功能。
                    // 找到消息内容元素，获取其纯文本，然后通过 socket 发送给后端处理。
                    const contentEl = target.querySelector('.message-content');
                    if (contentEl && contentEl.textContent) {
                        socket.emit('read_aloud_request', { text: contentEl.textContent });
                    }
                    break;
            }
        }

        function handleProjectContextMenuClick(item, target) {
            if (!target) return;
            const path = target.dataset.path;
            const type = target.dataset.type;

            switch (item.id) {
                case 'context-menu-new-folder':
                    if (type === 'folder') {
                        const folderName = prompt("Enter new folder name:");
                        if (folderName && folderName.trim()) {
                            socket.emit('create_folder', { path: path, name: folderName.trim() });
                        }
                    }
                    break;
                case 'context-menu-new-session':
                    if (type === 'folder') {
                        openWorkflowModalForProject(path);
                    }
                    break;
                case 'context-menu-rename-node':
                    const currentName = target.querySelector('span').textContent;
                    const newName = prompt("Enter new name:", currentName);
                    if (newName && newName.trim() && newName !== currentName) {
                        socket.emit('rename_node', { path: path, new_name: newName.trim() });
                    }
                    break;
                case 'context-menu-delete-node':
                    if (confirm(`Are you sure you want to move "${path}" to the recycle bin?`)) {
                        socket.emit('delete_node', { path: path });
                    }
                    break;
            }
        }

        function handleSessionContextMenuClick(item, target) {
            if (!target) return;
            const sessionId = target.dataset.sessionId;

            switch (item.id) {
                case 'context-menu-rename-session':
                    const currentTitle = target.textContent;
                    const newTitle = prompt("Enter new session title:", currentTitle);
                    if (newTitle && newTitle.trim() && newTitle !== currentTitle) {
                        // 我们复用 rename_node 事件，但只提供 session_id
                        socket.emit('rename_node', { session_id: sessionId, new_name: newTitle.trim() });
                    }
                    break;
                case 'context-menu-delete-session':
                    if (confirm(`Are you sure?`)) {
                        // 复用已有的 delete_session 事件
                        socket.emit('delete_session', { session_id: sessionId });
                    }
                    break;
            }
        }

        function openWorkflowModalForProject(targetPath) {
            console.log(`%c[PROBE] openWorkflowModalForProject called for path: ${targetPath}`, "color: #00aaff;");

            // 1. 为模态框打上“上下文标记”
            const modal = document.getElementById('workflow-modal-overlay');
            modal.dataset.projectPath = targetPath;

            // 2. 请求 workflow 列表，这将自动显示模态框
            socket.emit('request_workflow_list');
        }

        // --- 统一的 Input/Change/Keydown 监听器 (保持不变) ---
        document.body.addEventListener('input', (e) => {
            const target = e.target;
            if (target.type !== 'range') return;

            // 处理动态推理 Slider 的数值显示
            if (target.classList.contains('reasoning-slider')) {
                const display = target.parentElement.querySelector('.slider-value-display');
                if (display) {
                    display.textContent = (target.value == -1) ? "DYNAMIC" : target.value;
                }
                return;
            }

            const valueDisplay = target.parentElement?.querySelector('span[id$="-value"]');
            if (valueDisplay) {
                if (target.id.includes('volume')) {
                    valueDisplay.textContent = Math.round(target.value * 100) + '%';
                } else if (target.id.includes('rate')) {
                    valueDisplay.textContent = parseFloat(target.value).toFixed(2) + 'x';
                } else {
                    valueDisplay.textContent = target.value;
                }
            }
            const synthesisValueDisplay = target.nextElementSibling;
            if (synthesisValueDisplay && synthesisValueDisplay.classList.contains('synthesis-speed-value')) {
                synthesisValueDisplay.textContent = parseFloat(target.value).toFixed(2);
            }

            // 处理 Random Speaker 的衰减系数和基础权重调节
            if (target.id === 'random-decay-slider') {
                const val = parseFloat(target.value);
                document.getElementById('random-decay-value').textContent = val.toFixed(1);
                socket.emit('update_session_settings', { 
                    session_id: activeSessionId, 
                    updates: { 'random_decay': val } 
                });
            }
            if (target.classList.contains('base-weight-slider')) {
                const aid = target.dataset.agentId;
                const val = parseFloat(target.value);
                target.parentElement.querySelector('.weight-val').textContent = val.toFixed(1);
                
                const currentWeights = cachedCurrentSession?.settings?.random_weights || {};
                currentWeights[aid] = val;
                socket.emit('update_session_settings', { 
                    session_id: activeSessionId, 
                    updates: { 'random_weights': currentWeights } 
                });
            }
        });

        document.body.addEventListener('change', (e) => {
            const target = e.target;
            const path = target.dataset.path;

            if (target.closest('#global-settings-panel')) {
                let key, value;

                // 优先处理带有 data-path 的动态推理控件
                if (target.dataset.path) {
                    key = target.dataset.path;
                    value = (target.type === 'range') ? parseInt(target.value, 10) : target.value;
                }
                // 处理原有的硬编码 ID 控件
                else if (target.id === 'panel-global-model-override-toggle') {
                    key = 'global_llm_override.enabled';
                    value = target.checked;
                    document.getElementById('panel-global-model-select').disabled = !value;
                } else if (target.id === 'panel-global-model-select') {
                    key = 'global_llm_override.model';
                    value = target.value;
                } else if (target.id === 'panel-stt-model-select') {
                    key = 'audio.stt_model';
                    value = target.value;
                } else if (target.id === 'panel-tts-model-select') {
                    key = 'audio.tts_model';
                    value = target.value;
                } else if (target.id === 'panel-audio-volume-slider') {

                    key = 'audio.global_volume';
                    value = parseFloat(target.value);
                } else if (target.id === 'panel-audio-playback-rate-slider') {
                    key = 'audio.global_playback_rate';
                    value = parseFloat(target.value);
                } else if (target.classList.contains('synthesis-speed-slider')) {
                    key = `audio.synthesis_speeds.${target.dataset.lang}`;
                    value = parseFloat(target.value);
                }

                if (key) {
                    console.log(`[UI] Emitting global setting update: ${key} -> ${value}`);
                    socket.emit('update_global_settings', { key, value });
                }
            }
            else if (target.closest('#session-settings-container')) {
                let updates = {};
                if (path === 'title') {
                    updates[path] = target.value;
                } else if (path === 'active_agent_ids' && target.type === 'checkbox') {
                    const agentChecklistContainer = document.getElementById('agent-checklist');
                    if (agentChecklistContainer) {
                        updates[path] = Array.from(agentChecklistContainer.querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value);
                    }
                } else if (path) {
                    if (target.type === 'checkbox') {
                        updates[path] = target.checked;
                    } else if (target.type === 'range') {
                        updates[path] = parseInt(target.value, 10);
                    } else {
                        updates[path] = target.value;
                    }
                }
                if (Object.keys(updates).length > 0) {
                    socket.emit('update_session_settings', { session_id: activeSessionId, updates });
                    showToast('Session setting updated.');
                }
            }
            else if (target.id === 'auto-reply-toggle') { socket.emit('toggle_auto_reply', { enabled: target.checked }); }
            else if (target.id === 'interaction-mode-toggle') { socket.emit('toggle_interaction_mode', { enabled: target.checked }); }
        });

        const inputBox = document.getElementById('input-box');
        if (inputBox) {
            inputBox.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    document.getElementById('send-button').click();
                }
            });
        }

        inputBox.addEventListener('paste', (e) => {
            const items = (e.clipboardData || e.originalEvent.clipboardData).items;
            for (const item of items) {
                if (item.type.indexOf('image') !== -1) {
                    const file = item.getAsFile();
                    pendingAttachments.push(file);
                    renderAttachments();
                }
            }
        });

        attachmentRail.addEventListener('click', (e) => {
            if (e.target.classList.contains('remove-btn')) {
                const index = parseInt(e.target.dataset.index);
                pendingAttachments.splice(index, 1);
                renderAttachments();
            }
        });


        const leftPane = document.getElementById('left-pane-slot');
        const resizer = document.getElementById('left-pane-resizer');
        if (resizer && leftPane) {
            const onMouseDown = (e) => {
                e.preventDefault();
                const startX = e.clientX;
                const startWidth = leftPane.offsetWidth;

                const onMouseMove = (moveEvent) => {
                    const newWidth = startWidth + (moveEvent.clientX - startX);
                    const clampedWidth = Math.max(200, Math.min(newWidth, 600));
                    document.documentElement.style.setProperty('--left-pane-width', `${clampedWidth}px`);
                };

                const onMouseUp = () => {
                    document.removeEventListener('mousemove', onMouseMove);
                    document.removeEventListener('mouseup', onMouseUp);
                };

                document.addEventListener('mousemove', onMouseMove);
                document.addEventListener('mouseup', onMouseUp);
            };
            resizer.addEventListener('mousedown', onMouseDown);
        }
    }

    // --- 启动 ---
    isDOMLoaded = true;
    console.log('[DOMContentLoaded] DOM is fully loaded.');
    initializeEventListeners();

    applyStateChanges(
        { /* prev state is empty */ },
        {
            workspace: activeWorkspace,
            sessions: cachedSessions,
            currentSession: cachedCurrentSession,
            initialStates: cachedInitialStates,
            globalSettings: cachedGlobalSettings,
            isInitialStateReceived: isInitialStateReceived
        }
    );
});