window.MessageRenderer = window.MessageRenderer || {};

/* ──────────── Mermaid 渲染结果缓存 ────────────
 * key: diagram 源码（已 trim），value: 处理完成的 SVG HTML 字符串。
 *
 * 背景：编辑器实时预览在每次按键时整体重建 preview.innerHTML。若每次都把已渲染
 * 的图退回空占位符、再交给 MutationObserver 异步重渲，预览高度会先坍缩（占位符
 * 仅有 padding）后膨胀（SVG 回填），scrollTop 在坍缩瞬间被浏览器 clamp 到坍缩
 * 后的底部——表现为"打一个字就被卷到最底下"。
 * 因此：diagram 源码未变时直接复用缓存的 SVG，预览高度稳定，滚动位置由浏览器
 * 自然保持；没有新占位符产生，MutationObserver 也不会被触发。
 */
var mermaidRenderCache = new Map();

/**
 * 渲染消息内容为安全的、带语法高亮的 HTML 字符串。
 * 纯字符串管线：Mermaid → Markdown → KaTeX → 高亮 → 清洗。
 * 
 * Mermaid 图表以占位符 `<div class="mermaid-placeholder">` 嵌入，
 * 由模块内部 MutationObserver 自动转为 SVG，调用方无需任何后处理。
 * 
 * @param {string} rawContent - 原始 Markdown 文本
 * @returns {string} 安全的 HTML 字符串
 */
window.MessageRenderer.renderContent = function(rawContent) {
    if (!rawContent) return '';
    
    var placeholders = [];
    var mermaidBlocks = [];

    // 0. 提取 Mermaid 代码块：在 marked 解析之前隔离
    var processed = rawContent.replace(/```mermaid\s*\n?([\s\S]*?)```/g, function(match, diagram) {
        var id = '@@@MERMAID_PLACEHOLDER_' + mermaidBlocks.length + '@@@';
        mermaidBlocks.push({ id: id, diagram: diagram.trim() });
        return id;
    });

    // 0.5 提取 METADATA 信封块（必须在代码块保护之前，因为内部含 ```json 围栏）
    var metadataBlocks = [];
    processed = processed.replace(
        /(?:<{1,3}|\[{2,3}|:{3})\s*METADATA\s*(?:>{1,3}|\]{2,3}|:{3})\s*\n([\s\S]*?)\n\s*(?:<{1,3}|\[{2,3}|:{3})\s*[/\\]\s*METADATA\s*(?:>{1,3}|\]{2,3}|:{3})/g,
        function(fullMatch, inner) {
            var id = '@@@METADATA_PLACEHOLDER_' + metadataBlocks.length + '@@@';
            metadataBlocks.push({ id: id, full: fullMatch, inner: inner });
            return id;
        }
    );

    // 1. 保护代码块（嵌套围栏感知）
    // 逐行深度追踪替代非贪婪正则：```lang → depth++，独立 ``` → depth--，
    // depth 归零时为外层关闭。整个围栏块（含嵌套）作为完整单元被 placeholder 保护。
    // 行内代码（`...`）仍用正则处理（不存在嵌套问题）。
    processed = (function protectCodeBlocks(text) {
        var lines = text.split('\n');
        var result = [];
        var i = 0;
        while (i < lines.length) {
            var trimmed = lines[i].trim();
            if (trimmed.startsWith('```')) {
                // 围栏开启：收集整个块（含嵌套）直到 depth 归零
                var blockLines = [lines[i]];
                var depth = 1;
                i++;
                while (i < lines.length && depth > 0) {
                    var lt = lines[i].trim();
                    if (lt.startsWith('```')) {
                        var after = lt.substring(3).trim();
                        if (after && /^[a-zA-Z0-9]/.test(after)) {
                            depth++;
                        } else {
                            depth--;
                        }
                    }
                    blockLines.push(lines[i]);
                    i++;
                }
                var blockText = blockLines.join('\n');
                var id = '@@@CODE_PLACEHOLDER_' + placeholders.length + '@@@';
                placeholders.push({ id: id, content: blockText, type: 'code' });
                result.push(id);
            } else {
                // 非围栏行：保护行内代码
                var line = lines[i].replace(/`[^`\n]+`/g, function(m) {
                    var id = '@@@CODE_PLACEHOLDER_' + placeholders.length + '@@@';
                    placeholders.push({ id: id, content: m, type: 'code' });
                    return id;
                });
                result.push(line);
                i++;
            }
        }
        return result.join('\n');
    })(processed);

    // 2. 提取块级公式 $$...$$
    processed = processed.replace(/\$\$\s*([\s\S]+?)\s*\$\$/g, (match, formula) => {
        try { katex.renderToString(formula, { throwOnError: true, displayMode: true }); }
        catch (e) { return match; }
        var id = '@@@MATH_BLOCK_' + placeholders.length + '@@@';
        placeholders.push({ id, content: formula, type: 'math', display: true });
        return id;
    });

    // 3. 提取行内公式 $...$
    processed = processed.replace(/(?<!\$)\$([^\s\$](?:[^\$\n]*?[^\s\$])?)\$(?!\$)/g, (match, formula) => {
        try { katex.renderToString(formula, { throwOnError: true, displayMode: false }); }
        catch (e) { return match; }
        var id = '@@@MATH_INLINE_' + placeholders.length + '@@@';
        placeholders.push({ id, content: formula, type: 'math', display: false });
        return id;
    });

    // 4. 渲染代码块为 HTML（绕过 marked 的围栏解析，避免嵌套截断）
    // 不再还原原始文本让 marked 处理——marked 不支持嵌套围栏，会截断。
    // 直接生成 <pre><code> HTML，Step 6 的 hljs 高亮仍能正常匹配。
    var contentToParse = processed;
    placeholders.forEach(function(p) {
        if (p.type === 'code') {
            var html;
            if (p.content.startsWith('```')) {
                // 围栏代码块：提取语言标识符和代码内容（嵌套感知）
                var fenceLines = p.content.split('\n');
                var lang = fenceLines[0].trim().substring(3).trim() || '';
                var codeLines = [];
                var depth = 1;
                for (var fi = 1; fi < fenceLines.length; fi++) {
                    var fl = fenceLines[fi].trim();
                    if (fl.startsWith('```')) {
                        var fa = fl.substring(3).trim();
                        if (fa && /^[a-zA-Z0-9]/.test(fa)) {
                            depth++;
                        } else {
                            depth--;
                            if (depth === 0) break;
                        }
                    }
                    codeLines.push(fenceLines[fi]);
                }
                var escaped = codeLines.join('\n')
                    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
                html = '<pre><code' + (lang ? ' class="language-' + lang + '"' : '') + '>' + escaped + '</code></pre>';
            } else {
                // 行内代码 `...`
                var inner = p.content.slice(1, -1);
                var escaped = inner
                    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
                html = '<code>' + escaped + '</code>';
            }
            contentToParse = contentToParse.split(p.id).join(html);
        }
    });

    // 5. Markdown 解析
    var htmlResult = marked.parse(contentToParse);

    // 6. 代码高亮
    htmlResult = htmlResult.replace(/<pre><code(?:\s+class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g, function(match, lang, code) {
        var decoded = code.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
        try {
            var r = (lang && hljs.getLanguage(lang)) ? hljs.highlight(decoded, { language: lang }) : hljs.highlightAuto(decoded);
            return '<pre><code class="hljs language-' + (lang || r.language || '') + '">' + r.value + '</code></pre>';
        } catch (e) { return match; }
    });

    // 7. 还原数学公式
    placeholders.forEach(function(p) {
        if (p.type === 'math') {
            var repl;
            try { repl = katex.renderToString(p.content, { displayMode: p.display, throwOnError: false, strict: false }); }
            catch (e) { repl = p.display ? '$$' + p.content + '$$' : '$' + p.content + '$'; }
            htmlResult = htmlResult.split(p.id).join(repl);
            var esc = p.id.replace(/@/g, '&#64;');
            if (htmlResult.includes(esc)) htmlResult = htmlResult.split(esc).join(repl);
        }
    });

    // 8. DOMPurify 安全清洗
    var interceptedHtml = htmlResult.replace(/<(style|script|iframe|html|body)/gi, '&lt;$1');
    var cleanHtml = DOMPurify.sanitize(interceptedHtml);

    // 9. 替换 mermaid 占位符：
    //    - 缓存命中 → 直接注入已渲染的 SVG 容器，高度与上一帧一致，
    //      编辑器实时预览的滚动位置不会因高度坍缩而被浏览器 clamp 到底部
    //    - 缓存未命中 → 注入 <div class="mermaid-placeholder">，DOM 插入后由
    //      MutationObserver 自动渲染为 SVG（见模块底部），渲染完成时写入缓存
    mermaidBlocks.forEach(function(block) {
        var encoded = encodeURIComponent(block.diagram);
        var cached = mermaidRenderCache.get(block.diagram);
        var replacement;
        if (cached !== undefined) {
            replacement = '<div class="mermaid-container">' + cached +
                '<button class="mermaid-copy-btn" data-diagram="' + encoded + '">Copy</button></div>';
        } else {
            replacement = '<div class="mermaid-placeholder" data-diagram="' + encoded + '"></div>';
        }
        cleanHtml = cleanHtml.split('<p>' + block.id + '</p>').join(replacement);
        cleanHtml = cleanHtml.split(block.id).join(replacement);
    });

    // 10. 还原 METADATA 信封块为可折叠容器（复用 diff-block 的 DOM 结构与 CSS）
    // 折叠由文档级 .diff-block-header 点击委托统一驱动，无需 JS 直接绑定。
    metadataBlocks.forEach(function(block) {
        var escaped = block.inner
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        var encoded = encodeURIComponent(block.full);
        // 默认展开（与 buildDiffBlockWrap 中新块的初始态一致）；
        // 旧消息到达后由 collapseExpandedDiffBlocks() 统一折叠。
        var replacement = '<div class="diff-block-wrap expanded">' +
            '<div class="diff-block-header">' +
            '<span class="diff-block-chevron"></span>' +
            '<span class="diff-block-type">METADATA</span>' +
            '<span class="diff-block-title"></span>' +
            '<button class="metadata-copy-btn" data-metadata="' + encoded + '">Copy</button>' +
            '</div>' +
            '<div class="diff-block-body">' +
            '<div class="diff-block-collapse">' +
            '<div class="diff-block-content">' +
            '<pre><code class="language-json">' + escaped + '</code></pre>' +
            '</div></div></div>' +
            '</div>';
        cleanHtml = cleanHtml.split('<p>' + block.id + '</p>').join(replacement);
        cleanHtml = cleanHtml.split(block.id).join(replacement);
    });

    return cleanHtml;
};

/* ──────────── Mermaid 自动渲染（MutationObserver，零调用方侵入）──────────── */

(function() {
    var mermaidP = null;              // Promise<typeof mermaid>
    var mermaidId = 0;                // 全局唯一 SVG ID
    var pending = false;              // 已调度待处理标记

    function loadMermaid() {
        if (window.mermaid) return Promise.resolve(window.mermaid);
        if (mermaidP) return mermaidP;
        mermaidP = new Promise(function(resolve, reject) {
            var s = document.createElement('script');
            s.src = '/static/js/mermaid.min.js';
            s.onload = function() {
                // 读取应用主题 CSS 变量
                var cs = getComputedStyle(document.documentElement);
                var cv = function(n, fb) { var v = cs.getPropertyValue(n).trim(); return v || fb; };
                window.mermaid.initialize({
                    startOnLoad: false,
                    suppressErrorRendering: true,
                    htmlLabels: false,
                    theme: 'base',
                    themeVariables: {
                        background:        cv('--bg-deep-dark', '#121212'),
                        primaryColor:      cv('--bg-surface', '#2c2c2e'),
                        primaryTextColor:  cv('--text-primary', '#e1e1e1'),
                        primaryBorderColor:cv('--border-color', '#3a3a3c'),
                        lineColor:         cv('--text-secondary', '#a0a0a0'),
                        secondaryColor:    cv('--bg-dark', '#1e1e1e'),
                        tertiaryColor:     cv('--bg-deep-dark', '#121212'),
                        fontFamily:        cv('--font-family', 'system-ui, sans-serif'),
                    }
                });
                resolve(window.mermaid);
            };
            s.onerror = function() { mermaidP = null; reject(new Error('mermaid load fail')); };
            document.head.appendChild(s);
        });
        return mermaidP;
    }

    function calcWidth(el) {
        var w = 600;
        try {
            var ch = document.getElementById('chat-history');
            if (ch && ch.clientWidth > 100) w = ch.clientWidth * 0.75 - 24;
        } catch(e) {}
        return w < 100 ? 600 : w;
    }

    function renderOne(el, mermaid) {
        var diagram = decodeURIComponent(el.getAttribute('data-diagram') || '');
        if (!diagram) { el.textContent = '[Empty diagram]'; return Promise.resolve(); }
        var id = 'mermaid-svg-' + (++mermaidId);
        return mermaid.render(id, diagram).then(function(result) {
            // 移除内联 style（含 mermaid 的 max-width 限制）
            var svg = result.svg.replace(/\s*style="[^"]*"/i, '');
            // 显式像素宽度（避免 flex 循环依赖）
            var w = calcWidth();
            var vb = svg.match(/viewBox="([^"]+)"/);
            if (vb) {
                var parts = vb[1].split(/\s+/);
                var vbW = parseFloat(parts[2]);
                if (vbW > 0) {
                    svg = svg.replace(/width="[^"]*"/, 'width="' + w + '"');
                    svg = svg.replace(/\s*height="[^"]*"/, '');
                }
            }
            // 写入缓存：源码相同的 diagram 下次经 renderContent 直接复用，
            // 跳过"占位符→异步重渲"阶段（见文件头部说明）
            mermaidRenderCache.set(diagram, svg);
            // 包裹在深色背景容器中，添加复制按钮
            var container = document.createElement('div');
            container.className = 'mermaid-container';
            container.innerHTML = svg;

            var copyBtn = document.createElement('button');
            copyBtn.className = 'mermaid-copy-btn';
            copyBtn.textContent = 'Copy';
            // Copy 统一走文档级事件委托：缓存复用的按钮来自 HTML 字符串，无法携带闭包
            copyBtn.setAttribute('data-diagram', encodeURIComponent(diagram));
            container.appendChild(copyBtn);

            el.parentNode.replaceChild(container, el);
        }).catch(function(err) {
            el.textContent = '[Mermaid syntax error]';
            if (window.showToast) window.showToast('Mermaid diagram syntax error', true);
        });
    }

    function processPlaceholders() {
        pending = false;
        var list = document.querySelectorAll('.mermaid-placeholder:not([data-rendering])');
        if (list.length === 0) return;
        // 标记防止重复处理
        for (var i = 0; i < list.length; i++) list[i].setAttribute('data-rendering', '1');

        loadMermaid().then(function(mermaid) {
            // 串行渲染
            var idx = 0;
            function next() {
                if (idx >= list.length) return;
                renderOne(list[idx], mermaid).then(function() {
                    idx++;
                    next();
                });
            }
            next();
        }).catch(function() {
            for (var i = 0; i < list.length; i++) list[i].textContent = '[Failed to load mermaid]';
            if (window.showToast) window.showToast('Failed to load mermaid renderer', true);
        });
    }

    // MutationObserver：DOM 中新增 .mermaid-placeholder 时自动触发渲染
    function schedule() {
        if (pending) return;
        pending = true;
        // requestAnimationFrame 确保 DOM 完全就绪
        requestAnimationFrame(function() {
            requestAnimationFrame(processPlaceholders);
        });
    }

    var observer = new MutationObserver(function(mutations) {
        for (var i = 0; i < mutations.length; i++) {
            var added = mutations[i].addedNodes;
            for (var j = 0; j < added.length; j++) {
                var node = added[j];
                if (node.nodeType === 1) {
                    if (node.classList && node.classList.contains('mermaid-placeholder')) { schedule(); return; }
                    if (node.querySelectorAll && node.querySelectorAll('.mermaid-placeholder').length > 0) { schedule(); return; }
                }
            }
        }
    });

    if (document.body) {
        observer.observe(document.body, { childList: true, subtree: true });
    } else {
        document.addEventListener('DOMContentLoaded', function() {
            observer.observe(document.body, { childList: true, subtree: true });
        });
    }

    // Copy 按钮：文档级事件委托（capture 阶段）。
    // 缓存复用的容器以 HTML 字符串注入，按钮无法携带 onclick 闭包，故统一委托；
    // capture 阶段 stopPropagation 保持原有语义——不触发祖先元素（如消息卡片）的点击逻辑。
    document.addEventListener('click', function(e) {
        if (!e.target || !e.target.closest) return;
        var btn = e.target.closest('.mermaid-copy-btn, .metadata-copy-btn');
        if (!btn) return;
        e.stopPropagation();
        var payload = btn.getAttribute('data-diagram') || btn.getAttribute('data-metadata') || '';
        navigator.clipboard.writeText(decodeURIComponent(payload)).then(function() {
            btn.textContent = 'Copied!';
            setTimeout(function() { btn.textContent = 'Copy'; }, 2000);
        });
    }, true);

    // diff-block 折叠委托（bubble 阶段）：处理 :::DIFF/:FILE 块和 METADATA 块的折叠。
    // buildDiffBlockWrap 不再直接绑定 header click，全部走此委托统一驱动。
    // Copy 按钮在 capture 阶段已 stopPropagation，不会触发此处的 toggle。
    document.addEventListener('click', function(e) {
        if (!e.target || !e.target.closest) return;
        var header = e.target.closest('.diff-block-header');
        if (!header) return;
        var wrap = header.closest('.diff-block-wrap');
        if (!wrap) return;
        wrap.classList.toggle('expanded');
    });
})();
