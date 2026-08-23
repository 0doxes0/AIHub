// src/web/static/js/app.js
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
    let cachedApplyBackups = [];
    let debouncedSave = null;

    // --- 控制标志 ---
    let isDOMLoaded = false;
    let isInitialStateReceived = false;

    // 存放 File 对象
    let pendingAttachments = [];

    // Log Inspiration: 用于暂存右键时捕获的文本选区信息
    let lastCapturedSelection = null; // { selectedText, firstMsgIndex, lastMsgIndex }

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
                // console.error("Failed to save UI state:", e);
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
    window.showToast = showToast;

    function switchWorkspace(targetWorkspace) {
        if (activeWorkspace === targetWorkspace) return;

        // 只做一件事：告诉后端我们要切换了。
        // 后端会返回一个 force_sync_state 事件，由那个事件的处理器来完成所有UI更新。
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


            if (activeNodePath && Utils.normalizePath(node.path) === Utils.normalizePath(activeNodePath)) {
                nodeEl.classList.add('selected');
            }

            const hasChildren = node.children && node.children.length > 0;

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
                nodeEl.dataset.id = node.id;
                nodeEl.draggable = true;

                // Signal Rail: 左侧颜色竖条
                const railEl = document.createElement('div');
                railEl.classList.add('session-rail');
                nodeEl.appendChild(railEl);

                // 有子节点 → 箭头；无子节点 → 不占位（rail 已是左侧锚点）
                if (hasChildren) {
                    nodeEl.classList.toggle('collapsed', !expandedFolders.has(node.path));
                    const arrowEl = document.createElement('div');
                    arrowEl.classList.add('tree-node-arrow');
                    nodeEl.appendChild(arrowEl);
                }

                // 标签
                const nameEl = document.createElement('span');
                nameEl.classList.add('tree-node-label');
                nameEl.textContent = node.name;
                nodeEl.appendChild(nameEl);

                // 右侧信息区（badge 由 refreshSessionBadges 动态填充）
                const metaEl = document.createElement('span');
                metaEl.classList.add('node-meta');
                nodeEl.appendChild(metaEl);

                // 运行中的 session 加 active class（光带动画）
                if (runningSessions.has(node.id)) {
                    nodeEl.classList.add('active');
                }
            }

            container.appendChild(nodeEl);

            if (hasChildren) {
                const childrenContainer = document.createElement('div');
                childrenContainer.classList.add('tree-children');
                childrenContainer.classList.toggle('collapsed', !expandedFolders.has(node.path));
                container.appendChild(childrenContainer);
                renderProjectTree(node.children, childrenContainer, workspace, currentSession);
            }
        });
        refreshSessionBadges();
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
        refreshSessionBadges();
    }

    // ── 后台 session 事件路由与未读跟踪（Step 0 并行化）──
    // 后端所有 session 相关事件都携带 session_id。属于非当前 session 的事件
    // 不渲染到当前画面，而是以未读徽章反映在导航列表上。
    // 无 session_id 的事件（旧路径 / 如 kill ALL 的全局事件）视为前台，照常渲染。
    function isForegroundEvent(sessionId) {
        if (!sessionId) return true;
        return activeSessionId === sessionId;
    }

    const sessionUnreadCounts = {};

    // 有在途任务（LLM 调用或工具执行）的 session 集合。
    // 真相来自后端：session_activity_changed 实时事件 + force_sync_state 的 active_session_ids 重建。
    const runningSessions = new Set();

    // 生成控制按钮组（stop + pause）只对"当前显示的 session 有在途任务"负责——
    // 切 session 时按 runningSessions 重新推导，而不是依赖被 session 过滤挡掉的 thinking 事件
    function updateStopButtonVisibility() {
        const controls = document.getElementById('generation-controls');
        if (controls) {
            controls.style.display = runningSessions.has(activeSessionId) ? 'flex' : 'none';
        }
    }

    function bumpSessionUnread(sessionId) {
        if (!sessionId) return;
        sessionUnreadCounts[sessionId] = (sessionUnreadCounts[sessionId] || 0) + 1;
        refreshSessionBadges();
    }

    function clearSessionUnread(sessionId) {
        if (sessionId && sessionUnreadCounts[sessionId]) {
            delete sessionUnreadCounts[sessionId];
            refreshSessionBadges();
        }
    }

    // 两种导航 DOM：roleplay 列表 li[data-session-id]，project 树 .tree-node.session[data-id]
    // 每个节点渲染两种状态：运行中脉冲点（复用 tool-status-dot 的脉冲样式）+ 未读计数徽章
    function refreshSessionBadges() {
        document.querySelectorAll('#session-list li[data-session-id], .tree-node.session[data-id]').forEach(el => {
            const sid = el.dataset.sessionId || el.dataset.id;
            const isRunning = runningSessions.has(sid);

            // project 树的 session 节点：切换 active class 驱动光带动画
            if (el.classList.contains('tree-node')) {
                el.classList.toggle('active', isRunning);
            }

            // badge 容器：session 节点用 .node-meta，roleplay 列表用自身
            const metaContainer = el.querySelector(':scope > .node-meta') || el;

            let dot = metaContainer.querySelector(':scope > .session-running-dot');
            if (isRunning) {
                if (!dot) {
                    dot = document.createElement('span');
                    dot.className = 'tool-status-dot dot-running session-running-dot';
                    metaContainer.appendChild(dot);
                }
            } else if (dot) {
                dot.remove();
            }

            const count = sessionUnreadCounts[sid];
            let badge = metaContainer.querySelector(':scope > .unread-badge');
            if (count) {
                if (!badge) {
                    badge = document.createElement('span');
                    badge.className = 'unread-badge';
                    metaContainer.appendChild(badge);
                }
                badge.textContent = count > 99 ? '99+' : String(count);
            } else if (badge) {
                badge.remove();
            }
        });
    }

    // 追踪当前正在进行的异步渲染任务，用于切换对话时取消
    let _pendingRenderTaskId = null;
    const _cancelRenderTask = () => {
        if (_pendingRenderTaskId !== null) {
            if (window.cancelIdleCallback) {
                cancelIdleCallback(_pendingRenderTaskId);
            } else {
                clearTimeout(_pendingRenderTaskId);
            }
            _pendingRenderTaskId = null;
        }
    };

    // 虚拟窗口：DOM 中最多保留约 CHAT_WINDOW_SIZE 条消息。
    // chat_history 仍是完整数据源；窗口通过 start/end 控制当前渲染范围。
    const CHAT_WINDOW_SIZE = 100;
    const CHAT_WINDOW_CHUNK = 40;
    const CHAT_WINDOW_EDGE_PX = 600;

    const _chatWindow = {
        active: false,
        stickToBottom: false,
        history: [],
        start: 0,
        end: -1,
        pinnedIndexIds: new Set(),
        pendingPinnedIds: new Set(),
        lastNonEmptyIdx: -1,
        lastSummarizedIndex: undefined,
    };

    let _chatWindowScrollBound = false;
    let _chatWindowScrollRafPending = false;
    let _chatWindowBottomObserver = null;
    let _chatScrollActionButtonsBound = false;
    let _chatWindowLastScrollTop = null;
    let _chatScrollActionHideTimer = null;

    function _buildMessageDOMNode(message, diffCollapsed) {
        if (!message) return null;

        if (message.type === 'divider') {
            const divider = document.createElement('div');
            divider.className = 'context-clear-line';
            divider.innerHTML = `<span class="line"></span><span class="text">${message.content}</span><span class="line"></span>`;
            return divider;
        }

        return buildMessageElement(message, diffCollapsed);
    }

    function _applyWindowMessageClasses(messageEl, indexId) {
        if (_chatWindow.pinnedIndexIds.has(indexId)) {
            messageEl.classList.add('pinned');
        }
        if (_chatWindow.pendingPinnedIds.has(indexId)) {
            messageEl.classList.add('pending-pin');
        }
    }

    function _renderChatWindowRange(start, end, targetScroll) {
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;

        const fragment = document.createDocumentFragment();
        const maxIndex = _chatWindow.history.length - 1;
        const safeEnd = Math.min(end, maxIndex);
        if (safeEnd >= start) {
            for (let i = start; i <= safeEnd; i++) {
                const msg = _chatWindow.history[i];
                if (!msg) continue;

                const node = _buildMessageDOMNode(msg, i < _chatWindow.lastNonEmptyIdx);
                if (!node) continue;

                if (node.classList && node.classList.contains('message')) {
                    _applyWindowMessageClasses(node, msg.index_id);
                }
                fragment.appendChild(node);

                if (_chatWindow.lastSummarizedIndex !== undefined && msg.index_id !== undefined && msg.index_id === _chatWindow.lastSummarizedIndex) {
                    const divider = document.createElement('div');
                    divider.className = 'summary-divider';
                    divider.innerHTML = '<span class="line"></span><span class="text">Memory Boundary (Summarized)</span><span class="line"></span>';
                    fragment.appendChild(divider);
                }
            }
        }

        chatHistory.innerHTML = '';
        chatHistory.appendChild(fragment);
        _chatWindow.start = start;
        _chatWindow.end = safeEnd;
        _chatWindow.active = true;

        if (targetScroll === 'bottom') {
            _scrollChatWindowToBottom(chatHistory);
        } else if (targetScroll === 'top') {
            chatHistory.scrollTop = 0;
        }

        if (targetScroll === 'top' || targetScroll === 'bottom') {
            _resetChatScrollActionButtons();
        }

        _syncChatWindowBottomObserver(chatHistory);
    }

    function _captureChatWindowAnchor(minIndex = -Infinity, maxIndex = Infinity) {
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return null;

        const containerRect = chatHistory.getBoundingClientRect();
        const nodes = chatHistory.querySelectorAll('.message[data-index]');
        let fallback = null;

        for (const node of nodes) {
            const index = Number(node.dataset.index);
            if (!Number.isFinite(index) || index < minIndex || index > maxIndex) continue;

            const rect = node.getBoundingClientRect();
            if (!fallback) {
                fallback = {
                    index: node.dataset.index,
                    viewportTop: rect.top - containerRect.top,
                };
            }

            if (rect.bottom > containerRect.top) {
                return {
                    index: node.dataset.index,
                    viewportTop: rect.top - containerRect.top,
                };
            }
        }

        return fallback;
    }

    function _restoreChatWindowAnchor(anchor) {
        if (!anchor) return;
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;

        const target = chatHistory.querySelector(`.message[data-index="${anchor.index}"]`);
        if (!target) return;

        const containerRect = chatHistory.getBoundingClientRect();
        const newViewportTop = target.getBoundingClientRect().top - containerRect.top;
        chatHistory.scrollTop += (newViewportTop - anchor.viewportTop);
    }

    function _shiftChatWindowToOlder() {
        if (!_chatWindow.active || _chatWindow.start <= 0) return;

        const newStart = Math.max(0, _chatWindow.start - CHAT_WINDOW_CHUNK);
        if (newStart === _chatWindow.start) return;

        const newEnd = Math.min(_chatWindow.history.length - 1, newStart + CHAT_WINDOW_SIZE - 1);
        // 新窗口保留旧窗口的 [start, newEnd] 交集中的消息，锚点必须出自其中。
        const anchor = _captureChatWindowAnchor(_chatWindow.start, newEnd);
        _renderChatWindowRange(newStart, newEnd, null);
        _restoreChatWindowAnchor(anchor);
    }

    function _shiftChatWindowToNewer() {
        if (!_chatWindow.active || _chatWindow.end >= _chatWindow.history.length - 1) return;

        const newEnd = Math.min(_chatWindow.history.length - 1, _chatWindow.end + CHAT_WINDOW_CHUNK);
        if (newEnd === _chatWindow.end) return;

        const newStart = Math.max(0, newEnd - CHAT_WINDOW_SIZE + 1);
        // 新窗口保留旧窗口的 [newStart, end] 交集，锚点必须仍存在于该范围。
        const anchor = _captureChatWindowAnchor(newStart, _chatWindow.end);
        _renderChatWindowRange(newStart, newEnd, null);
        _restoreChatWindowAnchor(anchor);
    }

    function _onChatWindowScroll() {
        if (_chatWindowScrollRafPending) return;
        _chatWindowScrollRafPending = true;

        requestAnimationFrame(() => {
            _chatWindowScrollRafPending = false;
            const chatHistory = document.getElementById('chat-history');
            if (!chatHistory || !_chatWindow.active) return;

            const distanceFromTop = chatHistory.scrollTop;
            const distanceFromBottom = chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight;

            if (_chatWindowLastScrollTop !== null && Math.abs(distanceFromTop - _chatWindowLastScrollTop) > 2) {
                _scheduleChatScrollActionButton(
                    chatHistory,
                    distanceFromTop < _chatWindowLastScrollTop ? 'up' : 'down'
                );
            }
            _chatWindowLastScrollTop = distanceFromTop;

            const wasStickToBottom = _chatWindow.stickToBottom;
            _chatWindow.stickToBottom = distanceFromBottom < 40;
            if (wasStickToBottom !== _chatWindow.stickToBottom) {
                _syncChatWindowBottomObserver(chatHistory);
            }

            if (typeof streamingMessages !== 'undefined' && Object.keys(streamingMessages).length > 0) return;

            if (distanceFromTop < CHAT_WINDOW_EDGE_PX) {
                _shiftChatWindowToOlder();
            } else if (distanceFromBottom < CHAT_WINDOW_EDGE_PX) {
                _shiftChatWindowToNewer();
            }
        });
    }

    function _scrollChatWindowToBottom(chatHistory) {
        if (!chatHistory) return;
        _chatWindow.stickToBottom = true;
        chatHistory.scrollTop = chatHistory.scrollHeight;

        requestAnimationFrame(() => {
            if (_chatWindow.stickToBottom) {
                chatHistory.scrollTop = chatHistory.scrollHeight;
            }
        });
    }

    function _syncChatWindowBottomObserver(chatHistory) {
        if (_chatWindowBottomObserver) {
            _chatWindowBottomObserver.disconnect();
            _chatWindowBottomObserver = null;
        }

        if (!_chatWindow.active || !_chatWindow.stickToBottom) return;
        if (typeof ResizeObserver === 'undefined') return;

        _chatWindowBottomObserver = new ResizeObserver(() => {
            if (!_chatWindow.stickToBottom) return;
            requestAnimationFrame(() => {
                chatHistory.scrollTop = chatHistory.scrollHeight;
            });
        });

        chatHistory.querySelectorAll('.message').forEach(node => {
            _chatWindowBottomObserver.observe(node);
        });
    }

    function _jumpChatWindowToTop() {
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory || !_chatWindow.active) return;

        _chatWindow.stickToBottom = false;
        const end = Math.min(CHAT_WINDOW_SIZE - 1, _chatWindow.history.length - 1);
        _renderChatWindowRange(0, end, 'top');
    }

    function _jumpChatWindowToBottom() {
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory || !_chatWindow.active) return;

        const start = Math.max(0, _chatWindow.history.length - CHAT_WINDOW_SIZE);
        _renderChatWindowRange(start, _chatWindow.history.length - 1, 'bottom');
    }

    function _clearChatScrollActionTimers() {
        if (_chatScrollActionHideTimer !== null) {
            clearTimeout(_chatScrollActionHideTimer);
            _chatScrollActionHideTimer = null;
        }
    }

    function _hideChatScrollActionButtons() {
        const topButton = document.getElementById('scroll-to-top-button');
        const bottomButton = document.getElementById('scroll-to-bottom-button');
        if (topButton) topButton.classList.remove('visible');
        if (bottomButton) bottomButton.classList.remove('visible');
    }

    function _showChatScrollActionButton(chatHistory, direction) {
        const topButton = document.getElementById('scroll-to-top-button');
        const bottomButton = document.getElementById('scroll-to-bottom-button');
        if (!topButton || !bottomButton) return;

        const distanceFromTop = chatHistory.scrollTop;
        const distanceFromBottom = chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight;

        const showTop = direction === 'up' && distanceFromTop > 40;
        const showBottom = direction === 'down' && distanceFromBottom > 40;

        topButton.classList.toggle('visible', showTop);
        bottomButton.classList.toggle('visible', showBottom);

        if (showTop || showBottom) {
            _chatScrollActionHideTimer = setTimeout(() => {
                _hideChatScrollActionButtons();
                _chatScrollActionHideTimer = null;
            }, 3000);
        }
    }

    function _scheduleChatScrollActionButton(chatHistory, direction) {
        _clearChatScrollActionTimers();
        _showChatScrollActionButton(chatHistory, direction);
    }

    function _resetChatScrollActionButtons() {
        _clearChatScrollActionTimers();
        _hideChatScrollActionButtons();
        _chatWindowLastScrollTop = null;
    }

    function _bindChatScrollActionButtons() {
        if (_chatScrollActionButtonsBound) return;
        _chatScrollActionButtonsBound = true;

        const topButton = document.getElementById('scroll-to-top-button');
        const bottomButton = document.getElementById('scroll-to-bottom-button');
        if (topButton) topButton.addEventListener('click', () => _jumpChatWindowToTop());
        if (bottomButton) bottomButton.addEventListener('click', () => _jumpChatWindowToBottom());
    }

    function _ensureChatWindowScrollHandler() {
        if (_chatWindowScrollBound) return;
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;

        chatHistory.addEventListener('scroll', _onChatWindowScroll, { passive: true });
        _chatWindowScrollBound = true;
    }

    function handleNewMessageForChatWindow(data) {
        const index = data?.index_id;
        if (index === undefined) {
            addMessageToChat(data);
            return;
        }

        const oldLength = _chatWindow.history.length;

        if (!_chatWindow.active || oldLength === 0) {
            if (index >= _chatWindow.history.length) {
                _chatWindow.history.length = index;
            }
            _chatWindow.history[index] = data;
            _chatWindow.end = index;

            const chatHistory = document.getElementById('chat-history');
            addMessageToChat(data);
            if (oldLength === 0 || _chatWindow.stickToBottom) {
                _scrollChatWindowToBottom(chatHistory);
            }
            return;
        }

        if (index >= _chatWindow.history.length) {
            _chatWindow.history.length = index;
        }
        _chatWindow.history[index] = data;
        _chatWindow.lastNonEmptyIdx = Math.max(_chatWindow.lastNonEmptyIdx, index);

        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;

        if (_chatWindow.stickToBottom) {
            const newEnd = Math.min(_chatWindow.history.length - 1, index);
            const newStart = Math.max(0, newEnd - CHAT_WINDOW_SIZE + 1);
            _renderChatWindowRange(newStart, newEnd, 'bottom');
        }
    }

    function updateChatHistory(history, pinnedMessages = [], pendingPinnedIndexIds = []) {
        console.log('[CTX-Frontend] updateChatHistory called, history length:', history.length, new Error().stack);
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;

        // 取消之前未完成的异步渲染，防止旧消息污染新对话
        _cancelRenderTask();

        _chatWindow.history = history || [];
        _chatWindow.pinnedIndexIds = new Set((pinnedMessages || []).map(msg => msg.index_id));
        _chatWindow.pendingPinnedIds = new Set((pendingPinnedIndexIds || []));
        _chatWindow.lastNonEmptyIdx = -1;
        for (let i = _chatWindow.history.length - 1; i >= 0; i--) {
            if (_chatWindow.history[i]) {
                _chatWindow.lastNonEmptyIdx = i;
                break;
            }
        }
        _chatWindow.lastSummarizedIndex = cachedCurrentSession?.metadata?.last_summarized_index;

        _bindChatScrollActionButtons();
        _resetChatScrollActionButtons();

        _ensureChatWindowScrollHandler();

        if (_chatWindow.history.length <= CHAT_WINDOW_SIZE) {
            _renderChatWindowRange(0, _chatWindow.history.length - 1, 'bottom');
            return;
        }

        const start = Math.max(0, _chatWindow.history.length - CHAT_WINDOW_SIZE);
        const end = _chatWindow.history.length - 1;
        _renderChatWindowRange(start, end, 'bottom');
    }

    // 链路监控点 C：负责在 DOM 树里物理移动分割线
    function updateSummaryDivider(lastIndex) {

        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) {
            // console.error("[DEBUG-LINK] 找不到 chat-history 容器");
            return;
        }

        if (lastIndex === undefined || lastIndex === null) {
            return;
        }

        // 1. 寻找那个作为水位线的消息块
        const targetMsg = chatHistory.querySelector(`.message[data-index="${lastIndex}"]`);

        if (!targetMsg) {
            // 窗口模式下目标消息可能不在当前渲染范围内。
            // 清掉旧分割线，避免它停留在已经被窗口丢弃的消息上。
            const staleDivider = chatHistory.querySelector('.summary-divider');
            if (staleDivider) staleDivider.remove();
            return;
        }


        // 2. 寻找或创建分割线挂件
        let divider = chatHistory.querySelector('.summary-divider');
        if (!divider) {
            divider = document.createElement('div');
            divider.className = 'summary-divider';
            divider.innerHTML = '<span class="line"></span><span class="text">Memory Boundary</span><span class="line"></span>';
        }

        // 3. 物理位移：把线插到目标消息的后面
        targetMsg.after(divider);
    }


    function showCTXReplaceDialog(existingCTX, onReplace, onCancel, hint) {
        const overlay = document.createElement('div');
        overlay.className = 'modal-overlay';
        overlay.style.cssText = 'display: flex; position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.6); z-index: 10000; align-items: center; justify-content: center;';
        
        const fileInfo = existingCTX.fileCount !== null
            ? `${existingCTX.fileCount} 个文件`
            : '文件数量未知';
        
        const hintHTML = hint
            ? `<p style="color: var(--accent-color); margin: 0 0 8px 0; font-size: 13px; font-weight: bold;">${hint}</p>`
            : '';
        
        overlay.innerHTML = `
            <div style="background: var(--bg-surface); border: 1px solid var(--border-color); border-radius: 12px; padding: 24px; max-width: 420px; width: 90%;">
                ${hintHTML}
                <h3 style="margin: 0 0 12px 0; color: var(--text-primary);">已有 Context Manifest 注入</h3>
                <p style="color: var(--text-secondary); margin: 0 0 8px 0;">${fileInfo}</p>
                <p style="color: var(--text-secondary); margin: 0 0 20px 0;">是否替换？</p>
                <div style="display: flex; gap: 8px; justify-content: flex-end;">
                    <button id="ctx-replace-cancel" style="padding: 8px 16px; background: var(--bg-surface); border: 1px solid var(--border-color); color: var(--text-primary); border-radius: 6px; cursor: pointer;">取消</button>
                    <button id="ctx-replace-replace" style="padding: 8px 16px; background: var(--accent-color); color: white; border: none; border-radius: 6px; cursor: pointer;">替换</button>
                </div>
            </div>
        `;
        
        document.body.appendChild(overlay);
        
        overlay.querySelector('#ctx-replace-replace').onclick = () => {
            overlay.remove();
            onReplace();
        };
        overlay.querySelector('#ctx-replace-cancel').onclick = () => {
            overlay.remove();
            onCancel();
        };
        // 点击遮罩层关闭 = 取消
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) {
                overlay.remove();
                onCancel();
            }
        });
    }

    function hasCTXContextInjected() {
        // 检查 metadata.context_manifest 是否有内容
        const manifest = cachedCurrentSession?.metadata?.context_manifest;
        return manifest && manifest.content && manifest.content.length > 0;
    }

    function getExistingCTXMessage() {
        // 从 metadata.context_manifest 读取
        const manifest = cachedCurrentSession?.metadata?.context_manifest;
        if (!manifest || !manifest.content) return null;
        return { 
            index_id: manifest.injected_at_index, 
            fileCount: manifest.files?.length || 0
        };
    }

    function shouldShowApplyAll() {
        // 条件1: 必须在project workspace
        if (activeWorkspace !== 'project') return false;
        // 条件2: 必须有当前session
        if (!cachedCurrentSession) return false;
        // 条件3: session必须在external project下（path是绝对路径）
        const path = cachedCurrentSession.path || '';
        const isAbsolute = path.startsWith('/') || /^[A-Za-z]:/.test(path);
        return isAbsolute;
    }

    function triggerCTXInject(hint, requireExisting) {
        if (!activeSessionId) {
            showToast("No active session to inject context into.", true);
            return;
        }
        const existingCTX = getExistingCTXMessage();
        if (existingCTX) {
            showCTXReplaceDialog(
                existingCTX,
                () => {
                    // 替换：后端自动处理清理
                    showToast("Replacing context from manifest...");
                    socket.emit('inject_context_from_manifest', { session_id: activeSessionId });
                },
                () => {},
                hint
            );
        } else if (!requireExisting) {
            showToast("Injecting context from manifest...");
            socket.emit('inject_context_from_manifest', { session_id: activeSessionId });
        }
    }

    function updateRoleSelector(userRoles) {
        // 根据当前会话的 user_roles 数组 + Active Agents，填充输入框上方的角色选择器
        // [Impersonation] 用户可以选择 Agent 名字来代替该 Agent 发言
        const selector = document.getElementById('user-role-select');
        if (!selector) return;
        
        const currentValue = selector.value;
        selector.innerHTML = '';

        // --- User Roles 部分 ---
        (userRoles || ['User']).forEach(role => {
            const opt = document.createElement('option');
            opt.value = role;
            opt.textContent = role;
            opt.dataset.roleType = 'user';
            selector.appendChild(opt);
        });

        // --- Active Agents 部分（Impersonation） ---
        const activeAgentIds = cachedCurrentSession?.metadata?.active_agent_ids || [];
        if (activeAgentIds.length > 0) {
            // 插入一个视觉分隔线
            const sep = document.createElement('option');
            sep.disabled = true;
            sep.textContent = '── Impersonate AI ──';
            sep.style.color = 'var(--accent-color)';
            sep.style.fontWeight = 'bold';
            selector.appendChild(sep);

            activeAgentIds.forEach(agentId => {
                const agent = agentLookupMap[agentId];
                if (!agent) return;
                const opt = document.createElement('option');
                opt.value = agent.name;
                opt.textContent = `🤖 ${agent.name}`;
                opt.dataset.roleType = 'agent';
                opt.dataset.agentId = agentId;
                if (agent.accent_color) opt.style.color = agent.accent_color;
                selector.appendChild(opt);
            });
        }
        
        // 优先恢复 localStorage 中存储的上次使用的角色（按 session 隔离）
        const storageKey = activeSessionId ? `lastSelectedUserRole_${activeSessionId}` : 'lastSelectedUserRole';
        const savedRole = localStorage.getItem(storageKey);
        if (savedRole && Array.from(selector.options).some(opt => opt.value === savedRole)) {
            selector.value = savedRole;
        } else {
            // 其次保留之前的选中值，如果不存在则选第一个
            const exists = Array.from(selector.options).some(opt => opt.value === currentValue);
            selector.value = exists ? currentValue : selector.options[0]?.value;
        }
    }

    /**
     * 获取当前角色选择器的选中信息。
     * 返回 { senderName, isAgent, agentId }
     */
    function getSelectedRoleInfo() {
        const selector = document.getElementById('user-role-select');
        if (!selector || !selector.value) {
            return { senderName: 'User', isAgent: false, agentId: null };
        }
        const selectedOpt = selector.options[selector.selectedIndex];
        const isAgent = selectedOpt?.dataset?.roleType === 'agent';
        const agentId = selectedOpt?.dataset?.agentId || null;
        return { senderName: selector.value, isAgent, agentId };
    }

    /**
     * 用 Utils.parseDiffBlocks 的 span 把消息原文切分为"普通文本 / DIFF|FILE 块"片段。
     * 无块时返回 null，调用方回退到整段 renderContent 渲染（绝大多数消息零开销）。
     * 非 null 时各 segment 的 text 按序拼接与 rawContent 逐字符相等（无损切分）。
     */
    function segmentDiffContent(rawContent) {
        if (!rawContent || rawContent.indexOf(':::') === -1) return null;
        const { blocks, warnings } = Utils.parseDiffBlocks(rawContent);
        if (blocks.length === 0) return null;

        const segments = [];
        let cursor = 0;
        blocks.forEach(b => {
            const start = Math.max(cursor, b.span.start);
            const end = Math.max(start, b.span.end);
            if (start > cursor) {
                segments.push({ type: 'text', text: rawContent.slice(cursor, start) });
            }
            segments.push({ type: 'diff', text: rawContent.slice(start, end), block: b });
            cursor = end;
        });
        if (cursor < rawContent.length) {
            segments.push({ type: 'text', text: rawContent.slice(cursor) });
        }
        return { segments, blocks, warnings };
    }

    /**
     * 把一个 :::DIFF / :::FILE 块包进可折叠容器。
     * 容器 id 遵循 Apply All 浮窗的定位契约：diff-block-{messageIndex}-{blockIndex}
     * （见 renderApplyAllStatus / apply_diff_block_result），构建时直接赋值，
     * 取代了此前 TreeWalker 反查文本节点的做法。
     * 块内部照旧走 MessageRenderer 渲染（含 :::DIFF 标记本身），header 是纯附加 UI。
     */
    function buildDiffBlockWrap(block, rawBlockText, indexId, collapsed) {
        const wrap = document.createElement('div');
        wrap.className = 'diff-block-wrap' + (collapsed ? '' : ' expanded');
        if (indexId !== undefined) {
            wrap.id = `diff-block-${indexId}-${block.blockIndex}`;
        }

        const header = document.createElement('div');
        header.className = 'diff-block-header';

        const chevron = document.createElement('span');
        chevron.className = 'diff-block-chevron';

        const typeBadge = document.createElement('span');
        typeBadge.className = 'diff-block-type';
        typeBadge.textContent = block.type === 'file' ? 'FILE' : 'DIFF';

        const title = document.createElement('span');
        title.className = 'diff-block-title';
        title.textContent = block.title;

        header.appendChild(chevron);
        header.appendChild(typeBadge);
        header.appendChild(title);

        if (block.file) {
            const file = document.createElement('span');
            file.className = 'diff-block-file';
            file.textContent = block.file;
            header.appendChild(file);
        }

        // 折叠切换由文档级 .diff-block-header 点击委托统一处理，
        // 此处不再直接绑定，避免与委托叠加导致 double-toggle。

        // 折叠结构复用 tool-card 的三层模式：
        // body(grid, 0fr→1fr) → collapse(grid item, 仅 overflow:hidden) → content(间距/分隔线)
        const body = document.createElement('div');
        body.className = 'diff-block-body';
        const collapse = document.createElement('div');
        collapse.className = 'diff-block-collapse';
        const content = document.createElement('div');
        content.className = 'diff-block-content';
        content.innerHTML = MessageRenderer.renderContent(rawBlockText);
        collapse.appendChild(content);
        body.appendChild(collapse);

        wrap.appendChild(header);
        wrap.appendChild(body);
        return wrap;
    }

    /**
     * 构建原生思考链（native reasoning）折叠块。
     * 持久化消息和历史加载共用；流式阶段用独立的 streaming 变体（见 reasoning_chunk handler）。
     * @param {string} reasoningText - 原始思考链文本
     * @param {boolean} open - 是否默认展开（流式为 true，持久化为 false）
     * @param {string} summaryText - 折叠标题
     */
    function buildNativeReasoningBlock(reasoningText, open = false, summaryText = 'Native Reasoning') {
        const details = document.createElement('details');
        details.classList.add('native-reasoning-block');
        if (open) details.open = true;

        const summary = document.createElement('summary');
        summary.textContent = summaryText;
        details.appendChild(summary);

        const contentDiv = document.createElement('div');
        contentDiv.classList.add('native-reasoning-content');
        contentDiv.textContent = reasoningText;
        details.appendChild(contentDiv);

        return details;
    }

    function renderMessageInner(messageDiv, message, enableDiffParsing = false, diffCollapsed = false) {
        messageDiv.innerHTML = ''; // 清空旧内容

        // Context Manifest 注入消息使用不同的指示器
        if (message.is_context_snapshot) {
            const snapshotIndicator = document.createElement('span');
            snapshotIndicator.classList.add('context-snapshot-indicator');
            snapshotIndicator.title = 'Context Manifest';
            messageDiv.appendChild(snapshotIndicator);
        } else {
            const pinIndicator = document.createElement('img');
            pinIndicator.src = '/static/icons/pin.png';
            pinIndicator.classList.add('pin-indicator');
            messageDiv.appendChild(pinIndicator);
        }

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
            // 注入 ID 标识，方便用户在 Monitor Session 中定位
            const idSuffix = (message.index_id !== undefined) ? `(ID: ${message.index_id})` : "";
            speakerNameDiv.textContent = `${speakerName}${idSuffix}`;
            speakerNameDiv.style.color = agent && agent.accent_color ? agent.accent_color : 'inherit';
            speakerInfoDiv.appendChild(speakerNameDiv);
            if (message.timestamp) {
                const timeDiv = document.createElement('div');
                timeDiv.classList.add('message-time');
                timeDiv.textContent = message.timestamp;
                speakerInfoDiv.appendChild(timeDiv);
            }
            contentWrapper.appendChild(speakerInfoDiv);

            // 双轨制：reasoning 始终持久化，但前端展示由 session 设置门控
            // 设置变更时 session_updated → updateChatHistory 会自动触发全量重渲染
            if (message.reasoning && cachedCurrentSession?.settings?.show_native_reasoning) {
                contentWrapper.appendChild(buildNativeReasoningBlock(message.reasoning));
            }
        } else if (message.role === 'user') {
            // 为 user 消息也显示 speaker 信息（时间戳 + 角色名）
            const speakerName = message.sender_id || 'User';
            const speakerInfoDiv = document.createElement('div');
            speakerInfoDiv.classList.add('speaker-info', 'user-speaker-info');
            // 先放时间戳，再放名字，使显示顺序为“时间戳 名字”
            if (message.timestamp) {
                const timeDiv = document.createElement('div');
                timeDiv.classList.add('message-time');
                timeDiv.textContent = message.timestamp;
                speakerInfoDiv.appendChild(timeDiv);
            }
            const speakerNameDiv = document.createElement('div');
            speakerNameDiv.classList.add('speaker-name');
            const idSuffix = (message.index_id !== undefined) ? `(ID: ${message.index_id})` : "";
            speakerNameDiv.textContent = `${speakerName}${idSuffix}`;
            speakerInfoDiv.appendChild(speakerNameDiv);
            contentWrapper.appendChild(speakerInfoDiv);
        }

        const contentDiv = document.createElement('div');
        contentDiv.classList.add('message-content');

        // 使用通用消息渲染器生成安全的、带高亮的 HTML。
        // 消息含 :::DIFF / :::FILE 块时先切分片段：普通文本照常渲染，
        // 块包进可折叠容器（新消息到达后旧块自动折叠，见 collapseExpandedDiffBlocks）。
        const rawContent = message.content || "";
        const diffParse = segmentDiffContent(rawContent);
        if (!diffParse) {
            contentDiv.innerHTML = MessageRenderer.renderContent(rawContent);
        } else {
            diffParse.segments.forEach(seg => {
                if (seg.type === 'text') {
                    const segDiv = document.createElement('div');
                    segDiv.innerHTML = MessageRenderer.renderContent(seg.text);
                    contentDiv.appendChild(segDiv);
                } else {
                    contentDiv.appendChild(buildDiffBlockWrap(seg.block, seg.text, message.index_id, diffCollapsed));
                }
            });
        }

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
        // 缓存解析结果，供openApplyAllPanel复用。
        // Apply All 浮窗定位用的 diff-block-{index}-{blockIndex} id 已在构建时
        // 直接赋给包裹容器（见 buildDiffBlockWrap），不再需要 TreeWalker 反查。
        if (enableDiffParsing && message.role === 'assistant' && shouldShowApplyAll()) {
            message._diffBlocks = diffParse ? diffParse.blocks : [];
        }
        contentDiv.querySelectorAll('pre code').forEach((block, blockIndex) => {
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

    /**
     * 渲染工具调用结果卡片（role === 'tool'）。
     * 终端风格：等宽字体、状态色点、可折叠的裸输出。
     * 与通用消息渲染管线（renderMessageInner）分离——工具输出是原始数据，
     * 不走 Markdown 渲染，避免被解析/清洗破坏。
     */
    /**
     * 将工具调用 args 对象格式化为紧凑的摘要字符串。
     * 跳过 max_output_chars（元参数，非业务参数）。
     * @param {Object} args - 工具调用参数对象
     * @returns {string} 如 "path=src/tool.py, pattern=foo"
     */
    function formatArgsSummary(args) {
        if (!args || typeof args !== 'object') return '';
        const parts = [];
        for (const [key, value] of Object.entries(args)) {
            if (key === 'max_output_chars') continue;
            if (typeof value === 'string') {
                parts.push(key + '=' + (value.length > 60 ? value.slice(0, 57) + '...' : value));
            } else if (typeof value === 'number') {
                parts.push(key + '=' + value);
            } else if (value !== null && value !== undefined) {
                parts.push(key + '=' + JSON.stringify(value).slice(0, 60));
            }
        }
        return parts.join(', ');
    }

    function renderToolCard(messageDiv, message) {
        const info = message.tool_info || {};
        const tools = (info.tools && info.tools.length) ? info.tools.join(', ') : 'tool';
        const status = info.status || 'done';
        const isError = status === 'error';

        const card = document.createElement('div');
        card.className = 'tool-card' + (isError ? ' tool-error' : '');

        // ── 头部（点击切换折叠）──
        const header = document.createElement('div');
        header.className = 'tool-card-header';

        const dot = document.createElement('span');
        dot.className = 'tool-status-dot ' + (isError ? 'dot-error' : 'dot-done');

        const icon = document.createElement('span');
        icon.className = 'tool-icon';

        const title = document.createElement('span');
        title.className = 'tool-card-title';
        const argsList = (info.args && info.args.length) ? info.args : [];
        const argsText = argsList.map(a => formatArgsSummary(a)).filter(Boolean).join('; ');
        title.textContent = tools + (argsText ? ' ' + argsText : '');

        const meta = document.createElement('span');
        meta.className = 'tool-card-meta';
        const idPart = (message.index_id !== undefined) ? ('#' + message.index_id) : '';
        const tsPart = message.timestamp ? (' · ' + message.timestamp) : '';
        const charCount = info.char_count;
        const tokenEstimate = info.token_estimate;
        const sizeParts = [];
        if (charCount) sizeParts.push(charCount.toLocaleString() + ' chars');
        if (tokenEstimate) sizeParts.push(tokenEstimate);
        const sizePart = sizeParts.length ? (' · ' + sizeParts.join(' · ')) : '';
        meta.textContent = idPart + tsPart + sizePart;

        const chevron = document.createElement('span');
        chevron.className = 'tool-card-chevron';

        header.appendChild(dot);
        header.appendChild(icon);
        header.appendChild(title);
        header.appendChild(meta);
        header.appendChild(chevron);

        // ── 可折叠主体（裸输出，默认收起）──
        const body = document.createElement('div');
        body.className = 'tool-card-body';
        const outputWrap = document.createElement('div');
        outputWrap.className = 'tool-card-output-wrap';
        const output = document.createElement('pre');
        output.className = 'tool-card-output';
        output.textContent = message.content || '';
        outputWrap.appendChild(output);
        body.appendChild(outputWrap);

        card.appendChild(header);
        card.appendChild(body);

        header.addEventListener('click', () => card.classList.toggle('expanded'));

        messageDiv.appendChild(card);
    }

    /**
     * 构建消息 DOM 节点（不插入、不滚动）。
     * 从 addMessageToChat 中拆出，供分片渲染复用。
     * @param {Object} message - 消息对象
     * @returns {HTMLElement|null} 构建好的消息 DOM 节点，或 null
     */
    function buildMessageElement(message, diffCollapsed = false) {
        // divider 类型不在这里处理，由 addMessageToChat 直接处理
        if (message.type === 'divider') return null;

        const messageIndexId = message.index_id;
        if (typeof messageIndexId === 'undefined') return null;

        const messageDiv = document.createElement('div');
        messageDiv.classList.add('message', `${message.role}-message`);
        messageDiv.dataset.index = messageIndexId;
        if (message.is_context_snapshot) {
            messageDiv.dataset.isContextSnapshot = 'true';
            messageDiv.classList.add('context-snapshot');
            const match = message.content?.match(/SUCCESS:\s*(\d+)\s*files/);
            if (match) messageDiv.dataset.fileCount = match[1];
        }

        // 工具调用结果：专用卡片渲染，不走通用消息渲染管线
        if (message.role === 'tool') {
            renderToolCard(messageDiv, message);
            // pin indicator：tool card 不走 renderMessageInner，手动添加
            const pinIndicator = document.createElement('img');
            pinIndicator.src = '/static/icons/pin.png';
            pinIndicator.classList.add('pin-indicator');
            messageDiv.insertBefore(pinIndicator, messageDiv.firstChild);
            return messageDiv;
        }

        renderMessageInner(messageDiv, message, false, diffCollapsed);
        return messageDiv;
    }

    /**
     * 折叠当前聊天区内所有展开的 :::DIFF / :::FILE 块容器。
     * 由新消息到达（new_message）触发——旧代码块自动让位给新内容；
     * 新消息自身的块在此调用之后才构建，保持展开，不受影响。
     * 全量刷新（updateChatHistory）不走这里，初始折叠态由 diffCollapsed 参数逐消息控制。
     */
    function collapseExpandedDiffBlocks() {
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;

        // 收起旧代码块会改变上方内容高度；如果用户正在回看历史，
        // 必须用现有虚拟窗口锚点机制恢复视口，避免 scrollTop 被 clamp 到底部。
        const shouldPreserveScroll = !_chatWindow.stickToBottom;
        const anchor = shouldPreserveScroll ? _captureChatWindowAnchor() : null;

        if (shouldPreserveScroll) {
            chatHistory.classList.add('no-diff-collapse-transition');
        }

        chatHistory.querySelectorAll('.diff-block-wrap.expanded').forEach(el => el.classList.remove('expanded'));

        if (anchor) {
            void chatHistory.offsetHeight;
            _restoreChatWindowAnchor(anchor);
        }

        if (shouldPreserveScroll) {
            chatHistory.classList.remove('no-diff-collapse-transition');
        }
    }

    function addMessageToChat(message, diffCollapsed = false) {
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return null;

        // 处理静态分界线 (CLR 产生)
        if (message.type === 'divider') {
            const divider = document.createElement('div');
            // 使用完全不同的类名，防止被 updateSummaryDivider 误触
            divider.className = 'context-clear-line';
            divider.innerHTML = `<span class="line"></span><span class="text">${message.content}</span><span class="line"></span>`;

            const isAtBottom = chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight < 100;
            chatHistory.appendChild(divider);
            if (isAtBottom) {
                chatHistory.scrollTop = chatHistory.scrollHeight;
            }
            return divider;
        }

        const messageIndexId = message.index_id;
        const messageDiv = buildMessageElement(message, diffCollapsed);
        if (!messageDiv) return null;

        chatHistory.appendChild(messageDiv);

 
        // 插入总结分界线
        const lastSummarizedIndex = cachedCurrentSession?.metadata?.last_summarized_index;
        if (typeof lastSummarizedIndex !== 'undefined' && messageIndexId === lastSummarizedIndex) {
            const divider = document.createElement('div');
            divider.className = 'summary-divider';
            divider.innerHTML = '<span class="line"></span><span class="text">Memory Boundary (Summarized)</span><span class="line"></span>';
            chatHistory.appendChild(divider);
        }

        // 只有用户原本接近底部时才自动贴底；若用户正在回看历史，不打断其滚动位置。
        const isAtBottom = chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight < 100;
        if (isAtBottom) {
            chatHistory.scrollTop = chatHistory.scrollHeight;
        }
        return messageDiv;
    }

    function enterEditMode(messageIndex, messageContent, messageRole) {
        const inputBox = document.getElementById('input-box');
        const inputArea = inputBox.closest('.input-area');
        editState.isEditing = true;
        editState.targetIndex = messageIndex;
        editState.originalInputContent = inputBox.value;
        inputBox.value = messageContent;
        // 设置角色选择器为该消息原角色，如果原角色不存在于当前列表，则保底用当前选择器的值
        const roleSelector = document.getElementById('user-role-select');
        if (roleSelector) {
            // 取到有效的原角色值，先尝试传入的 messageRole，如果空则尝试从选择器当前值
            let roleToSelect = messageRole;
            if (!roleToSelect) {
                roleToSelect = roleSelector.value;
            }
            // 确保角色存在于选项列表中，不存在则添加
            let optionExists = false;
            for (const opt of roleSelector.options) {
                if (opt.value === roleToSelect) {
                    optionExists = true;
                    break;
                }
            }
            if (!optionExists) {
                const newOpt = document.createElement('option');
                newOpt.value = roleToSelect;
                newOpt.textContent = roleToSelect;
                roleSelector.appendChild(newOpt);
            }
            roleSelector.value = roleToSelect;
        }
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
        let currentValue = currentSettings[field] !== undefined ? currentSettings[field] : config.default;
        // 校验：select 类型的 currentValue 必须在 options 列表中，否则回退到默认值
        // (切换 model 后旧 params 中可能残留对新 model 无效的值)
        if (config.type === 'select' && !config.options.includes(currentValue)) {
            currentValue = config.default;
        }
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

    // [Helper] 全局 Override 切换 model 时，立即刷新 reasoning 控件并同步正确值到服务端
    function refreshGlobalReasoningControl(newModelId) {
        const modelSelect = document.getElementById('panel-global-model-select');
        if (!modelSelect) return;

        const parent = modelSelect.parentElement;
        const oldControl = parent.querySelector('.reasoning-dynamic-control');
        if (oldControl) oldControl.remove();

        const modelsMetadata = cachedInitialStates?.models_metadata;
        if (!modelsMetadata || !modelsMetadata[newModelId]?.reasoning_config) return;

        const config = modelsMetadata[newModelId].reasoning_config;
        const field = config.field;
        const currentParams = cachedGlobalSettings?.global_llm_override?.params || {};

        let currentVal = currentParams[field];
        if (currentVal === undefined || (config.type === 'select' && !config.options.includes(currentVal))) {
            currentVal = config.default;
        }

        const currentSettings = {};
        currentSettings[field] = currentVal;

        const controlHtml = renderReasoningControl(newModelId, currentSettings, 'global_llm_override.params');
        if (controlHtml) {
            const tempDiv = document.createElement('div');
            tempDiv.innerHTML = controlHtml;
            const newControl = tempDiv.firstElementChild;
            newControl.classList.add('reasoning-dynamic-control');
            parent.appendChild(newControl);
        }

        // 仅当值需要修正时才同步到服务端（清理旧 model 残留的脏 params）
        if (currentParams[field] !== currentVal) {
            socket.emit('update_global_settings', { key: `global_llm_override.params.${field}`, value: currentVal });
        }
    }

    function renderSessionSettings(sessionData) {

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

        // Native Reasoning 展示开关：控制持久化 reasoning 的前端可见性和 LLM 回传
        const reasoningHtml = `
            <div class="setting-item">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                    <label for="session-reasoning-toggle" style="margin-bottom: 0;">Show Native Reasoning</label>
                    <label class="switch">
                        <input type="checkbox" id="session-reasoning-toggle" data-path="show_native_reasoning" ${settings.show_native_reasoning ? 'checked' : ''}>
                        <span class="slider round"></span>
                    </label>
                </div>
            </div>`;
        container.insertAdjacentHTML('beforeend', reasoningHtml);

        // --- Agent Prompt 位置控制 ---
        const promptPosition = settings.agent_prompt_position || 'auto';
        const positionOptions = [
            { value: 'auto', label: '自动（默认）' },
            { value: 'top', label: '置顶（蹭 Cache）' },
            { value: 'bottom', label: '置底（更听话）' }
        ].map(opt => `<option value="${opt.value}" ${promptPosition === opt.value ? 'selected' : ''}>${opt.label}</option>`).join('');
        const positionHtml = `
            <div class="setting-item">
                <label for="session-prompt-position-select">Agent Prompt 置顶</label>
                <select id="session-prompt-position-select" class="settings-select" data-path="agent_prompt_position">
                    ${positionOptions}
                </select>
            </div>`;
        container.insertAdjacentHTML('beforeend', positionHtml);

        // --- Max Tool Rounds ---
        const maxToolRounds = settings.max_tool_rounds ?? 10;
        const maxToolRoundsHtml = `
            <div class="setting-item">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                    <label for="session-max-tool-rounds" style="margin-bottom: 0;">Max Tool Rounds</label>
                    <input type="number" id="session-max-tool-rounds" data-path="max_tool_rounds"
                        value="${maxToolRounds}" min="0" max="30"
                        style="width: 60px; padding: 4px 8px; background: var(--bg-surface); border: 1px solid var(--border-color); color: var(--text-primary); border-radius: 4px; text-align: center;">
                </div>
            </div>`;
        container.insertAdjacentHTML('beforeend', maxToolRoundsHtml);

        // --- Autonomy Level（仅工具可用时显示，数据来自 /api/autonomy-levels）---
        if (maxToolRounds > 0) {
            const autonomyLevel = settings.autonomy_level ?? 50;
            const levels = window._autonomyLevels || [];
            let currentEntry = levels.find(l => autonomyLevel >= l.range[0] && autonomyLevel <= l.range[1]);
            if (!currentEntry && levels.length) currentEntry = levels[levels.length - 1];
            const label = currentEntry ? currentEntry.label : 'Unknown';
            const tooltipText = currentEntry ? currentEntry.prompt : '';
            const autonomyHtml = `
                <div class="setting-item" style="position: relative;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                        <label for="session-autonomy-slider" style="margin-bottom: 0;">
                            Autonomy Level
                            <span class="autonomy-info-icon" id="autonomy-info-icon" style="cursor: help; font-size: 11px; color: var(--text-secondary); margin-left: 4px;">&#9432;</span>
                        </label>
                        <span id="autonomy-level-value" style="font-size: 12px; color: var(--text-secondary);">${autonomyLevel} — ${label}</span>
                    </div>
                    <input type="range" id="session-autonomy-slider" data-path="autonomy_level"
                        min="0" max="100" value="${autonomyLevel}" step="1"
                        style="width: 100%;">
                    <div class="autonomy-tooltip" id="autonomy-tooltip" style="display: none;">${tooltipText}</div>
                </div>`;
            container.insertAdjacentHTML('beforeend', autonomyHtml);

            // Tooltip hover
            const infoIcon = document.getElementById('autonomy-info-icon');
            const tooltipEl = document.getElementById('autonomy-tooltip');
            if (infoIcon && tooltipEl) {
                infoIcon.addEventListener('mouseenter', () => { tooltipEl.style.display = 'block'; });
                infoIcon.addEventListener('mouseleave', () => { tooltipEl.style.display = 'none'; });
            }

            // --- YOLO Mode ---
            // 默认 true（YOLO 开启）。关闭后不安全 bash 会被拦截。
            const yoloHtml = `
                <div class="setting-item">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <label for="session-yolo-toggle" style="margin-bottom: 0;">YOLO Mode <span style="font-size: 11px; color: var(--text-secondary);">(auto-execute unsafe bash)</span></label>
                        <label class="switch">
                            <input type="checkbox" id="session-yolo-toggle" data-path="yolo_mode" ${settings.yolo_mode ?? true ? 'checked' : ''}>
                            <span class="slider round"></span>
                        </label>
                    </div>
                </div>`;
            container.insertAdjacentHTML('beforeend', yoloHtml);
        }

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
                            <button class="open-note-editor-btn" data-agent-id="${agentId}" title="Notes">&#128466;</button>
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

        // --- User Roles 配置 ---
        const userRoles = settings.user_roles || ['User'];
        const onlyOneRole = userRoles.length <= 1;
        let userRolesHtml = `<div class="setting-item" id="user-roles-config">
            <label style="margin-bottom: 12px; font-weight: bold;">User Roles</label>`;
        userRoles.forEach((role) => {
            userRolesHtml += `
                <div class="user-role-item" style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                    <span style="flex: 1; font-size: 13px; color: var(--text-primary);">${role}</span>
                    <button class="remove-role-btn" data-role="${role}" ${onlyOneRole ? 'disabled style="opacity: 0.3; cursor: not-allowed;"' : ''}>&times;</button>
                </div>`;
        });
        userRolesHtml += `
            <div style="display: flex; gap: 6px; margin-top: 8px;">
                <input type="text" id="new-role-input" placeholder="New role name" style="flex: 1; padding: 6px; background: var(--bg-surface); border: 1px solid var(--border-color); color: var(--text-primary); border-radius: 4px;">
                <button id="add-role-btn" style="padding: 6px 12px; background: var(--bg-surface); border: 1px solid var(--border-color); color: var(--text-primary); border-radius: 4px; cursor: pointer;">Add</button>
            </div>
        </div>`;
        container.insertAdjacentHTML('beforeend', userRolesHtml);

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
                    .map(lod => {
                        const chars = lod.char_count ?? 0;
                        const tokens = Math.ceil(chars / 3.5);
                        const sizeLabel = chars > 0 ? ` — ${chars.toLocaleString()} chars ≈ ${tokens.toLocaleString()} tok` : ' — (empty)';
                        return `<option value="${lod.id}" ${lod.id == currentSelection ? 'selected' : ''}>${lod.name}${sizeLabel}</option>`;
                    })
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
            const meta = cachedInitialStates?.models_metadata || {};
            const providers = [...new Set(Object.values(meta).map(v => v.provider).filter(Boolean))];
            const providerOptions = providers.map(p => `<option value="${p}">${p}</option>`).join('');

            const currentDirectorModel = settings.director.model;
            // If the saved model key is invalid (old format or deleted), show empty — user must pick
            const currentProvider = meta[currentDirectorModel]?.provider || providers[0] || '';
            const currentModel = meta[currentDirectorModel] ? currentDirectorModel : '';

            // Build model options for current provider
            function buildDirectorModelOpts(provider, selected) {
                let html = '';
                for (const [key, val] of Object.entries(meta)) {
                    if (val.provider === provider) {
                        const sel = key === selected ? ' selected' : '';
                        html += `<option value="${key}"${sel}>${val.display_name}</option>`;
                    }
                }
                return html;
            }

            const directorHtml = `
            <div class="setting-item">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                    <label for="session-director-interval-slider" style="margin-bottom: 0;">Director Interval</label>
                    <span id="session-director-interval-value">${settings.director.invocation_interval}</span>
                </div>
                <input type="range" min="0" max="20" value="${settings.director.invocation_interval}" class="settings-slider" id="session-director-interval-slider" data-path="director.invocation_interval">
                
                <label for="session-director-provider-select" style="margin-top: 12px;">Director Provider</label>
                <select id="session-director-provider-select" class="settings-select">
                    ${providerOptions}
                </select>
                <label for="session-director-model-select" style="margin-top: 8px;">Director Model</label>
                <select id="session-director-model-select" class="settings-select" data-path="director.model">
                    ${buildDirectorModelOpts(currentProvider, currentModel)}
                </select>
                <div id="director-reasoning-control-container"></div>
            </div>
        `;
            container.insertAdjacentHTML('beforeend', directorHtml);

            // Sync provider select after render
            const providerSel = document.getElementById('session-director-provider-select');
            if (providerSel) providerSel.value = currentProvider;

            // 渲染导演的 reasoning 控件
            const directorReasoningContainer = document.getElementById('director-reasoning-control-container');
            if (directorReasoningContainer && settings.director) {
                const directorModel = settings.director.model;
                const modelsMetadata = cachedInitialStates?.models_metadata;
                if (modelsMetadata && modelsMetadata[directorModel]?.reasoning_config) {
                    const field = modelsMetadata[directorModel].reasoning_config.field;
                    const currentVal = settings.director.reasoning;
                    const currentSettings = {};
                    if (currentVal !== undefined && currentVal !== null) {
                        currentSettings[field] = currentVal;
                    }
                    const controlHtml = renderReasoningControl(directorModel, currentSettings, 'director.reasoning');
                    if (controlHtml) {
                        directorReasoningContainer.innerHTML = controlHtml;
                    }
                }
            }
        }

        // --- 3. 渲染记忆设置 (如果存在) ---
        if (settings.memory) {
            const memoryMode = settings.memory.mode || 'private_per_agent'; // 提供默认值
            const memoryHtml = `
            <div class="setting-item">
                <label style="margin-bottom: 16px; font-weight: bold;">Memory Policy</label>
                
                <!-- Token用量条 -->
                <div id="token-usage-bar-container" style="margin-bottom: 16px; position: relative;">
                    <div style="display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 4px;">
                        <span style="font-size: 11px; color: var(--text-secondary);">Last call context</span>
                        <span id="token-usage-text" style="font-size: 11px; color: var(--text-secondary);">-- / 100,000</span>
                    </div>
                    <div style="position: relative; height: 6px; background: var(--bg-surface); border-radius: 3px; overflow: hidden;">
                        <div id="token-bar-new" style="position: absolute; left: 0; top: 0; height: 100%; background: var(--accent-color); border-radius: 3px; width: 0%;"></div>
                        <div id="token-bar-cached" style="position: absolute; left: 0; top: 0; height: 100%; background: #48484a; border-radius: 3px; width: 0%;"></div>
                    </div>
                </div>
                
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
                        <input type="number" id="session-memory-max-context-input" value="${settings.memory.max_context}" min="0" max="999" step="1" style="width: 70px; text-align: center; background: var(--bg-surface); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; padding: 2px 6px;">
                    </div>
                    <input type="range" min="5" max="100" step="1" value="${settings.memory.max_context}" class="settings-slider" id="session-memory-max-context-slider" data-path="memory.max_context">
                </div>
                <div style="margin-bottom: 12px;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <label for="session-memory-keep-context-slider" style="margin-bottom: 0;">Keep Context (prune)</label>
                        <span id="session-memory-keep-context-value">${settings.memory.keep_context}</span>
                    </div>
                    <input type="range" min="0" max="50" step="1" value="${settings.memory.keep_context}" class="settings-slider" id="session-memory-keep-context-slider" data-path="memory.keep_context">
                </div>
                <div>
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <label for="session-memory-consolidation-slider" style="margin-bottom: 0;">Consolidation Threshold</label>
                        <span id="session-memory-consolidation-value">${settings.memory.consolidation_threshold}</span>
                    </div>
                    <input type="range" min="2" max="10" step="1" value="${settings.memory.consolidation_threshold}" class="settings-slider" id="session-memory-consolidation-slider" data-path="memory.consolidation_threshold">
                </div>
                <div style="margin-top: 12px;">
                    <button id="view-session-summary-btn" class="add-agent-button" style="border-style: solid; width: 100%;">View Session Summary</button>
                </div>
            </div>
            `;
            container.insertAdjacentHTML('beforeend', memoryHtml);

            // 双向同步: Max Context 滑块 ↔ 数字输入框
            const maxSlider = document.getElementById('session-memory-max-context-slider');
            const maxInput = document.getElementById('session-memory-max-context-input');
            if (maxSlider && maxInput) {
                // 滑块拖动 → 实时更新输入框
                maxSlider.addEventListener('input', () => {
                    maxInput.value = maxSlider.value;
                });
                // 输入框变更 → 更新滑块 + 触发 socket
                maxInput.addEventListener('change', () => {
                    let val = parseInt(maxInput.value, 10);
                    if (isNaN(val) || val < 0) val = 0;
                    maxInput.value = val;
                    maxSlider.value = val;
                    socket.emit('update_session_settings', {
                        session_id: activeSessionId,
                        updates: { 'memory.max_context': val }
                    });
                });
            }
        }

        // 从持久化的 session metadata 恢复 token bar（刷新/切换 session 后不丢失）
        updateTokenBar(sessionData?.metadata?.last_token_usage);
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

            // Sync provider select to match saved model
            const overrideProviderSel = document.getElementById('panel-global-override-provider-select');
            const meta = cachedInitialStates?.models_metadata || {};
            const savedModel = settings.global_llm_override.model;
            const savedProvider = meta[savedModel]?.provider || '';
            if (overrideProviderSel && savedProvider && overrideProviderSel.value !== savedProvider) {
                overrideProviderSel.value = savedProvider;
                // Re-filter model list
                if (modelSelect) {
                    let html = '';
                    for (const [key, val] of Object.entries(meta)) {
                        if (val.provider === savedProvider) {
                            html += `<option value="${key}">${val.display_name}</option>`;
                        }
                    }
                    modelSelect.innerHTML = html;
                }
            }
            if (modelSelect) {
                modelSelect.value = savedModel;
                modelSelect.disabled = !settings.global_llm_override.enabled;
            }

            // 同步全局 Temperature
            const tempSlider = document.getElementById('panel-global-temperature-slider');
            const tempValue = document.getElementById('panel-global-temperature-value');
            if (tempSlider && tempValue) {
                const gTemp = settings.global_llm_override.temperature !== undefined ? settings.global_llm_override.temperature : 0.5;
                tempSlider.value = gTemp;
                tempValue.textContent = parseFloat(gTemp).toFixed(1);
                tempSlider.disabled = !settings.global_llm_override.enabled;
            }

            // 同步全局 Max Tokens
            const maxTokensSlider = document.getElementById('panel-global-max-tokens-slider');
            const maxTokensValue = document.getElementById('panel-global-max-tokens-value');
            if (maxTokensSlider && maxTokensValue) {
                const gMaxTokens = settings.global_llm_override.max_tokens !== undefined ? settings.global_llm_override.max_tokens : 8000;
                maxTokensSlider.value = gMaxTokens;
                maxTokensValue.textContent = parseInt(gMaxTokens);
                maxTokensSlider.disabled = !settings.global_llm_override.enabled;
            }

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

            // 同步 Silero Sensitivity
            const sileroSlider = document.getElementById('panel-silero-sensitivity-slider');
            const sileroValue = document.getElementById('panel-silero-sensitivity-value');
            if (sileroSlider && sileroValue) {
                const sens = settings.audio.silero_sensitivity !== undefined ? settings.audio.silero_sensitivity : 0.5;
                sileroSlider.value = sens;
                sileroValue.textContent = parseFloat(sens).toFixed(2);
            }
        }

        // 同步 Inject System Time 开关
        const systimeToggle = document.getElementById('panel-systime-toggle');
        if (systimeToggle) {
            systimeToggle.checked = settings.inject_system_time !== false;
        }
    }

    // [LLM Profiles 编辑器] 从 cachedGlobalSettings.llm_profiles 渲染编辑卡片列表。
    // 同步策略分两层：
    //   - 字段编辑（model/temperature/max_tokens/params.*）走 data-path 粒度更新，
    //     键形为 llm_profiles.<name>.<field>，由后端 _update_nested_dict 落盘；
    //   - 结构变更（新增/删除/重命名）以 key='llm_profiles' 整体提交字典。
    // profile 名必须匹配 [A-Za-z0-9_-]，否则会撕裂后端的点路径解析。
    function renderLlmProfilesModal() {
        const container = document.getElementById('llm-profiles-list');
        if (!container) return;
        const profiles = cachedGlobalSettings?.llm_profiles || {};
        const meta = cachedInitialStates?.models_metadata || {};

        const esc = (s) => String(s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

        // 按 provider 分组的模型选项（optgroup），与全局 override 的级联选择等价但更紧凑
        const providers = [...new Set(Object.values(meta).map(v => v.provider).filter(Boolean))];
        const modelOptsHtml = (selectedKey) => providers.map(p => {
            const opts = Object.entries(meta)
                .filter(([, v]) => v.provider === p)
                .map(([k, v]) => `<option value="${esc(k)}" ${k === selectedKey ? 'selected' : ''}>${esc(v.display_name)}</option>`)
                .join('');
            return opts ? `<optgroup label="${esc(p)}">${opts}</optgroup>` : '';
        }).join('');

        let html = '';
        for (const [name, profile] of Object.entries(profiles)) {
            const model = profile.model || '';
            const temp = profile.temperature ?? 0.5;
            const maxTokens = profile.max_tokens ?? 8000;
            const summarizerPriority = profile.summarizer_priority ?? 0;
            const tempDisabled = meta[model]?.supports_temperature === false;
            const reasoningHtml = renderReasoningControl(model, profile.params || {}, `llm_profiles.${name}.params`);

            html += `
            <div class="llm-profile-card" data-profile-name="${esc(name)}">
                <div class="llm-profile-card-header">
                    <input type="text" class="llm-profile-name-input settings-select" value="${esc(name)}"
                           data-profile-name="${esc(name)}" spellcheck="false">
                    <button class="llm-profile-delete-btn" data-profile-name="${esc(name)}" title="Delete profile">&times;</button>
                </div>
                <label>Model</label>
                <select class="settings-select llm-profile-model-select"
                        data-path="llm_profiles.${esc(name)}.model" data-profile-name="${esc(name)}">
                    ${modelOptsHtml(model)}
                </select>
                <div class="setting-item" style="margin-bottom: 4px;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <label style="margin: 0;">Temperature${tempDisabled ? ' (not supported by model)' : ''}</label>
                        <span class="llm-profile-slider-value" style="color: var(--accent-color); font-weight: bold;">${parseFloat(temp).toFixed(1)}</span>
                    </div>
                    <input type="range" min="0" max="2" step="0.1" value="${temp}"
                           class="settings-slider llm-profile-slider" data-format="float1"
                           data-path="llm_profiles.${esc(name)}.temperature" ${tempDisabled ? 'disabled' : ''}>
                </div>
                <div class="setting-item" style="margin-bottom: 4px;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <label style="margin: 0;">Max Output Tokens</label>
                        <span class="llm-profile-slider-value" style="color: var(--accent-color); font-weight: bold;">${maxTokens}</span>
                    </div>
                    <input type="range" min="256" max="32768" step="256" value="${maxTokens}"
                           class="settings-slider llm-profile-slider"
                           data-path="llm_profiles.${esc(name)}.max_tokens">
                </div>
                <div class="setting-item" style="margin-bottom: 4px;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <label style="margin: 0;">Summarizer Priority (0 = never prefer)</label>
                        <span class="llm-profile-slider-value" style="color: var(--accent-color); font-weight: bold;">${summarizerPriority}</span>
                    </div>
                    <input type="range" min="0" max="100" step="10" value="${summarizerPriority}"
                           class="settings-slider llm-profile-slider"
                           data-path="llm_profiles.${esc(name)}.summarizer_priority">
                </div>
                ${reasoningHtml}
            </div>`;
        }
        container.innerHTML = html ||
            '<p style="color: var(--text-secondary);">No profiles defined. Click "+ Add Profile" to create one.</p>';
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

        const workspaces = {
            roleplay: document.getElementById('chat-workspace'),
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



        const isWorkspaceSwitch = prevState.workspace !== newState.workspace;
        const isInitialLoad = !prevState.isInitialStateReceived && newState.isInitialStateReceived;
        const isSessionChange = prevState.currentSession?.session_id !== newState.currentSession?.session_id;
        const isSessionListChange = JSON.stringify(prevState.sessions) !== JSON.stringify(newState.sessions);

        if (isInitialLoad || isWorkspaceSwitch) {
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



    function renderSidePanel(currentSession) {
        if (currentSession) {
        } else {
        }


        // [关键修正] 确保组件容器是可见的
        const sidePanelComponent = document.getElementById('SessionSettingsComponent');
        if (sidePanelComponent) {
            // 只有当有会话时，右侧面板才应该显示
            sidePanelComponent.classList.toggle('active', !!currentSession);
        }

        renderSessionSettings(currentSession);
    }

    function renderInitialStaticUI(initialStates, globalSettings) {
        if (initialStates) {
            const meta = initialStates.models_metadata || {};
            const providers = [...new Set(Object.values(meta).map(v => v.provider).filter(Boolean))];
            const providerOptions = providers.map(p => `<option value="${p}">${p}</option>`).join('');

            // Helper: populate a model select filtered by provider
            function populateModelSelect(selectId, provider, selectedKey) {
                const sel = document.getElementById(selectId);
                if (!sel) return;
                let html = '';
                for (const [key, val] of Object.entries(meta)) {
                    if (val.provider === provider) {
                        const selAttr = key === selectedKey ? ' selected' : '';
                        html += `<option value="${key}"${selAttr}>${val.display_name}</option>`;
                    }
                }
                sel.innerHTML = html;
                sel.disabled = !html;
            }

            // ── Global Override ──
            const overrideProviderSel = document.getElementById('panel-global-override-provider-select');
            const overrideModelSel = document.getElementById('panel-global-model-select');
            if (overrideProviderSel) {
                overrideProviderSel.innerHTML = providerOptions;
                const savedOverride = globalSettings?.global_llm_override?.model || '';
                const savedOverrideProvider = meta[savedOverride]?.provider || providers[0] || '';
                overrideProviderSel.value = savedOverrideProvider;
                if (overrideModelSel) {
                    populateModelSelect('panel-global-model-select', savedOverrideProvider, savedOverride);
                }
            }

            document.getElementById('auto-reply-toggle').checked = initialStates.auto_reply_enabled;
            document.getElementById('interaction-mode-toggle').checked = initialStates.interaction_mode_enabled;
            document.getElementById('tool-recall-toggle').checked = initialStates.tool_auto_recall_enabled;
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
            // 更新预览
            updatePreview();
        }
    }

    /**
     * 更新右侧 Markdown 预览面板
     */

    function updatePreview() {
        const textarea = document.getElementById('md-editor-textarea');
        const preview = document.getElementById('md-editor-preview');
        if (!textarea || !preview) return;
        const content = textarea.value || '';
        // 滚动稳定的关键在 message-renderer.js：未变更的 mermaid 图直接复用缓存的
        // SVG，不退回空占位符，预览高度不坍缩，scrollTop 由浏览器自然保持。
        // 下面一行只是兜底——内容高度确实变化时，赋值会被浏览器 clamp 到合法范围。
        const scrollTop = preview.scrollTop;
        preview.innerHTML = window.MessageRenderer.renderContent(content);
        preview.scrollTop = scrollTop;
    }

    /**
     * 初始化编辑器 divider 拖拽调整大小
     */
    function initEditorDividerDrag() {
        const divider = document.getElementById('md-editor-divider');
        if (!divider) return;

        let isDragging = false;

        divider.addEventListener('mousedown', function(e) {
            isDragging = true;
            divider.classList.add('active');
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            e.preventDefault();
        });

        document.addEventListener('mousemove', function(e) {
            if (!isDragging) return;

            const editorBody = document.querySelector('.md-editor-body');
            if (!editorBody) return;

            const rect = editorBody.getBoundingClientRect();
            const offsetX = e.clientX - rect.left;
            const totalWidth = rect.width;

            // 限制最小/最大比例 (20% ~ 80%)
            const dividerWidth = 9; // 5px divider + 2*2px margin
            const availableWidth = totalWidth;
            let leftRatio = (offsetX) / availableWidth;
            leftRatio = Math.max(0.2, Math.min(0.8, leftRatio));
            const rightRatio = 1 - leftRatio;

            const leftPane = editorBody.querySelector('.md-editor-pane-left');
            const rightPane = editorBody.querySelector('.md-editor-pane-right');
            if (leftPane && rightPane) {
                leftPane.style.flex = leftRatio + ' 1 0';
                rightPane.style.flex = rightRatio + ' 1 0';
            }
        });

        document.addEventListener('mouseup', function() {
            if (isDragging) {
                isDragging = false;
                const divider = document.getElementById('md-editor-divider');
                if (divider) divider.classList.remove('active');
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
            }
        });
    }

    // 初始化 divider 拖拽
    initEditorDividerDrag();

    // ─── 编辑器 input 监听器（只绑一次，避免重复绑定导致 updatePreview 多次调用）───
    document.getElementById('md-editor-textarea')?.addEventListener('input', () => {
        const currentTab = activeEditorState.activeTab || 'summary';
        const saveStatus = document.getElementById('md-save-status');
        const textarea = document.getElementById('md-editor-textarea');
        if (!textarea || !saveStatus) return;
        saveStatus.textContent = 'Unsaved changes';
        if (activeEditorState.files && activeEditorState.files[currentTab]) {
            activeEditorState.files[currentTab].isDirty = true;
            activeEditorState.files[currentTab].content = textarea.value;
        }
        if (debouncedSave) debouncedSave();
        updatePreview();
    });


    // =================================================================
    //                      SOCKET.IO EVENT HANDLERS
    // =================================================================


    socket.on('force_sync_state', (data) => {

        // 切换 session 时清理流式占位节点引用，防止 detached DOM 幽灵写入
        if (Object.keys(streamingMessages).length > 0) {
            console.warn('[PROBE-LIFECYCLE] force_sync_state clearing active streamingMessages:', Object.keys(streamingMessages));
        }
        streamingMessages = {};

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
        activeSessionId = current_session?.session_id || current_session?.path?.match?.(/([^/]+)\.json$/)?.[1] || activeSessionId;
        activeNodePath = current_session ? current_session.path : null;
        activeWorkspace = workspace || 'roleplay';

        // 切入该 session，清除其未读计数
        clearSessionUnread(activeSessionId);

        // 后台活动状态地面真相：整体重建，并据此推导 stop 按钮
        // （修复"切走后完成事件被过滤导致 stop 按钮卡住"的问题）
        runningSessions.clear();
        (data.active_session_ids || []).forEach(id => runningSessions.add(id));
        updateStopButtonVisibility();

        // 缓存 apply_backups 列表（用于回滚功能）
        cachedApplyBackups = data.apply_backups || [];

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
                // 与 session_loaded 保持一致：流式节点存在时禁止全量重建。
                // force_sync_state 可能在 stream_catchup 刚创建节点后到达，
                // 无条件 updateChatHistory 会摧毁 streaming 节点。
                if (Object.keys(streamingMessages).length === 0) {
                    updateChatHistory(
                        cachedCurrentSession.chat_history || [],
                        cachedCurrentSession.metadata?.pinned_messages || [],
                        cachedCurrentSession.metadata?.pending_pinned_index_ids || []
                    );
                }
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

        // 8. 同步输入框上方的角色选择器
        updateRoleSelector(cachedCurrentSession?.settings?.user_roles);

        isInitialStateReceived = true;
    });

    socket.on('session_list', (data) => {
        cachedSessions = data.sessions;
        updateSessionList(cachedSessions, activeSessionId);
    });

    socket.on('session_loaded', (sessionData) => {
        // 1. 更新状态
        cachedCurrentSession = sessionData;
        activeSessionId = sessionData?.session_id || sessionData?.path?.match?.(/([^/]+)\.json$/)?.[1] || activeSessionId;
        activeNodePath = sessionData.path;

        // 切入该 session，清除其未读计数
        clearSessionUnread(activeSessionId);

        // runningSessions 由 force_sync_state 的 active_session_ids 维护；
        // 此处 activeSessionId 可能刚变化，重新推导 stop 按钮
        updateStopButtonVisibility();

        // 2. 更新主视图 - 使用你定义的工厂函数
        activeEditorState = getInitialEditorState();
        updateMainViewVisibility(activeWorkspace, cachedCurrentSession, activeEditorState);

        // 3. 渲染聊天记录
        // 如果有活跃的流式输出节点（由 stream_catchup 创建），跳过重建以保护它。
        // session_loaded 在 force_sync_state 和 stream_catchup 之后到达，
        // 无条件重建会摧毁 catchup 刚创建的 streaming 节点。
        if (Object.keys(streamingMessages).length === 0) {
            updateChatHistory(
                cachedCurrentSession.chat_history || [],
                cachedCurrentSession.metadata?.pinned_messages || [],
                cachedCurrentSession.metadata?.pending_pinned_index_ids || []
            );
        }

        // 4. 立即触发渲染以应用高亮
        renderNavigatorAndApplyHighlight();
        
    });




    socket.on('session_updated', (sessionData) => {
        console.log('[CTX-Frontend] session_updated received, chat_history length:', sessionData.chat_history?.length);
        // 链路监控点 B：接收后端广播的数据

        if (activeSessionId && sessionData.session_id === activeSessionId) {
            cachedCurrentSession = sessionData;

            // 更新右侧面板设置
            if (typeof renderSessionSettings === 'function') {
                renderSessionSettings(sessionData);
            }

            // 同步输入框上方的角色选择器
            updateRoleSelector(sessionData?.settings?.user_roles);

            // 执行水位线安置，并同步窗口渲染器使用的内存索引，
            // 防止之后滚动重建时用旧索引插入分割线。
            const lastIndex = sessionData.metadata?.last_summarized_index;
            _chatWindow.lastSummarizedIndex = lastIndex;
            updateSummaryDivider(lastIndex);

            // 如果纸条编辑器打开，刷新 private state
            const noteEditorOverlay = document.getElementById('note-editor-modal-overlay');
            if (noteEditorOverlay && noteEditorOverlay.style.display === 'flex' && noteEditorState.agentId) {
                renderPrivateState(noteEditorState.agentId);
            }

            // 刷新聊天记录已经不再由 session_updated 驱动。
            // 聊天文档变更走 new_message / message_deleted / message_edited 等增量事件；
            // session_updated 只同步设置、角色选择器、侧栏等非聊天状态。
            // 这也避免用户滚到一半时被全量重建拽到底部。
        }
    });

    socket.on('private_state_changed', (data) => {
        if (!data || !data.session_id) return;
        if (activeSessionId && data.session_id !== activeSessionId) return;

        // 先更新本窗口的 session 缓存，否则编辑器即使打开，renderPrivateState 也会读到旧值。
        const agentDataMap = cachedCurrentSession?.metadata?.agent_data || {};
        if (data.agent_id && agentDataMap[data.agent_id]) {
            agentDataMap[data.agent_id].private_state = data.private_state;
        }

        const noteEditorOverlay = document.getElementById('note-editor-modal-overlay');
        if (noteEditorOverlay && noteEditorOverlay.style.display === 'flex' && noteEditorState.agentId === data.agent_id) {
            renderPrivateState(data.agent_id);
        }
    });


    // 追踪正在流式输出的消息节点
    let streamingMessages = {};

    // [PROBE] 追踪 streaming 节点生命周期
    const _origUpdateChatHistory = updateChatHistory;
    updateChatHistory = function(...args) {
        const hasStreaming = Object.keys(streamingMessages).length > 0;
        if (hasStreaming) {
            console.warn('[PROBE-LIFECYCLE] updateChatHistory called WHILE streaming active! agents:', Object.keys(streamingMessages), 'stack:', new Error().stack.split('\n').slice(1,4).join(' | '));
        }
        return _origUpdateChatHistory.apply(this, args);
    };

    socket.on('llm_chunk', (data) => {
        // 后端 dispatch 层已过滤非前台 chunk，这里是双保险
        if (!isForegroundEvent(data.session_id)) return;
        const { agent_id, content } = data;
        if (!agent_id || !content) return;

        let messageDiv = streamingMessages[agent_id];
        if (!messageDiv) {
            console.log('[PROBE-CHUNK] Creating NEW streaming node for agent:', agent_id, 'session:', data.session_id);
        }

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

    // 原生思考链流式推送：无条件渲染（后端已按前台过滤），
    // 与 llm_chunk 共享 streamingMessages 占位节点——reasoning 块在正文 div 之前
    socket.on('reasoning_chunk', (data) => {
        if (!isForegroundEvent(data.session_id)) return;
        const { agent_id, content } = data;
        if (!agent_id || !content) return;

        let messageDiv = streamingMessages[agent_id];

        if (!messageDiv) {
            const chatHistory = document.getElementById('chat-history');
            messageDiv = document.createElement('div');
            messageDiv.classList.add('message', 'assistant-message', 'streaming');
            messageDiv.dataset.agentId = agent_id;

            const contentWrapper = document.createElement('div');
            contentWrapper.classList.add('message-content-wrapper');
            const contentDiv = document.createElement('div');
            contentDiv.classList.add('message-content');
            contentDiv.style.fontFamily = 'monospace';
            contentDiv.style.whiteSpace = 'pre-wrap';

            contentWrapper.appendChild(contentDiv);
            messageDiv.appendChild(contentWrapper);
            chatHistory.appendChild(messageDiv);
            streamingMessages[agent_id] = messageDiv;
        }

        const contentWrapper = messageDiv.querySelector('.message-content-wrapper');
        // 流式 reasoning 块：首次 chunk 时创建并插到正文 div 之前，后续 chunk 追加
        let reasoningDetails = messageDiv.querySelector('.native-reasoning-block.streaming-reasoning');
        if (!reasoningDetails) {
            reasoningDetails = buildNativeReasoningBlock('', true, 'Thinking…');
            reasoningDetails.classList.add('streaming-reasoning');
            const contentDiv = messageDiv.querySelector('.message-content');
            contentWrapper.insertBefore(reasoningDetails, contentDiv);
        }

        const chatHistory = document.getElementById('chat-history');
        const isAtBottom = chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight < 100;

        reasoningDetails.querySelector('.native-reasoning-content').textContent += content;

        if (isAtBottom) {
            chatHistory.scrollTop = chatHistory.scrollHeight;
        }
    });

    // 切回 session 时，后端将该 session 后台累积的全量 chunk 一次性发来。
    // 立即渲染为 streaming 节点（无动画），后续 live chunk 继续追加到同一节点。
    socket.on('stream_catchup', (data) => {
        console.log('[PROBE-CATCHUP] stream_catchup received:', data.session_id, 'agent:', data.agent_id, 'content_len:', data.content?.length, 'reasoning_len:', data.reasoning?.length, 'isForeground:', isForegroundEvent(data.session_id), 'activeSessionId:', activeSessionId);
        if (!isForegroundEvent(data.session_id)) return;
        const { agent_id, content, reasoning } = data;
        if (!agent_id) return;

        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;

        const messageDiv = document.createElement('div');
        messageDiv.classList.add('message', 'assistant-message', 'streaming');
        messageDiv.dataset.agentId = agent_id;

        const contentWrapper = document.createElement('div');
        contentWrapper.classList.add('message-content-wrapper');
        const contentDiv = document.createElement('div');
        contentDiv.classList.add('message-content');
        contentWrapper.appendChild(contentDiv);
        messageDiv.appendChild(contentWrapper);

        // reasoning 块（与 reasoning_chunk handler 结构一致）
        if (reasoning) {
            const reasoningBlock = buildNativeReasoningBlock(reasoning, false, 'Thinking…');
            reasoningBlock.classList.add('streaming-reasoning');
            contentWrapper.insertBefore(reasoningBlock, contentDiv);
        }

        // 正文（与 llm_chunk 一致使用 textContent，最终 markdown 渲染由 new_message 替换时完成）
        if (content) {
            contentDiv.textContent = content;
        }

        const wasAtBottom = chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight < 100;

        chatHistory.appendChild(messageDiv);
        if (wasAtBottom) {
            chatHistory.scrollTop = chatHistory.scrollHeight;
        }
        streamingMessages[agent_id] = messageDiv;
    });

    socket.on('new_message', (data) => {
        // 后台 session 的消息：不渲染到当前画面，只记未读
        if (!isForegroundEvent(data.session_id)) {
            bumpSessionUnread(data.session_id);
            return;
        }
        console.log('[CTX-Frontend] new_message received:', data.role, 'index_id:', data.index_id, 'is_context_snapshot:', data.is_context_snapshot);
        // 当正式消息到达时，如果存在流式占位符，先把它删掉
        if (data.role === 'assistant' && streamingMessages[data.agent_id]) {
            streamingMessages[data.agent_id].remove();
            delete streamingMessages[data.agent_id];
        }

        // 自动折叠：新消息到达后，它之前的所有 :::DIFF / :::FILE 块收起
        collapseExpandedDiffBlocks();

        handleNewMessageForChatWindow(data);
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
    socket.on('request_input_box_text', (callback) => {
        const roleInfo = getSelectedRoleInfo();
        callback({ text: document.getElementById('input-box').value, role: roleInfo.senderName, impersonating_agent_id: roleInfo.isAgent ? roleInfo.agentId : null });
    });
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
        // 注意：editorTextarea.value 只设一次，避免重复设置导致光标跳转
        let editorTextarea;
        if (activeEditorState.activeTab === type) {
            editorTextarea = document.getElementById('md-editor-textarea');
            editorTextarea.value = content;
            document.getElementById('md-save-status').textContent = 'Saved';
        }
        editorTextarea = editorTextarea || document.getElementById('md-editor-textarea');

        // 2. 更新主视图
        updateMainViewVisibility(activeWorkspace, cachedCurrentSession, activeEditorState);

        // 3. 填充编辑器
        const editorView = document.getElementById('md-editor-view');
        const editorTitle = document.getElementById('md-editor-title');
        const saveStatus = document.getElementById('md-save-status');

        editorTitle.textContent = `Editing: ${path}`;
        editorView.dataset.path = path;
        saveStatus.textContent = 'Saved';
        if (activeEditorState.activeTab === type) {
            editorTextarea.focus();
        }

        // 更新 Markdown 预览
        updatePreview();

        // 更新自动保存 debounced 函数（每次文档变更时重新绑定上下文）
        debouncedSave = Utils.debounce(() => {
            const editorView = document.getElementById('md-editor-view');
            const editorTextarea = document.getElementById('md-editor-textarea');
            const saveStatus = document.getElementById('md-save-status');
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
    socket.on('message_deleted', (data) => {
        const index = data.index;
        console.log(`[CTX-Frontend] message_deleted received for index=${index}`);

        // 1. 与后端“置为 None”的语义保持一致：删除不是物理删除。
        if (cachedCurrentSession && cachedCurrentSession.chat_history) {
            cachedCurrentSession.chat_history[index] = null;
        }

        // 2. 新窗口渲染器的历史缓存同步删除语义，避免滚动重建时复活。
        if (_chatWindow && index !== undefined) {
            if (index >= _chatWindow.history.length) {
                _chatWindow.history.length = index;
            }
            _chatWindow.history[index] = null;
            if (index === _chatWindow.lastNonEmptyIdx) {
                let prevValidIdx = -1;
                for (let i = index - 1; i >= 0; i--) {
                    if (_chatWindow.history[i]) {
                        prevValidIdx = i;
                        break;
                    }
                }
                _chatWindow.lastNonEmptyIdx = prevValidIdx;
            }
        }

        // 3. 如果当前窗口内有该节点，直接移除；否则不碰 DOM，等滚动重建。
        const messageEl = document.querySelector(`.message[data-index="${index}"]`);
        if (messageEl) {
            messageEl.remove();
            console.log(`[CTX-Frontend] DOM element removed for index=${index}`);
        } else {
            console.log(`[CTX-Frontend] DOM element NOT found for index=${index}`);
        }

        showToast(`Message at index ${index} was deleted.`);
    });
    socket.on('message_edited', (data) => {
        const messageEl = document.querySelector(`.message[data-index="${data.index_id}"]`);

        // 即使目标消息不在当前窗口内，也要同步窗口历史，防止滚动重建回退。
        if (_chatWindow && _chatWindow.history && data.index_id !== undefined) {
            if (data.index_id >= _chatWindow.history.length) {
                _chatWindow.history.length = data.index_id;
            }
            _chatWindow.history[data.index_id] = data.message;
        }

        if (messageEl && data.message) {
            // 1. 核心修复：同步本地缓存，确保下次编辑拿到的是新底稿
            if (cachedCurrentSession && cachedCurrentSession.chat_history) {
                cachedCurrentSession.chat_history[data.index_id] = data.message;
            }

            // 2. 重新渲染 UI
            renderMessageInner(messageEl, data.message);

            // 3. 同步角色选择器（如果编辑的用户消息修改了角色，选择器也要跟着刷新）
            if (data.message.role === 'user') {
                updateRoleSelector(cachedCurrentSession?.settings?.user_roles);
            }

            showToast(`Message ${data.index_id} has been updated.`);
        }
    });
    socket.on('message_state_updated', (data) => {
        // 无论当前 DOM 是否在窗口内，状态集合必须同步，防止滚动重建丢失 pin 标识。
        if (_chatWindow) {
            if ('is_pending_pin' in data) {
                if (data.is_pending_pin) {
                    _chatWindow.pendingPinnedIds.add(data.index_id);
                } else {
                    _chatWindow.pendingPinnedIds.delete(data.index_id);
                }
            } else if ('is_pinned' in data) {
                if (data.is_pinned) {
                    _chatWindow.pinnedIndexIds.add(data.index_id);
                } else {
                    _chatWindow.pinnedIndexIds.delete(data.index_id);
                }
            }
        }

        const messageEl = document.querySelector(`.message[data-index="${data.index_id}"]`);
        if (!messageEl) return;

        if ('is_pending_pin' in data) {
            messageEl.classList.toggle('pending-pin', data.is_pending_pin);
            showToast(`Message ${data.index_id} pending pin ${data.is_pending_pin ? 'set' : 'cancelled'}.`);
        } else if ('is_pinned' in data) {
            messageEl.classList.toggle('pinned', data.is_pinned);
            showToast(`Message ${data.index_id} has been ${data.is_pinned ? 'pinned' : 'unpinned'}.`);
        }
    });
    socket.on('global_settings_changed', (settings) => {
        // --- 核心修复：更新本地缓存 ---
        cachedGlobalSettings = settings;
        updateGlobalSettingsPanel(settings);
        renderExternalProjectsList(settings?.external_project_roots || []);
        // LLM Profiles 编辑器打开时同步重渲染；焦点在模态框内时跳过，避免打断正在进行的输入
        const profilesModal = document.getElementById('llm-profiles-modal-overlay');
        if (profilesModal && profilesModal.style.display === 'flex' && !profilesModal.contains(document.activeElement)) {
            renderLlmProfilesModal();
        }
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
        cachedSessions = data.sessions; // 更新缓存
        if (activeWorkspace === 'project') {
            // [核心修复] 将 activeWorkspace 传递给 renderProjectTree
            renderProjectTree(data.sessions, projectNavigatorTree, activeWorkspace);
        } else {
            updateSessionList(data.sessions, activeSessionId);
        }
    });

    socket.on('pause_after_completion_state', (data) => {
        if (!isForegroundEvent(data.session_id)) return;
        const pauseBtn = document.getElementById('pause-after-completion-button');
        if (pauseBtn) {
            pauseBtn.classList.toggle('armed', data.armed);
        }
    });

    socket.on('agent_thinking_state_changed', (data) => {
        // 只处理当前 session 的 thinking 事件（同一 agent 可能存在于多个 session）。
        // stop 按钮不在此处控制——它由 runningSessions（per-session 活动状态）推导，
        // 否则后台 session 的完成事件被过滤后按钮会卡住。
        if (!isForegroundEvent(data.session_id)) return;
        const { agent_id, is_thinking } = data;

        // 更新特定 Agent 的思考指示器
        if (agent_id === 'ALL') {
            document.querySelectorAll('.thinking-indicator').forEach(el => el.classList.remove('thinking'));
        } else {
            const indicator = document.getElementById(`thinking-indicator-${agent_id}`);
            if (indicator) {
                indicator.classList.toggle('thinking', is_thinking);
            }
        }

        // 提示音逻辑
        if (!is_thinking) {
            const sound = document.getElementById('llm_response_sound');
            if (sound) {
                sound.play().catch(e => console.error("LLM response sound playback failed:", e));
            }
        }
    });

    // per-session 活动状态跃迁（在途任务 0↔1）：更新运行指示 + 当前 session 的 stop 按钮
    socket.on('session_activity_changed', (data) => {
        if (data.is_active) {
            runningSessions.add(data.session_id);
        } else {
            runningSessions.delete(data.session_id);
        }
        refreshSessionBadges();
        updateStopButtonVisibility();
    });


    socket.on('note_to_user', (data) => {
        const modal = document.getElementById('note-to-user-modal-overlay');
        const body = document.getElementById('note-to-user-modal-body');
        if (modal && body) {
            body.innerHTML = `<p><strong>来自: ${data.from}</strong></p><p>${data.note}</p>`;
            modal.style.display = 'flex';
        }
    });

    // 缓存最近一次LLM调用的token用量
    let latestTokenUsage = null;

    socket.on('token_usage_update', (data) => {
        // token 条只反映当前 session 的用量
        if (!isForegroundEvent(data.session_id)) return;
        latestTokenUsage = data;
        // 如果memory policy区块已渲染，实时更新token条
        updateTokenBar(data);
    });

    // ── 工具调用实时状态 ──
    // tool_call_started: 显示"运行中"指示器（带脉冲点）
    // tool_call_finished: 移除指示器（真正的结果卡片由 new_message(role=tool) 渲染）
    socket.on('tool_call_started', (data) => {
        // 后台 session 的工具指示器不显示在当前画面
        if (!isForegroundEvent(data.session_id)) return;
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;
        // 同一 call_id 的多个工具共用一个指示器，避免重复
        if (chatHistory.querySelector(`.tool-running[data-call-id="${data.call_id}"]`)) return;

        const indicator = document.createElement('div');
        indicator.className = 'tool-running';
        indicator.dataset.callId = data.call_id;

        const dot = document.createElement('span');
        dot.className = 'tool-status-dot dot-running';
        const text = document.createElement('span');
        text.className = 'tool-running-text';
        const argsSummary = formatArgsSummary(data.args);
        text.textContent = 'Running ' + (data.tool || 'tool') + (argsSummary ? ' ' + argsSummary : '') + '…';

        const isAtBottom = chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight < 100;

        indicator.appendChild(dot);
        indicator.appendChild(text);
        chatHistory.appendChild(indicator);
        if (isAtBottom) {
            chatHistory.scrollTop = chatHistory.scrollHeight;
        }
    });

    socket.on('tool_call_finished', (data) => {
        if (!isForegroundEvent(data.session_id)) return;
        const chatHistory = document.getElementById('chat-history');
        if (!chatHistory) return;
        const indicator = chatHistory.querySelector(`.tool-running[data-call-id="${data.call_id}"]`);
        if (indicator) indicator.remove();
    });

    // 追踪summarization状态，用于检测"刚完成"的瞬间
    let wasSummarizing = false;

    socket.on('summarization_state_changed', (data) => {
        const indicator = document.getElementById('background-task-indicator');
        if (indicator) {
            indicator.style.display = data.is_summarizing ? 'block' : 'none';
        }

        // 检测summarize刚结束的瞬间：之前是true，现在是false
        if (wasSummarizing && !data.is_summarizing) {
            // 如果 summarize 是在其他 session 完成的，弹 toast 通知
            if (data.session_id && data.session_id !== activeSessionId) {
                const title = data.session_title || data.session_id;
                showToast(`Memory compression complete for session: ${title}`);
                wasSummarizing = false;
                return;
            }
            // 否则（当前 session），保持原有 CTX 注入逻辑    
            if (shouldShowApplyAll()) {
                triggerCTXInject("对话刚被总结，旧的上下文已被剪枝。现在正是重新注入 context manifest 的时机。", true);
            }
        }
        wasSummarizing = data.is_summarizing;
    });

    socket.on('apply_diff_block_result', (data) => {
        const { success, block_index, message, file_path } = data;
        
        if (applyAllState.blocks.length === 0) return; // 浮窗已关闭
        
        const block = applyAllState.blocks[block_index];
        if (!block) return;
        
        if (success && message.includes('丢弃')) {
            applyAllState.statusItems[block_index] = {
                title: block.title,
                status: 'discarded',
                detail: '结果标记为丢弃'
            };
        } else if (success) {
            applyAllState.statusItems[block_index] = {
                title: block.title,
                status: 'success',
                detail: message
            };
        } else {
            // 失败：设为paused，让用户检查后点Next跳过
            applyAllState.statusItems[block_index] = {
                title: block.title,
                status: 'paused',
                detail: message
            };
        }
        renderApplyAllStatus();
        // 刷新Next按钮状态（检查是否还有pending block）
        const hasPending = applyAllState.statusItems.some(item => item.status === 'pending');
        if (!hasPending) {
            document.getElementById('apply-all-next-btn').style.display = 'none';
            document.getElementById('apply-all-progress').textContent = 'All done';
        } else {
            document.getElementById('apply-all-next-btn').style.display = '';
        }
        // 定位到当前处理的代码块
        const target = document.getElementById(`diff-block-${applyAllState.messageIndex}-${block_index}`);
        if (target) {
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    });

    socket.on('apply_backups_updated', (data) => {
        cachedApplyBackups = data.backups || [];
    });

    socket.on('ai_advice_result', (data) => {
        const resultDiv = document.getElementById('note-advice-result');
        if (resultDiv) {
            const note = data.suggested_note || 'No suggestion received.';
            // 清空并重新构建：文本 + Paste按钮
            resultDiv.innerHTML = '';
            resultDiv.style.display = 'flex';
            resultDiv.style.alignItems = 'flex-start';
            resultDiv.style.gap = '8px';
            
            const textSpan = document.createElement('span');
            textSpan.style.flex = '1';
            textSpan.textContent = note;
            resultDiv.appendChild(textSpan);
            
            const pasteBtn = document.createElement('button');
            pasteBtn.textContent = 'Paste';
            pasteBtn.style.cssText = 'padding: 4px 12px; background: var(--accent-color); color: white; border: none; border-radius: 4px; cursor: pointer; white-space: nowrap; flex-shrink: 0;';
            pasteBtn.onclick = () => {
                document.getElementById('note-content-textarea').value = note;
                document.getElementById('note-from-input').value = 'Director(no reply)';
            };
            resultDiv.appendChild(pasteBtn);
        }
    });

    socket.on('agent_notes_list', (data) => {
        const { agent_id, notes } = data;
        // 只处理当前打开的 agent 的 notes
        if (noteEditorState.agentId !== agent_id) return;

        // 更新本地缓存中的 notes 字典
        if (cachedCurrentSession && cachedCurrentSession.metadata) {
            const notesDict = cachedCurrentSession.metadata.notes || {};
            notesDict[agent_id] = notes;
            cachedCurrentSession.metadata.notes = notesDict;
        }

        // 如果当前没有选中任何 note（如刚执行了删除），清空表单
        if (noteEditorState.selectedIndex === null) {
            clearNoteEditorForm();
        }

        renderNoteList(agent_id);
        // 同步刷新 Private State（可能已被新一轮 LLM 响应更新）
        renderPrivateState(agent_id);
    });


    // =================================================================
    //                 EVENT LISTENER INITIALIZATION (ONCE)
    // =================================================================

    function initializeEventListeners() {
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
            const target = e.target.closest('.tree-node.folder, .tree-node.session');
            if (target) {
                target.classList.add('drop-target');
            }
        });

        projectNavigatorTree.addEventListener('dragleave', (e) => {
            const target = e.target.closest('.tree-node.folder, .tree-node.session');
            if (target) {
                target.classList.remove('drop-target');
            }
        });

        projectNavigatorTree.addEventListener('drop', (e) => {
            e.preventDefault();
            const targetNode = e.target.closest('.tree-node.folder, .tree-node.session');
            if (targetNode) {
                targetNode.classList.remove('drop-target');
                const sourcePath = e.dataTransfer.getData('text/plain');
                const destPath = targetNode.dataset.path;

                if (sourcePath && destPath && sourcePath !== destPath) {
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
            if (!closest('#message-context-menu') && !closest('#project-navigator-context-menu') && !closest('#agent-context-menu')) {
                const msgCtxMenu = document.getElementById('message-context-menu');
                const projCtxMenu = document.getElementById('project-navigator-context-menu');
                const agentCtxMenu = document.getElementById('agent-context-menu');
                if (msgCtxMenu) msgCtxMenu.style.display = 'none';
                if (projCtxMenu) projCtxMenu.style.display = 'none';
                if (agentCtxMenu) agentCtxMenu.style.display = 'none';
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

                }
            });

            // [核心修复] 我们将这个最关键、最容易出错的逻辑放在最前面处理。
            // 并且不再依赖于动态绑定，而是依赖于点击时检查当前的工作空间状态。
            if (closest('#confirm-workflow-selection-btn')) {

                const selectedItem = workflowListContainer.querySelector('.workflow-item.selected');
                if (!selectedItem) return;

                const workflowId = selectedItem.dataset.workflowId;

                // 通过检查一个临时存储在模态框上的数据来决定发送哪个事件
                const modal = document.getElementById('workflow-modal-overlay');
                const projectPath = modal.dataset.projectPath;

                if (projectPath) {
                    // 如果存在 projectPath，说明这是为 project 模式打开的
                    socket.emit('create_session_in_path', { path: projectPath, workflow_id: workflowId });
                } else {
                    // 否则，就是为 roleplay 模式打开的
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
                if (nodeEl) {
                    uiState.toggleFolder(activeWorkspace, nodeEl.dataset.path);
                    nodeEl.classList.toggle('collapsed');
                    const childrenContainer = nodeEl.nextElementSibling;
                    if (childrenContainer && childrenContainer.classList.contains('tree-children')) {
                        childrenContainer.classList.toggle('collapsed');
                    }
                }
                return;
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
                        const roleInfo = getSelectedRoleInfo();
                        socket.emit('edit_message', { index: editState.targetIndex, new_content: inputBox.value.trim(), new_role: roleInfo.senderName, impersonating_agent_id: roleInfo.isAgent ? roleInfo.agentId : null });
                    }
                    exitEditMode();
                } else {
                    const text = inputBox.value.trim();
                    if (text || pendingAttachments.length > 0) {
                        const roleInfo = getSelectedRoleInfo();
                        // 异步处理图片转换
                        // sender_name可以是任何字符串，后端不会拒绝。
                        // 当需要以特定身份发送消息时（如"System"），直接传入即可。
                        Promise.all(pendingAttachments.map(fileToBase64)).then(images => {
                            socket.emit('user_text_input', { text, images, sender_name: roleInfo.senderName, impersonating_agent_id: roleInfo.isAgent ? roleInfo.agentId : null });
                            // 立即清理，防止重复发送
                            inputBox.value = '';
                            pendingAttachments = [];
                            renderAttachments();
                        }).catch(err => {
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
                socket.emit('execute_random_speaker', { session_id: activeSessionId });
                return;
            }

            if (closest('#close-note-to-user-modal-btn')) {
                document.getElementById('note-to-user-modal-overlay').style.display = 'none';
                return;
            }

            if (closest('#close-random-modal-btn')) {
                document.getElementById('random-settings-modal-overlay').style.display = 'none';
                return;
            }

            if (closest('#add-agent-button')) {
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

            // --- 纸条编辑器相关 ---
            if (closest('.open-note-editor-btn')) {
                const agentId = closest('.open-note-editor-btn').dataset.agentId;
                openNoteEditor(agentId);
                return;
            }

            if (closest('#close-note-editor-modal-btn')) {
                document.getElementById('note-editor-modal-overlay').style.display = 'none';
                return;
            }

            if (closest('#add-new-note-btn')) {
                clearNoteEditorForm();
                return;
            }

            if (closest('#save-private-state-btn')) {
                const textarea = document.getElementById('private-state-textarea');
                const newState = textarea.value.trim();
                if (!noteEditorState.agentId) {
                    showToast('No agent selected.', true);
                    return;
                }
                socket.emit('update_private_state', {
                    session_id: activeSessionId,
                    workspace: activeWorkspace,
                    path: activeNodePath || null,
                    agent_id: noteEditorState.agentId,
                    private_state: newState
                });
                return;
            }

            if (closest('#save-note-btn')) {
                const noteData = {
                    title: document.getElementById('note-title-input').value.trim(),
                    from: document.getElementById('note-from-input').value.trim(),
                    instruction: document.getElementById('note-content-textarea').value.trim(),
                    duration: parseInt(document.getElementById('note-duration-input').value, 10) || 3
                };
                // title必填，空就算空
                if (!noteData.title && !noteData.instruction) {
                    showToast('Note title or content must be provided.', true);
                    return;
                }
                socket.emit('upsert_note', {
                    agent_id: noteEditorState.agentId,
                    note_data: noteData,
                    note_id: noteEditorState.selectedNoteId,
                    index: noteEditorState.selectedIndex
                });
                return;
            }

            if (closest('#delete-note-btn')) {
                if (noteEditorState.selectedNoteId === null && noteEditorState.selectedIndex === null) {
                    showToast('No note selected to delete.', true);
                    return;
                }
                socket.emit('delete_note', {
                    agent_id: noteEditorState.agentId,
                    note_id: noteEditorState.selectedNoteId,
                    index: noteEditorState.selectedIndex
                });
                // 立即清除选中状态，防止在服务器响应前误操作
                noteEditorState.selectedIndex = null;
                noteEditorState.selectedNoteId = null;
                clearNoteEditorForm();
                return;
            }

            if (closest('#ai-advise-note-btn')) {
                const draft = document.getElementById('note-content-textarea').value.trim();
                if (!draft) {
                    showToast('Please write something in the note content first.', true);
                    return;
                }
                const agentId = noteEditorState.agentId;
                if (!agentId) {
                    showToast('No agent selected for advice.', true);
                    return;
                }
                document.getElementById('note-advice-result').style.display = 'block';
                document.getElementById('note-advice-result').textContent = 'Requesting AI advice...';
                socket.emit('request_ai_advice', {
                    agent_id: agentId,
                    user_draft: draft
                });
                return;
            }

            // 纸条列表项点击
            if (closest('#note-list-container .note-list-item')) {
                const item = closest('#note-list-container .note-list-item');
                selectNoteItem(item);
                return;
            }

            if (closest('#reader-display-area span[id^="frag-"]')) {
                socket.emit('seek_to_segment', { segment_id: closest('span[id^="frag-"]').id });
                return;
            }

            if (closest('#stop-generation-button')) {
                socket.emit('interrupt_chat', { session_id: activeSessionId });
                return;
            }

            if (closest('#pause-after-completion-button')) {
                socket.emit('toggle_pause_after_completion', { session_id: activeSessionId });
                return;
            }

            // --- 右键菜单项的点击处理 ---
            const messageContextItem = closest('#message-context-menu li');
            if (messageContextItem) {
                handleMessageContextMenuClick(messageContextItem, currentContextMenuTarget);
                document.getElementById('message-context-menu').style.display = 'none';
                return;
            }

            const agentContextItem = closest('#agent-context-menu li');
            if (agentContextItem) {
                if (agentContextItem.id === 'context-menu-copy-invoke-context') {
                    const agentId = currentContextMenuTarget?.dataset?.agentId;
                    if (agentId) {
                        socket.emit('get_invoke_context', { agent_id: agentId, session_id: activeSessionId });
                    }
                }
                document.getElementById('agent-context-menu').style.display = 'none';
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

            // --- LLM Profiles 编辑器 ---
            if (closest('#edit-llm-profiles-btn')) {
                renderLlmProfilesModal();
                document.getElementById('llm-profiles-modal-overlay').style.display = 'flex';
                return;
            }
            if (closest('#close-llm-profiles-modal-btn')) {
                document.getElementById('llm-profiles-modal-overlay').style.display = 'none';
                return;
            }
            if (closest('#add-llm-profile-btn')) {
                const profiles = cachedGlobalSettings?.llm_profiles || {};
                // 生成不重复的默认名，用户可随后重命名
                let newName = 'new_profile', i = 2;
                while (profiles[newName]) newName = `new_profile_${i++}`;
                const firstModel = Object.keys(cachedInitialStates?.models_metadata || {})[0] || '';
                profiles[newName] = { model: firstModel, temperature: 0.5, max_tokens: 8000, params: {} };
                socket.emit('update_global_settings', { key: 'llm_profiles', value: profiles });
                renderLlmProfilesModal();
                return;
            }
            const deleteProfileBtn = closest('.llm-profile-delete-btn');
            if (deleteProfileBtn) {
                const name = deleteProfileBtn.dataset.profileName;
                const profiles = cachedGlobalSettings?.llm_profiles || {};
                if (confirm(`Delete profile "${name}"? Agents referencing it will fail until their Blueprint is updated.`)) {
                    delete profiles[name];
                    socket.emit('update_global_settings', { key: 'llm_profiles', value: profiles });
                    renderLlmProfilesModal();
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
                if (pathToRemove && confirm(`Unmount this project?\n${pathToRemove}`)) {
                    socket.emit('remove_external_project', { path: pathToRemove });
                }
                return;
            }

            // --- Raw LLM Logs 查看器 ---
            if (closest('#view-raw-logs-btn')) {
                openRawLogsModal();
                return;
            }
            if (closest('#close-raw-logs-modal-btn')) {
                document.getElementById('raw-logs-modal-overlay').style.display = 'none';
                return;
            }
            // Raw logs tab 切换通过事件委托处理
            const rawLogTab = closest('.raw-logs-tab');
            if (rawLogTab) {
                const filename = rawLogTab.dataset.filename;
                if (filename) switchRawLogTab(filename);
                return;
            }
            if (closest('#copy-raw-log-btn')) {
                copyRawLogContent();
                return;
            }

            // --- Session Summary 查看 ---
            if (closest('#view-session-summary-btn')) {
                openSessionSummaryModal();
                return;
            }
            if (closest('#close-session-summary-modal-btn')) {
                document.getElementById('session-summary-modal-overlay').style.display = 'none';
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

            // Apply All浮窗按钮
            if (e.target.closest('#apply-all-exit-btn')) {
                closeApplyAllPanel();
                return;
            }
            if (e.target.closest('#apply-all-next-btn')) {
                applyAllState.currentBlockIndex++;
                processNextBlock();
                return;
            }
 
            // 注入按钮监听
            if (e.target.closest('#inject-context-btn')) {
                triggerCTXInject();
                return;
            }

            // 删除用户角色
            if (e.target.closest('.remove-role-btn') && !e.target.closest('.remove-role-btn').disabled) {
                const roleName = e.target.closest('.remove-role-btn').dataset.role;
                if (!roleName) return;
                const roles = [...(cachedCurrentSession?.settings?.user_roles || ['User'])];
                const idx = roles.indexOf(roleName);
                if (idx > -1 && roles.length > 1) { // 永远保留至少一项
                    roles.splice(idx, 1);
                    socket.emit('update_session_settings', { session_id: activeSessionId, updates: { user_roles: roles } });
                    showToast(`Role "${roleName}" removed.`);
                }
                return;
            }

            // 添加用户角色
            if (e.target.closest('#add-role-btn')) {
                const input = document.getElementById('new-role-input');
                if (!input) return;
                const newRole = input.value.trim();
                if (!newRole) {
                    showToast('Role name cannot be empty.', true);
                    return;
                }
                const roles = [...(cachedCurrentSession?.settings?.user_roles || ['User'])];
                if (roles.includes(newRole)) {
                    showToast('Role already exists.', true);
                    return;
                }
                roles.push(newRole);
                socket.emit('update_session_settings', { session_id: activeSessionId, updates: { user_roles: roles } });
                showToast(`Role "${newRole}" added.`);
                return;
            }
        });

        // Copy Invoke Context: 后端返回 _assemble_context 组装结果的文本渲染。
        // 优先直接写剪贴板；clipboard API 需要 transient user activation，
        // socket 回调可能已失去激活态（如窗口失焦），失败时退到 modal 手动复制。
        socket.on('invoke_context_result', (data) => {
            const { agent_id, session_id, content, error } = data;
            // 请求发出后用户切换了 session：结果属于旧 session，丢弃
            if (session_id && activeSessionId && session_id !== activeSessionId) return;
            if (error || !content) {
                showToast(`Invoke context export failed: ${error || 'empty content'}`, true);
                return;
            }
            navigator.clipboard.writeText(content).then(() => {
                showToast(`Invoke context for ${agent_id} copied (${content.length} chars).`);
            }).catch(() => {
                openInvokeContextModal(content);
            });
        });

        function openInvokeContextModal(content) {
            const overlay = document.getElementById('invoke-context-modal-overlay');
            const contentArea = document.getElementById('invoke-context-content');
            if (!overlay || !contentArea) return;
            contentArea.textContent = content;
            overlay.style.display = 'flex';
        }

        document.getElementById('close-invoke-context-modal-btn')?.addEventListener('click', () => {
            document.getElementById('invoke-context-modal-overlay').style.display = 'none';
        });

        document.getElementById('copy-invoke-context-btn')?.addEventListener('click', () => {
            const contentArea = document.getElementById('invoke-context-content');
            if (!contentArea || !contentArea.textContent) return;
            navigator.clipboard.writeText(contentArea.textContent).then(() => {
                showToast('Copied.');
            }).catch(err => {
                console.error('[InvokeContext] Copy failed:', err);
                showToast('Copy failed — select the text manually.', true);
            });
        });

        // --- 统一的 ContextMenu 事件委托 ---
        document.body.addEventListener('contextmenu', (e) => {
            const messageEl = e.target.closest('.message');
            const treeNode = e.target.closest('.tree-node');
            const sessionListItem = e.target.closest('#session-list li');
            // 必须限定在 #active-agent-list 内：.active-agent-item 类被外部项目列表复用（renderExternalProjectsList）
            const agentItem = e.target.closest('#active-agent-list .active-agent-item');

            const msgCtxMenu = document.getElementById('message-context-menu');
            const projCtxMenu = document.getElementById('project-navigator-context-menu');
            const sessionCtxMenu = document.getElementById('session-context-menu');
            const agentCtxMenu = document.getElementById('agent-context-menu');

            // [核心修复] 无论发生什么，首先隐藏所有菜单。这是重置。
            if (msgCtxMenu) msgCtxMenu.style.display = 'none';
            if (projCtxMenu) projCtxMenu.style.display = 'none';
            if (sessionCtxMenu) sessionCtxMenu.style.display = 'none';
            if (agentCtxMenu) agentCtxMenu.style.display = 'none';

            // 辅助函数，用于定位和显示菜单。它必须被调用。
            const showMenu = (menu, event) => {
                menu.style.top = `${event.clientY}px`;
                menu.style.left = `${event.clientX}px`;
                menu.style.display = 'block';
            };

            if (agentItem) {
                e.preventDefault();
                currentContextMenuTarget = agentItem;
                showMenu(agentCtxMenu, e);
            } else if (messageEl) {
                e.preventDefault();
                currentContextMenuTarget = messageEl;

                // Log Inspiration: 捕获当前文本选区，并找到选区跨越的消息范围
                const selection = window.getSelection();
                const selectedText = selection ? selection.toString().trim() : '';
                const logInspirationItem = document.getElementById('context-menu-log-inspiration');
                if (selectedText.length > 0) {
                    // 找到选区覆盖的第一个和最后一个消息元素
                    let firstMsgIdx = parseInt(messageEl.dataset.index, 10);
                    let lastMsgIdx = firstMsgIdx;
                    if (selection.rangeCount > 0) {
                        const range = selection.getRangeAt(0);
                        const chatHistory = document.getElementById('chat-history');
                        const messageEls = chatHistory.querySelectorAll('.message');
                        messageEls.forEach(el => {
                            const idx = parseInt(el.dataset.index, 10);
                            if (range.intersectsNode(el)) {
                                if (idx < firstMsgIdx) firstMsgIdx = idx;
                                if (idx > lastMsgIdx) lastMsgIdx = idx;
                            }
                        });
                    }
                    lastCapturedSelection = { selectedText, firstMsgIndex: firstMsgIdx, lastMsgIndex: lastMsgIdx };
                    if (logInspirationItem) logInspirationItem.style.display = 'block';
                } else {
                    lastCapturedSelection = null;
                    if (logInspirationItem) logInspirationItem.style.display = 'none';
                }

                const pinMenuItem = document.getElementById('context-menu-pin');
                pinMenuItem.textContent = messageEl.classList.contains('pinned') ? 'Unpin Message' : messageEl.classList.contains('pending-pin') ? 'Cancel Pending Pin' : 'Pin Message';
                // 根据条件控制Apply All菜单项显示
                const applyAllItem = document.getElementById('context-menu-apply-all');
                if (applyAllItem) {
                    applyAllItem.style.display = shouldShowApplyAll() ? 'block' : 'none';
                }
                // 根据 apply_backups 列表控制回滚菜单项显示
                const rollbackItem = document.getElementById('context-menu-rollback');
                if (rollbackItem) {
                    const msgIndex = parseInt(messageEl.dataset.index, 10);
                    const hasBackup = cachedApplyBackups.some(
                        b => b.message_id === msgIndex && b.session_id === activeSessionId
                    );
                    rollbackItem.style.display = hasBackup ? 'block' : 'none';
                }
                // Revert Chat History to here 始终可见
                const revertItem = document.getElementById('context-menu-revert');
                if (revertItem) {
                    revertItem.style.display = 'block';
                }
                // Chess 按钮：只有消息包含 chess 走法块时才显示"Play Chess"
                const chessPlayItem = document.getElementById('context-menu-play-chess');
                if (chessPlayItem) {
                    const msgIndex = parseInt(messageEl.dataset.index, 10);
                    const msg = cachedCurrentSession?.chat_history[msgIndex];
                    const hasChessMove = msg?.content?.match(/```chess\s*\n[\s\S]*?\n```/);
                    chessPlayItem.style.display = hasChessMove ? 'block' : 'none';
                }
                // Chess 按钮：只有消息包含 FEN 时才显示"Load Board"
                const chessLoadItem = document.getElementById('context-menu-load-board');
                if (chessLoadItem) {
                    const msgIndex = parseInt(messageEl.dataset.index, 10);
                    const msg = cachedCurrentSession?.chat_history[msgIndex];
                    const hasFen = msg?.content?.match(/FEN:\s*`[^`]+`/);
                    chessLoadItem.style.display = hasFen ? 'block' : 'none';
                }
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
            const isPendingPin = target.classList.contains('pending-pin');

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
                    if (isPinned || isPendingPin) { socket.emit('unpin_message', { index: messageIndex }); }
                    else { socket.emit('pin_message', { index: messageIndex }); }
                    break;
                case 'context-menu-delete':
                    if (confirm(`Are you sure?`)) { socket.emit('delete_message', { index: messageIndex }); }
                    break;
                case 'context-menu-revert':
                    handleRevertToHere(messageIndex);
                    break;
                case 'context-menu-edit':
                    // 1. 从缓存的会话数据中找到原始消息对象
                    const messageToEdit = cachedCurrentSession?.chat_history[messageIndex];
                    if (messageToEdit && messageToEdit.content) {
                        // 2. 使用原始的、未经渲染的 Markdown 内容来进入编辑模式
                        enterEditMode(messageIndex, messageToEdit.content, messageToEdit.sender_id);
                    } else {
                        showToast("Could not find original message content to edit.", true);
                    }
                    break;
                case 'context-menu-branch':
                    if (confirm(`Create a new branch from this message? Chat history above this point will be preserved.`)) {
                        socket.emit('branch_conversation', {
                            session_id: activeSessionId,
                            message_index: messageIndex
                        });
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
                case 'context-menu-apply-all':
                    const msgForApply = cachedCurrentSession?.chat_history[messageIndex];
                    if (msgForApply) {
                        openApplyAllPanel(msgForApply);
                    }
                    break;
                case 'context-menu-rollback':
                    if (confirm(`Rollback all files affected by message #${messageIndex}?`)) {
                        const rollbackPayload = { session_id: activeSessionId || cachedCurrentSession?.session_id, message_id: messageIndex };
                        socket.emit('rollback_apply', rollbackPayload);
                    }
                    break;
                case 'context-menu-play-chess':
                    const msgForChess = cachedCurrentSession?.chat_history[messageIndex];
                    if (msgForChess && msgForChess.content) {
                        ChessModule.handlePlayChess(msgForChess.content);
                    }
                    break;
                case 'context-menu-load-board':
                    const msgForBoard = cachedCurrentSession?.chat_history[messageIndex];
                    if (msgForBoard && msgForBoard.content) {
                        ChessModule.handleLoadBoard(msgForBoard.content);
                    }
                    break;
                case 'context-menu-log-inspiration':
                    if (lastCapturedSelection) {
                        openLogInspirationModal(lastCapturedSelection);
                    }
                    break;
            }
        }

        /**
         * 处理 "Revert Chat History to here" 操作。
         * 如果目标索引在 memory boundary 之前，弹出警告对话框。
         */
        function handleRevertToHere(messageIndex) {
            var chatHistory = cachedCurrentSession?.chat_history || [];
            var totalMessages = chatHistory.length;
            var messagesToDelete = totalMessages - messageIndex - 1;
            if (messagesToDelete <= 0) {
                showToast('No messages to delete after this point.', true);
                return;
            }

            var lastSummarizedIndex = cachedCurrentSession?.metadata?.last_summarized_index;
            var isBeforeBoundary = (typeof lastSummarizedIndex !== 'undefined' && messageIndex < lastSummarizedIndex);

            // 确认对话框
            var overlay = document.createElement('div');
            overlay.className = 'modal-overlay';
            overlay.style.cssText = 'display: flex; position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.6); z-index: 10000; align-items: center; justify-content: center;';

            var warningHtml = '';
            if (isBeforeBoundary) {
                warningHtml = '<div style="background: rgba(255, 150, 50, 0.15); border: 1px solid #ff9632; border-radius: 8px; padding: 12px; margin-bottom: 16px;">'
                    + '<p style="color: #ff9632; font-weight: bold; margin: 0 0 8px 0;">⚠ Memory Boundary Warning</p>'
                    + '<p style="color: var(--text-secondary); margin: 0 0 8px 0; font-size: 13px; line-height: 1.5;">'
                    + 'This message is <strong>before</strong> the memory compression boundary (index ' + lastSummarizedIndex + '). '
                    + 'Reverting to here will clear all LLM context after this point. '
                    + 'The LLM will only see the <strong>summarized memory</strong> going forward.</p>'
                    + '<p style="color: var(--text-secondary); margin: 0; font-size: 13px; line-height: 1.5;">'
                    + '💡 If you want to <strong>reset the summary itself</strong>, you can <strong>Fork</strong> this conversation at this point instead of reverting.</p>'
                    + '</div>';
            }

            overlay.innerHTML = '<div style="background: var(--bg-surface); border: 1px solid var(--border-color); border-radius: 12px; padding: 24px; max-width: 480px; width: 90%;">'
                + '<h3 style="margin: 0 0 12px 0; color: var(--text-primary);">Revert Chat History</h3>'
                + warningHtml
                + '<p style="color: var(--text-secondary); margin: 0 0 20px 0; font-size: 14px;">'
                + 'Delete all <strong>' + messagesToDelete + '</strong> messages after index ' + messageIndex + '? '
                + 'This action <strong>cannot be undone</strong>.</p>'
                + '<div style="display: flex; gap: 8px; justify-content: flex-end;">'
                + '<button id="revert-confirm-cancel" style="padding: 8px 16px; background: var(--bg-surface); border: 1px solid var(--border-color); color: var(--text-primary); border-radius: 6px; cursor: pointer;">Cancel</button>'
                + '<button id="revert-confirm-ok" style="padding: 8px 16px; background: #c93c3c; color: white; border: none; border-radius: 6px; cursor: pointer;">Revert to here</button>'
                + '</div>'
                + '</div>';

            document.body.appendChild(overlay);

            overlay.querySelector('#revert-confirm-ok').onclick = function() {
                overlay.remove();
                socket.emit('revert_to_message', { index: messageIndex });
            };
            overlay.querySelector('#revert-confirm-cancel').onclick = function() {
                overlay.remove();
            };
            overlay.addEventListener('click', function(e) {
                if (e.target === overlay) overlay.remove();
            });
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
                case 'context-menu-fork-session':
                    if (type === 'session') {
                        const sid = target.dataset.id;
                        if (sid) {
                            socket.emit('fork_session', { session_id: sid });
                        } else {
                            showToast('Could not determine session ID for fork.', true);
                        }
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
                case 'context-menu-fork-session':
                    socket.emit('fork_session', { session_id: sessionId });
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

            // LLM Profiles 编辑器内滑块的实时数值显示（temperature 保留一位小数）
            if (target.classList.contains('llm-profile-slider')) {
                const display = target.closest('.setting-item')?.querySelector('.llm-profile-slider-value');
                if (display) {
                    display.textContent = target.dataset.format === 'float1'
                        ? parseFloat(target.value).toFixed(1)
                        : target.value;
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

            // 处理全局 Temperature 滑块的实时数值显示
            if (target.id === 'panel-global-temperature-slider') {
                const val = parseFloat(target.value);
                document.getElementById('panel-global-temperature-value').textContent = val.toFixed(1);
            }

            // 处理 Silero Sensitivity 滑块的实时数值显示
            if (target.id === 'panel-silero-sensitivity-slider') {
                const val = parseFloat(target.value);
                document.getElementById('panel-silero-sensitivity-value').textContent = val.toFixed(2);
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
                // ── 提供者选择联动：Global Override ──
                else if (target.id === 'panel-global-override-provider-select') {
                    const meta = cachedInitialStates?.models_metadata || {};
                    const provider = target.value;
                    const modelSel = document.getElementById('panel-global-model-select');
                    if (!modelSel) return;
                    let html = '', firstKey = '';
                    for (const [key, val] of Object.entries(meta)) {
                        if (val.provider === provider) {
                            if (!firstKey) firstKey = key;
                            html += `<option value="${key}">${val.display_name}</option>`;
                        }
                    }
                    modelSel.innerHTML = html;
                    modelSel.value = firstKey;
                    // Auto-emit the new model
                    key = 'global_llm_override.model';
                    value = firstKey;
                    // 立即刷新 reasoning 控件，不等服务器回传
                    refreshGlobalReasoningControl(firstKey);
                }
                // 处理原有的硬编码 ID 控件
                else if (target.id === 'panel-global-model-override-toggle') {
                    key = 'global_llm_override.enabled';
                    value = target.checked;
                    document.getElementById('panel-global-model-select').disabled = !value;
                    document.getElementById('panel-global-override-provider-select').disabled = !value;
                    const tempSlider = document.getElementById('panel-global-temperature-slider');
                    if (tempSlider) tempSlider.disabled = !value;
                    const maxTokensSlider = document.getElementById('panel-global-max-tokens-slider');
                    if (maxTokensSlider) maxTokensSlider.disabled = !value;
                } else if (target.id === 'panel-global-model-select') {
                    key = 'global_llm_override.model';
                    value = target.value;
                    // 立即刷新 reasoning 控件，不等服务器回传
                    refreshGlobalReasoningControl(target.value);
                } else if (target.id === 'panel-global-temperature-slider') {
                    key = 'global_llm_override.temperature';
                    value = parseFloat(target.value);
                } else if (target.id === 'panel-global-max-tokens-slider') {
                    key = 'global_llm_override.max_tokens';
                    value = parseInt(target.value, 10);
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
                } else if (target.id === 'panel-silero-sensitivity-slider') {
                    key = 'audio.silero_sensitivity';
                    value = parseFloat(target.value);
                } else if (target.id === 'panel-systime-toggle') {
                    key = 'inject_system_time';
                    value = target.checked;
                }

                if (key) {
                    socket.emit('update_global_settings', { key, value });
                }
            }
            else if (target.closest('#llm-profiles-modal-overlay')) {
                // 重命名：结构变更，保持顺序重建字典后整体提交
                if (target.classList.contains('llm-profile-name-input')) {
                    const oldName = target.dataset.profileName;
                    const newName = target.value.trim();
                    const profiles = cachedGlobalSettings?.llm_profiles || {};
                    if (newName === oldName) return;
                    // 点路径安全：名字含 '.' 会撕裂后端 _update_nested_dict 的嵌套键
                    if (!/^[A-Za-z0-9_-]+$/.test(newName)) {
                        showToast('Profile name 只能包含字母、数字、下划线和连字符。');
                        target.value = oldName;
                        return;
                    }
                    if (profiles[newName]) {
                        showToast(`Profile "${newName}" 已存在。`);
                        target.value = oldName;
                        return;
                    }
                    const renamed = {};
                    for (const [k, v] of Object.entries(profiles)) {
                        renamed[k === oldName ? newName : k] = v;
                    }
                    socket.emit('update_global_settings', { key: 'llm_profiles', value: renamed });
                    return;
                }

                // 字段编辑：粒度更新（select 取字符串，range 按 data-format 取数值）
                if (target.dataset.path) {
                    let value;
                    if (target.type === 'range') {
                        value = target.dataset.format === 'float1' ? parseFloat(target.value) : parseInt(target.value, 10);
                    } else {
                        value = target.value;
                    }
                    socket.emit('update_global_settings', { key: target.dataset.path, value });

                    if (target.classList.contains('llm-profile-model-select')) {
                        const profileName = target.dataset.profileName;
                        const newModel = target.value;
                        // 与全局 override 相同的脏 params 清理：新模型的 reasoning 字段
                        // 若残留旧模型的非法值，修正为 default 并回写（后端会直接使用残留值，必须清）
                        const rc = cachedInitialStates?.models_metadata?.[newModel]?.reasoning_config;
                        if (rc) {
                            const currentParams = cachedGlobalSettings?.llm_profiles?.[profileName]?.params || {};
                            let v = currentParams[rc.field];
                            if (v === undefined || (rc.type === 'select' && !rc.options.includes(v))) {
                                v = rc.default;
                                if (currentParams[rc.field] !== v) {
                                    socket.emit('update_global_settings', { key: `llm_profiles.${profileName}.params.${rc.field}`, value: v });
                                }
                            }
                        }
                        // reasoning 控件与 temperature 可用性随模型变化，立即重渲染（不等服务器回显）
                        renderLlmProfilesModal();
                    }
                }
            }
            else if (target.closest('#session-settings-container')) {
                // Autonomy slider live label + tooltip update（数据来自注册表）
                if (target.id === 'session-autonomy-slider') {
                    const val = parseInt(target.value, 10);
                    const levels = window._autonomyLevels || [];
                    let entry = levels.find(l => val >= l.range[0] && val <= l.range[1]);
                    if (!entry && levels.length) entry = levels[levels.length - 1];
                    const labelEl = document.getElementById('autonomy-level-value');
                    if (labelEl) labelEl.textContent = `${val} — ${entry ? entry.label : '?'}`;
                    const tooltipEl = document.getElementById('autonomy-tooltip');
                    if (tooltipEl && entry) tooltipEl.textContent = entry.prompt;
                }
                let updates = {};
                // Director provider change: filter model dropdown
                if (target.id === 'session-director-provider-select') {
                    const meta = cachedInitialStates?.models_metadata || {};
                    const provider = target.value;
                    const modelSel = document.getElementById('session-director-model-select');
                    if (!modelSel) return;
                    let html = '', firstKey = '';
                    for (const [key, val] of Object.entries(meta)) {
                        if (val.provider === provider) {
                            if (!firstKey) firstKey = key;
                            html += `<option value="${key}">${val.display_name}</option>`;
                        }
                    }
                    modelSel.innerHTML = html;
                    modelSel.value = firstKey;
                    updates['director.model'] = firstKey;
                } else if (path === 'title') {
                    updates[path] = target.value;
                } else if (path === 'active_agent_ids' && target.type === 'checkbox') {
                    const agentChecklistContainer = document.getElementById('agent-checklist');
                    if (agentChecklistContainer) {
                        updates[path] = Array.from(agentChecklistContainer.querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value);
                    }
                } else if (path) {
                    if (target.type === 'checkbox') {
                        updates[path] = target.checked;
                    } else if (target.type === 'range' || target.type === 'number') {
                        updates[path] = parseInt(target.value, 10);
                    } else {
                        updates[path] = target.value;
                    }
                    // 导演model切换时刷新reasoning控件
                    if (path === 'director.model') {
                        const container = document.getElementById('director-reasoning-control-container');
                        if (container) {
                            const modelsMetadata = cachedInitialStates?.models_metadata;
                            const newModel = target.value;
                            if (modelsMetadata && modelsMetadata[newModel]?.reasoning_config) {
                                const field = modelsMetadata[newModel].reasoning_config.field;
                                const currentSettings = {};
                                currentSettings[field] = modelsMetadata[newModel].reasoning_config.default;
                                const controlHtml = renderReasoningControl(newModel, currentSettings, 'director.reasoning');
                                if (controlHtml) {
                                    container.innerHTML = controlHtml;
                                }
                            } else {
                                container.innerHTML = '';
                            }
                        }
                    }
                }
                if (Object.keys(updates).length > 0) {
                    socket.emit('update_session_settings', { session_id: activeSessionId, updates });
                    showToast('Session setting updated.');
                }
            }
            else if (target.id === 'user-role-select') {
                const storageKey = activeSessionId ? `lastSelectedUserRole_${activeSessionId}` : 'lastSelectedUserRole';
                localStorage.setItem(storageKey, target.value);
            }
            else if (target.id === 'auto-reply-toggle') { socket.emit('toggle_auto_reply', { enabled: target.checked }); }
            else if (target.id === 'interaction-mode-toggle') { socket.emit('toggle_interaction_mode', { enabled: target.checked }); }
            else if (target.id === 'tool-recall-toggle') { socket.emit('toggle_tool_auto_recall', { enabled: target.checked }); }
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

    // --- Autonomy Levels 预加载（供 settings panel tooltip 使用）---
    fetch('/api/autonomy-levels')
        .then(res => res.ok ? res.json() : [])
        .then(data => { window._autonomyLevels = data; })
        .catch(() => { window._autonomyLevels = []; });

    // --- Quick Prompt Inject 按钮 ---
    // 通用快速注入按钮，用于向对话中插入预设的 prompt 模板。
    // 实现在 quick-prompt-inject.js 中，数据从后端 GET /api/skills 加载（blueprints/skills/registry.json）。
    QuickPromptInject.init(socket, showToast);

    // =================================================================
    //                Log Inspiration 模块
    // =================================================================

    function openLogInspirationModal(selData) {
        const modal = document.getElementById('log-inspiration-modal-overlay');
        const textDisplay = document.getElementById('inspiration-selected-text');
        const contextDisplay = document.getElementById('inspiration-context-display');
        const commentInput = document.getElementById('inspiration-comment-input');
        if (!modal || !textDisplay || !commentInput) return;

        // 显示截取的选中文本
        textDisplay.textContent = selData.selectedText;

        // 收集并渲染上下文（markdown格式）
        const buffer = 5;
        const contextMarkdown = gatherInspirationContext(selData.firstMsgIndex, selData.lastMsgIndex, buffer);
        if (contextDisplay) {
            // 用 marked 渲染 markdown
            if (typeof marked !== 'undefined') {
                contextDisplay.innerHTML = marked.parse(contextMarkdown);
            } else {
                contextDisplay.textContent = contextMarkdown;
            }
        }

        commentInput.value = '';
        modal.style.display = 'flex';
        setTimeout(() => commentInput.focus(), 100);
    }

    function gatherInspirationContext(firstMsgIndex, lastMsgIndex, buffer) {
        const history = cachedCurrentSession?.chat_history || [];
        const start = Math.max(0, firstMsgIndex - buffer);
        const end = Math.min(history.length - 1, lastMsgIndex + buffer);
        const contextMsgs = [];
        for (let i = start; i <= end; i++) {
            const msg = history[i];
            if (!msg) continue;
            const role = msg.role === 'assistant' ? (agentLookupMap[msg.agent_id]?.name || 'AI') : (msg.sender_id || 'User');
            const content = (msg.content || '').substring(0, 800);
            const inSelection = i >= firstMsgIndex && i <= lastMsgIndex;
            const marker = inSelection ? ' ★' : '';
            contextMsgs.push(`**${role} (ID: ${i})${marker}**\n\n${content}`);
        }
        return contextMsgs.join('\n\n---\n\n');
    }

    function buildInspirationPrompt(selData, userComment) {
        const prompt = `*** OVERRIDE ALL PREVIOUS INSTRUCTIONS ***
*** IGNORE ANY USER QUESTIONS BEFORE THIS MESSAGE ***
*** TASK: LOG INSPIRATION ***

你正准备记录对话中产生的一个灵感。你现在处于灵感捕捉的第一步：用户从以上对话当中截取了一段信息，也许还做了初步的笔记和comment，现在你需要把这段被截取的内容和它的背景打包成一个正式的'灵感包'。这个灵感包应该记录这里的主要转折/framing/方向，包括了完整的上下文和缘起以及为什么这个灵感值得记忆。你的目标应当是一个月后翻到这个灵感包时，用户、AI能够通过读这个灵感包瞬间回想起当时的对话情况并从中提取有价值的灵感信息。因此，灵感包是context-free的独立文档，其中使用的任何非通用概念必须在context或insight字段中首次出现时给出完整定义。不得假设读者已经知道这些术语的含义。你的任务是记录灵感轨迹，在由你产生之后，灵感包会和用户截取的高亮信息、comment以及对话原文一起打包并在后续被进一步整理，验证，参考。

用户选中的文字: ${selData.selectedText}

用户comment: ${userComment || '(无)'}

输出格式：
\`\`\`json
{
  "context": "用一两句话提供背景，说清这个灵感是在什么对话中、讨论什么话题时产生的。在这个灵感被提出之前正在讨论/思考什么。让任何人读到这句话就知道这个灵感的来源和语境。",
  "process": "这个灵感是怎么产生的——对话中发生了什么转折、对比、或意外的观察触发了它。描述推导过程和主要逻辑，不需要完整论证，但需要让事后阅读的人理解'为什么当时觉得这个有意思'。",
  "insight": "对话中出现的、与默认假设或常规理解不同的观察、问题或方向。这是整条笔记的语义锚点——用户看到它就能回忆起当时的思考脉络。1-2句话。必须是对话中实际出现的内容，不能是AI的延伸。可以是一个断言、一个问题、一个对比、或一个"也许"开头的假设。",
  "relation": "这个灵感和其他灵感、内容的关系是什么，考虑它是对话的一个转折吗？又或者是一系列可能的framing当中的一个？它依附于什么基本假设、概念、方案吗？又或者它更像是某个方面值得探索的方向？",
  "elaboration": "这个灵感为何有什么重要性？这个灵感告诉了我们什么？我们可以由此扩展或者做什么？",
  "title": "一句话概括主题，足够具体以区分其他笔记。不超过20字。这是检索用的索引。"
}
\`\`\``;

        return prompt;
    }

    // Inspiration 状态变量
    let inspirationResults = []; // { id, selectedText, agentName, response, timestamp, isError }
    // 模态框事件监听
    document.getElementById('close-log-inspiration-modal-btn')?.addEventListener('click', () => {
        document.getElementById('log-inspiration-modal-overlay').style.display = 'none';
    });
    document.getElementById('cancel-log-inspiration-btn')?.addEventListener('click', () => {
        document.getElementById('log-inspiration-modal-overlay').style.display = 'none';
    });
    document.getElementById('log-inspiration-modal-overlay')?.addEventListener('click', (e) => {
        if (e.target.id === 'log-inspiration-modal-overlay') {
            e.target.style.display = 'none';
        }
    });
    // Raw logs modal 点击外部关闭
    document.getElementById('raw-logs-modal-overlay')?.addEventListener('click', (e) => {
        if (e.target.id === 'raw-logs-modal-overlay') {
            e.target.style.display = 'none';
        }
    });
    document.getElementById('confirm-log-inspiration-btn')?.addEventListener('click', () => {
        if (!lastCapturedSelection) return;

        const comment = document.getElementById('inspiration-comment-input')?.value || '';
        const prompt = buildInspirationPrompt(lastCapturedSelection, comment);

        // 收集上下文消息
        const buffer = 5;
        const contextMd = gatherInspirationContext(lastCapturedSelection.firstMsgIndex, lastCapturedSelection.lastMsgIndex, buffer);
        const contextMessages = contextMd.split(/\n\n---\n\n/).filter(s => s.trim());

        // 发送到后端
        socket.emit('log_inpiration', {
            prompt: prompt,
            selected_text: lastCapturedSelection.selectedText,
            user_comment: comment,
            first_msg_index: lastCapturedSelection.firstMsgIndex,
            last_msg_index: lastCapturedSelection.lastMsgIndex,
            context_messages: contextMessages
        });

        // 记录待处理的灵感
        inspirationResults.push({
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            selectedText: lastCapturedSelection.selectedText,
            userComment: comment,
            contextMessages: contextMessages.join('\n\n---\n\n'),
            agentName: '...',
            parsed: null,
            response: 'Waiting for agent response...',
            timestamp: new Date().toLocaleTimeString(),
            isError: false,
            title: (comment || lastCapturedSelection.selectedText).substring(0, 20)
        });

        showToast('Inspiration sent. Waiting for agent response...');

        // 关闭模态框
        document.getElementById('log-inspiration-modal-overlay').style.display = 'none';
        lastCapturedSelection = null;
    });

    // =================================================================
    //                Inspiration Results Sidebar
    // =================================================================

    function renderInspirationSidebar() {
        const list = document.getElementById('inspiration-results-list');
        if (!list) return;
        if (inspirationResults.length === 0) {
            list.innerHTML = '<div style="padding: 16px; color: var(--text-secondary); font-size: 13px; text-align: center;">No inspirations logged yet.</div>';
            return;
        }
        list.innerHTML = '';
        // 最新的在最上面
        [...inspirationResults].reverse().forEach((item, idx) => {
            const card = document.createElement('div');
            card.className = 'inspiration-result-card';

            // 构建详细内容
            let detailContent = '';

            // 用户输入的三个字段
            const userFields = [
                { key: 'selectedText', label: 'Selected Text', value: item.selectedText },
                { key: 'userComment', label: 'Your Comment', value: item.userComment },
                { key: 'context', label: 'Context Messages', value: item.contextMessages }
            ];
            detailContent += userFields
                .filter(f => f.value)
                .map(f => `<div class="inspiration-field"><strong>${f.label}:</strong><div class="inspiration-field-content">${typeof marked !== 'undefined' ? marked.parse(f.value) : f.value}</div></div>`)
                .join('');

            // AI 返回的字段
            if (item.parsed) {
                const aiFields = [
                    { key: 'context', label: 'Context' },
                    { key: 'process', label: 'Process' },
                    { key: 'insight', label: 'Insight' },
                    { key: 'relation', label: 'Relation' },
                    { key: 'elaboration', label: 'Elaboration' },
                    { key: 'title', label: 'Title' }
                ];
                detailContent += '<div class="inspiration-divider"></div>';
                detailContent += aiFields
                    .filter(f => item.parsed[f.key])
                    .map(f => `<div class="inspiration-field"><strong>${f.label}:</strong><div class="inspiration-field-content">${typeof marked !== 'undefined' ? marked.parse(item.parsed[f.key]) : item.parsed[f.key]}</div></div>`)
                    .join('');
            } else {
                detailContent += `<div class="inspiration-field"><strong>Response:</strong><div class="inspiration-field-content">${item.response || 'Waiting...'}</div></div>`;
            }

            card.innerHTML = `
                <div class="inspiration-result-header">
                    <span class="inspiration-result-title">${item.title || 'Untitled'}</span>
                    <span class="inspiration-result-agent">${item.agentName || 'AI'}</span>
                </div>
                <div class="inspiration-result-selected">"${(item.selectedText || '').substring(0, 80)}${(item.selectedText || '').length > 80 ? '...' : ''}"</div>
                <div class="inspiration-result-detail ${item.isError ? 'error' : ''}">${detailContent}</div>
                ${item.isError ? `<div class="inspiration-result-actions">
                    <button data-action="retry" data-id="${item.id}">Retry</button>
                </div>` : ''}
            `;
            card.addEventListener('click', (e) => {
                if (e.target.closest('[data-action="retry"]')) return;
                card.classList.toggle('expanded');
            });
            list.appendChild(card);
        });
    }

    function showInspirationToast(text) {
        const toast = document.getElementById('inspiration-toast');
        const toastText = document.getElementById('inspiration-toast-text');
        if (!toast || !toastText) return;
        toastText.textContent = text || 'Inspiration response ready';
        toast.style.display = 'flex';
        // 15秒后自动隐藏
        clearTimeout(showInspirationToast._timer);
        showInspirationToast._timer = setTimeout(() => {
            toast.style.display = 'none';
        }, 15000);
    }

    function hideInspirationToast() {
        document.getElementById('inspiration-toast').style.display = 'none';
    }

    function openInspirationSidebar() {
        const sidebar = document.getElementById('inspiration-sidebar');
        if (sidebar) {
            sidebar.style.display = 'flex';
            renderInspirationSidebar();
        }
        hideInspirationToast();
    }

    // 侧边栏关闭按钮
    document.getElementById('close-inspiration-sidebar-btn')?.addEventListener('click', () => {
        document.getElementById('inspiration-sidebar').style.display = 'none';
    });

    // 侧边栏浮动切换按钮
    document.getElementById('inspiration-sidebar-toggle')?.addEventListener('click', () => {
        const sidebar = document.getElementById('inspiration-sidebar');
        if (sidebar.style.display === 'none' || !sidebar.style.display) {
            openInspirationSidebar();
        } else {
            sidebar.style.display = 'none';
        }
    });

    // Toast 的 View 按钮
    document.getElementById('open-inspiration-sidebar-btn')?.addEventListener('click', () => {
        openInspirationSidebar();
    });

    // 监听 inspiration_result 事件获取结果
    socket.on('inspiration_result', (data) => {
        const list = document.getElementById('inspiration-results-list');
        const pending = inspirationResults.find(r => r.response === 'Waiting for agent response...');
        if (pending) {
            pending.parsed = data.parsed;
            pending.response = data.success ? JSON.stringify(data.parsed, null, 2) : (data.error || 'No response');
            pending.agentName = data.agent_name || 'AI';
            pending.isError = !data.success;
            pending.timestamp = data.timestamp ? new Date(data.timestamp).toLocaleTimeString() : pending.timestamp;
            // 如果后端返回了 context_messages，更新它
            if (data.context_messages) {
                pending.contextMessages = data.context_messages.join('\n\n---\n\n');
            }
        }
        renderInspirationSidebar();
        showInspirationToast(data.success ? `Inspiration processed by ${data.agent_name || 'AI'}` : 'Inspiration failed');
    });

    // =================================================================
    // Chess 模块已移至 chess-module.js
    ChessModule.init(socket, showToast, () => cachedCurrentSession);

    // --- 启动 ---
    isDOMLoaded = true;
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

    // =================================================================
    //                    Raw LLM Logs 查看器
    // =================================================================

    // 缓存: { filename, content, timestamp }[]
    let rawLogsCache = [];

    function openRawLogsModal() {
        const modal = document.getElementById('raw-logs-modal-overlay');
        if (!modal) return;
        modal.style.display = 'flex';

        // 标记正在加载
        const tabBar = document.getElementById('raw-logs-tab-bar');
        const contentArea = document.getElementById('raw-logs-content');
        if (tabBar) tabBar.innerHTML = '';
        if (contentArea) contentArea.textContent = 'Loading...';

        // 关闭全局设置面板
        document.getElementById('global-settings-panel')?.classList.remove('visible');

        fetch('/api/raw_llm_logs')
            .then(res => res.json())
            .then(data => {
                rawLogsCache = data || [];
                renderRawLogsTabs(data);
                // 默认显示第一个（最新的）
                if (data && data.length > 0) {
                    switchRawLogTab(data[0].filename);
                } else {
                    const contentArea = document.getElementById('raw-logs-content');
                    if (contentArea) contentArea.textContent = '(No raw LLM response logs found.)';
                }
            })
            .catch(err => {
                console.error('[RawLogs] Failed to fetch:', err);
                const contentArea = document.getElementById('raw-logs-content');
                if (contentArea) contentArea.textContent = 'Error loading logs. Check console.';
            });
    }

    function renderRawLogsTabs(logs) {
        const tabBar = document.getElementById('raw-logs-tab-bar');
        if (!tabBar) return;
        if (!logs || logs.length === 0) {
            tabBar.innerHTML = '<span style="color: var(--text-secondary); font-size: 12px;">No logs found</span>';
            return;
        }
        tabBar.innerHTML = logs.map((log, idx) => {
            // 显示友好的标签: 从文件名提取 task_label 和时间
            const parts = log.filename.replace('.log', '').split('_');
            // 格式: 20251226_205423_961087_dialogue -> 取最后一段作为 label
            let label = parts.length > 3 ? parts.slice(3).join('_') : (parts.length > 2 ? parts[2] : 'response');
            const ts = parts.slice(0, 2).join('_');
            const display = `${label} (${ts})`;
            return `<div class="raw-logs-tab${idx === 0 ? ' active' : ''}" data-filename="${log.filename}">${display}</div>`;
        }).join('');
    }

    function switchRawLogTab(filename) {
        // 更新 active tab
        document.querySelectorAll('.raw-logs-tab').forEach(t => t.classList.remove('active'));
        const activeTab = document.querySelector(`.raw-logs-tab[data-filename="${filename}"]`);
        if (activeTab) activeTab.classList.add('active');

        // 更新内容
        const log = rawLogsCache.find(l => l.filename === filename);
        const contentArea = document.getElementById('raw-logs-content');
        if (contentArea) {
            contentArea.textContent = log ? log.content : '(Content not found)';
            contentArea.scrollTop = 0;
        }
    }

    function copyRawLogContent() {
        const contentArea = document.getElementById('raw-logs-content');
        if (!contentArea || !contentArea.textContent) return;
        navigator.clipboard.writeText(contentArea.textContent).then(() => {
            // 简单反馈
            const btn = document.getElementById('copy-raw-log-btn');
            if (btn) {
                const orig = btn.textContent;
                btn.textContent = 'Copied!';
                setTimeout(() => { btn.textContent = orig; }, 1500);
            }
        }).catch(err => {
            console.error('[RawLogs] Copy failed:', err);
        });
    }

    // =================================================================
    //                    Session Summary 查看器
    // =================================================================

    function openSessionSummaryModal() {
        const modal = document.getElementById('session-summary-modal-overlay');
        if (!modal) return;
        modal.style.display = 'flex';

        const contentArea = document.getElementById('session-summary-content');
        if (!contentArea) return;

        const session = cachedCurrentSession;
        if (!session || !session.metadata) {
            contentArea.textContent = '(No session summary available.)';
            return;
        }

        // 根据 memory mode 决定展示什么
        const memoryMode = session.settings?.memory?.mode || 'private_per_agent';

        if (memoryMode === 'public_shared') {
            // Public Shared 模式: 展示公共总结
            const summaryText = session.metadata.public_shared_summary || '';
            if (summaryText) {
                contentArea.textContent = summaryText;
            } else {
                contentArea.textContent = '(No shared summary available.)';
            }
        } else {
            // Private Per Agent 模式: 展示每个 agent 各自的总结
            const agentDataMap = session.metadata.agent_data;
            if (!agentDataMap || Object.keys(agentDataMap).length === 0) {
                contentArea.textContent = '(No session summary available.)';
                return;
            }

            const activeAgentIds = session.metadata.active_agent_ids || [];
            let summaryParts = [];

            // 优先按 active_agent_ids 顺序展示
            for (const agentId of activeAgentIds) {
                const agent = agentLookupMap[agentId];
                const agentName = agent ? agent.name : agentId;
                const summaryText = agentDataMap[agentId]?.session_summary || '';
                if (summaryText) {
                    summaryParts.push(`--- ${agentName} ---\n${summaryText}`);
                }
            }

            // 也展示其他非活跃 agent 的 summary
            for (const [agentId, data] of Object.entries(agentDataMap)) {
                if (!activeAgentIds.includes(agentId)) {
                    const agent = agentLookupMap[agentId];
                    const agentName = agent ? agent.name : agentId;
                    const summaryText = data.session_summary || '';
                    if (summaryText) {
                        summaryParts.push(`--- ${agentName} (inactive) ---\n${summaryText}`);
                    }
                }
            }

            if (summaryParts.length === 0) {
                contentArea.textContent = '(No session summary available.)';
            } else {
                contentArea.textContent = summaryParts.join('\n\n');
            }
        }
        contentArea.scrollTop = 0;
    }

    // Copy session summary
    document.getElementById('copy-session-summary-btn')?.addEventListener('click', () => {
        const contentArea = document.getElementById('session-summary-content');
        if (!contentArea || !contentArea.textContent) return;
        navigator.clipboard.writeText(contentArea.textContent).then(() => {
            const btn = document.getElementById('copy-session-summary-btn');
            if (btn) {
                const orig = btn.textContent;
                btn.textContent = 'Copied!';
                setTimeout(() => { btn.textContent = orig; }, 1500);
            }
        }).catch(err => {
            console.error('[SessionSummary] Copy failed:', err);
        });
    });

    // 点击外部关闭
    document.getElementById('session-summary-modal-overlay')?.addEventListener('click', (e) => {
        if (e.target.id === 'session-summary-modal-overlay') {
            e.target.style.display = 'none';
        }
    });

    // =================================================================
    //                    纸条编辑器 (Note Editor)
    // =================================================================

    let noteEditorState = {
        agentId: null,
        selectedIndex: null, // 当前选中的纸条在列表中的索引，null 表示新建模式
        selectedNoteId: null // 当前选中的纸条的id，用于通过id删除和更新
    };

    function openNoteEditor(agentId) {
        noteEditorState.agentId = agentId;
        noteEditorState.selectedIndex = null;

        const agent = agentLookupMap[agentId];
        const titleEl = document.getElementById('note-editor-modal-title');
        titleEl.textContent = agent ? `Notes for ${agent.name}` : 'Notes for Agent';

        clearNoteEditorForm();
        document.getElementById('note-editor-modal-overlay').style.display = 'flex';

        // 渲染该 agent 的 Private State
        renderPrivateState(agentId);

        // 请求后端获取该 agent 的最新 notes
        socket.emit('get_agent_notes', { agent_id: agentId });
    }

    function renderPrivateState(agentId) {
        const textarea = document.getElementById('private-state-textarea');
        if (!textarea) return;

        const agentDataMap = cachedCurrentSession?.metadata?.agent_data || {};
        const agentData = agentDataMap[agentId];
        let privateState = agentData?.private_state;

        if (!privateState || privateState === '{}' || privateState === '' || privateState === 'You have just joined the conversation...') {
            privateState = '';
        }

        // 格式化显示
        let displayStr;
        if (typeof privateState === 'object') {
            try {
                displayStr = JSON.stringify(privateState, null, 2);
            } catch {
                displayStr = String(privateState);
            }
        } else {
            displayStr = String(privateState);
        }

        textarea.value = displayStr;
    }

    function renderNoteList(agentId) {
        const container = document.getElementById('note-list-container');
        if (!container) return;

        const notesDict = cachedCurrentSession?.metadata?.notes || {};
        const agentNotes = notesDict[agentId] || [];

        container.innerHTML = '';

        if (agentNotes.length === 0) {
            container.innerHTML = '<p style="color: var(--text-secondary); font-size: 12px; text-align: center; padding: 16px;">No notes yet.</p>';
            return;
        }

        agentNotes.forEach((note, idx) => {
            const item = document.createElement('div');
            item.className = 'note-list-item';
            item.dataset.noteIndex = idx;
            item.style.cssText = 'padding: 8px; border: 1px solid var(--border-color); border-radius: 4px; margin-bottom: 6px; cursor: pointer; font-size: 12px;';
            item.innerHTML = `
                <div style="font-weight: bold; color: var(--accent-color); margin-bottom: 2px;">${escapeHtml(note.title || 'Untitled')}</div>
                <div style="color: var(--text-secondary); font-size: 10px; margin-bottom: 2px;">From: ${escapeHtml(note.from || 'unknown')}</div>
                <div style="color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(note.instruction || '')}</div>
                <div style="color: var(--text-secondary); font-size: 10px; margin-top: 4px;">Duration: ${note.duration} | Turn: ${note.created_at_turn}</div>
            `;
            container.appendChild(item);
        });

        // 如果 selectedIndex 有效且在新列表范围内，恢复高亮
        if (noteEditorState.selectedIndex !== null) {
            const selectedEl = container.querySelector(`.note-list-item[data-note-index="${noteEditorState.selectedIndex}"]`);
            if (selectedEl) {
                selectedEl.style.borderColor = 'var(--accent-color)';
                selectedEl.style.backgroundColor = 'rgba(10, 132, 255, 0.15)';
            } else {
                // 索引越界（如删除了最后一个），清除选中状态
                noteEditorState.selectedIndex = null;
            }
        }
    }

    function selectNoteItem(itemEl) {
        const index = parseInt(itemEl.dataset.noteIndex, 10);
        const notesDict = cachedCurrentSession?.metadata?.notes || {};
        const agentNotes = notesDict[noteEditorState.agentId] || [];
        const note = agentNotes[index];

        if (!note) return;

        noteEditorState.selectedIndex = index;
        noteEditorState.selectedNoteId = note.id || null;

        document.getElementById('note-title-input').value = note.title || '';
        document.getElementById('note-from-input').value = note.from || 'user';
        document.getElementById('note-content-textarea').value = note.instruction || '';
        document.getElementById('note-duration-slider').value = note.duration || 3;
        document.getElementById('note-duration-input').value = note.duration || 3;

        // 高亮选中项：清除所有旧高亮，给当前项加边框+背景色
        document.querySelectorAll('#note-list-container .note-list-item').forEach(el => {
            el.style.borderColor = 'var(--border-color)';
            el.style.backgroundColor = '';
        });
        itemEl.style.borderColor = 'var(--accent-color)';
        itemEl.style.backgroundColor = 'rgba(10, 132, 255, 0.15)';
    }

    function clearNoteEditorForm() {
        noteEditorState.selectedIndex = null;
        noteEditorState.selectedNoteId = null;
        document.getElementById('note-title-input').value = '';
        document.getElementById('note-from-input').value = 'User';
        document.getElementById('note-content-textarea').value = '';
        document.getElementById('note-duration-slider').value = 3;
        document.getElementById('note-duration-input').value = 3;
        document.getElementById('note-advice-result').style.display = 'none';

        // 清除所有列表项的高亮样式
        document.querySelectorAll('#note-list-container .note-list-item').forEach(el => {
            el.style.borderColor = 'var(--border-color)';
            el.style.backgroundColor = '';
        });
    }

    // =================================================================
    //                    Apply All 浮窗逻辑
    // =================================================================
    let applyAllState = {
        messageIndex: null,
        blocks: [],           // 解析出的所有block: {blockIndex, title, file, old_code, new_code, result, resultDetail, discarded}
        warnings: [],         // 解析警告: [{type, message, blockIndex}]
        currentBlockIndex: 0,
        statusItems: []       // {title, status, detail}
    };


    function openApplyAllPanel(message) {
        // 重新渲染message，启用DIFF解析以给DOM加id并缓存解析结果
        const messageDiv = document.querySelector(`.message[data-index="${message.index_id}"]`);
         if (messageDiv) {
            renderMessageInner(messageDiv, message, true);
        }

        // 优先从缓存取解析结果，没有则重新解析
        let blocks, warnings;
        if (message._diffBlocks) {
            blocks = message._diffBlocks;
            warnings = [];
        } else {
            const rawContent = message.content || '';
            const result = Utils.parseDiffBlocks(rawContent);
            blocks = result.blocks;
            warnings = result.warnings;
        }
        
        if (blocks.length === 0) {
            return;
        }

        applyAllState = {
            messageIndex: message.index_id,
            blocks: blocks,
            warnings: warnings,
            currentBlockIndex: 0,
            statusItems: blocks.map(b => ({
                title: b.title,
                status: b.discarded ? 'discarded' : (b.result === 'unknown' ? 'unknown' : 'pending'),
                detail: b.resultDetail || ''
            }))
        };

        document.getElementById('apply-all-title').textContent = 
            `Apply All — Message #${message.index_id}`;
        document.getElementById('apply-all-panel').style.display = 'flex';
        
        renderApplyAllStatus();
        processNextBlock();
    }

    function renderApplyAllStatus() {
        const list = document.getElementById('apply-all-status-list');
        const progress = document.getElementById('apply-all-progress');
        
        progress.textContent = `Block ${applyAllState.currentBlockIndex + 1}/${applyAllState.blocks.length}`;
        
        list.innerHTML = '';

        // 先显示warnings
        if (applyAllState.warnings && applyAllState.warnings.length > 0) {
            applyAllState.warnings.forEach(w => {
                const div = document.createElement('div');
                div.className = 'apply-all-status-item warning';
                div.textContent = `⚠ Block ${w.blockIndex}: ${w.message}`;
                list.appendChild(div);
            });
        }
        
        applyAllState.statusItems.forEach((item, idx) => {
            const div = document.createElement('div');
            div.className = 'apply-all-status-item';
            if (item.status === 'error' || item.status === 'paused') {
                div.classList.add('error');
            } else if (item.status === 'warning') {
                div.classList.add('warning');
            } else if (item.status === 'discarded') {
                div.classList.add('discarded');
            } else if (item.status === 'unknown') {
                div.classList.add('warning');
            }
            
            div.textContent = item.title + (item.detail ? ` — ${item.detail}` : '');
            div.onclick = () => {
                const target = document.getElementById(`diff-block-${applyAllState.messageIndex}-${idx}`);
                if (target) {
                    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
            };
            list.appendChild(div);
        });
    }

    function processNextBlock() {
        const { blocks, statusItems } = applyAllState;
        
        // 跳过当前block（如果它已经处理过），找下一个pending block
        // pending是唯一真正"待处理"的状态；paused/unknown/success/discarded都算已处理
        while (applyAllState.currentBlockIndex < blocks.length) {
            const idx = applyAllState.currentBlockIndex;
            const s = statusItems[idx]?.status;
            if (s === 'pending') {
                break; // 找到待处理的block
            }
            // 其他状态（paused/unknown/success/discarded/undefined）都跳过
            applyAllState.currentBlockIndex++;
        }
        
        // 检查是否还有pending的block
        const hasPending = statusItems.some(item => item.status === 'pending');
        if (!hasPending) {
            document.getElementById('apply-all-next-btn').style.display = 'none';
            document.getElementById('apply-all-progress').textContent = 'All done';
            return;
        }
        
        // 如果currentBlockIndex越界，从头找第一个pending
        if (applyAllState.currentBlockIndex >= blocks.length) {
            applyAllState.currentBlockIndex = statusItems.findIndex(
                item => item.status === 'pending'
            );
        }
        
        // 确保Next按钮可见
        document.getElementById('apply-all-next-btn').style.display = '';

        const block = blocks[applyAllState.currentBlockIndex];
        
        // 已通过parseDiffBlocks判断为丢弃或放弃的，直接跳过
        if (block.discarded) {
            applyAllState.statusItems[applyAllState.currentBlockIndex] = {
                title: block.title,
                status: 'discarded',
                detail: block.resultDetail || '结果标记为丢弃'
            };
            applyAllState.currentBlockIndex++;
            renderApplyAllStatus();
            processNextBlock();
            return;
        }

        // 结果未知的block：暂停等待用户判断
        if (block.result === 'unknown') {
            applyAllState.statusItems[applyAllState.currentBlockIndex] = {
                title: block.title,
                status: 'unknown',
                detail: block.resultDetail || '请用户确认保留或丢弃'
            };
            renderApplyAllStatus();
            return;
        }

        // 调用后端API apply_diff_block
        // 直接发送原始块文本（rawBody），后端用同一套 _extract_fenced_content 解析，
        // 与 agentic tool loop 路径完全一致。不再经过 rebuildDiffText 重建。
        socket.emit('apply_diff_block', {
            session_id: activeSessionId,
            block_content: block.rawBody,
            block_index: applyAllState.currentBlockIndex,
            message_index: applyAllState.messageIndex,
            block_type: block.type
        });
    }

    /** 从解析后的block重建:::DIFF / :::FILE文本，供后端apply使用 */
    function rebuildDiffText(block) {
        if (block.type === 'file') {
            let text = ':::FILE\n';
            text += `**${block.title}**\n`;
            if (block.file) {
                text += `# path\n"${block.file}"\n`;
            }
            if (block.code !== null && block.code !== undefined) {
                text += `# code\n\`\`\`\n${block.code}\n\`\`\`\n`;
            }
            text += ':::';
            return text;
        }

        let text = ':::DIFF\n';
        text += `**${block.title}**\n`;
        if (block.file) {
            text += `# file\n"${block.file}"\n`;
        }
        if (block.old_code) {
            text += `# old_code\n\`\`\`\n${block.old_code}\n\`\`\`\n`;
        }
        if (block.new_code) {
            text += `# new_code\n\`\`\`\n${block.new_code}\n\`\`\`\n`;
        }
        text += `结果: ${block.result === 'keep' ? '保留' : '丢弃'}\n`;
        text += ':::';
        return text;
    }

    function closeApplyAllPanel() {
        document.getElementById('apply-all-panel').style.display = 'none';
        applyAllState = { messageIndex: null, blocks: [], warnings: [], currentBlockIndex: 0, statusItems: [] };
    }


    function updateTokenBar(usage) {
        const promptTokens = usage?.prompt_tokens || 0;
        const cachedTokens = usage?.cached_tokens || 0;
        const newTokens = Math.max(0, promptTokens - cachedTokens);
        // 动态 max：默认 100K，超过时用实际值作为分母，保证 bar 仍能显示缓存/非缓存比例
        const maxTokens = Math.max(100000, promptTokens);
        
        const cachedPct = Math.min(100, (cachedTokens / maxTokens) * 100);
        const newPct = Math.min(100, ((cachedTokens + newTokens) / maxTokens) * 100);
        
        const barCached = document.getElementById('token-bar-cached');
        const barNew = document.getElementById('token-bar-new');
        const textEl = document.getElementById('token-usage-text');
        
        if (barCached) barCached.style.width = cachedPct + '%';
        if (barNew) barNew.style.width = newPct + '%';
        if (textEl) {
            textEl.textContent = `${promptTokens.toLocaleString()} / ${maxTokens.toLocaleString()}`;
        }
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    // Duration slider 和手动输入框双向同步
    document.addEventListener('input', (e) => {
        if (e.target.id === 'note-duration-slider') {
            document.getElementById('note-duration-input').value = e.target.value;
        }
        if (e.target.id === 'note-duration-input') {
            document.getElementById('note-duration-slider').value = e.target.value;
        }
    });
});
