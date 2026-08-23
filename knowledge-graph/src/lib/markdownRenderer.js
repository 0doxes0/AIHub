/**
 * Markdown渲染器 - 用于Knowledge Graph LOD-1 detail区域
 * 
 * 功能：Markdown解析 + KaTeX数学公式 + 代码语法高亮 + DOMPurify安全清洗 + Mermaid图表
 * 
 * Mermaid 图表以占位符 `<div class="k-mermaid-placeholder">` 嵌入，
 * 由模块内部 MutationObserver 自动转为 SVG，调用方无需任何后处理。
 */

import { marked } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import 'highlight.js/styles/atom-one-dark.css';
import './markdown-content.css';

/**
 * 渲染Markdown内容为安全的、带语法高亮的HTML字符串。
 * Mermaid 块被替换为占位符 div，DOM 插入后自动渲染为 SVG。
 * 
 * @param {string} rawContent - 原始Markdown文本
 * @returns {string} 安全的HTML字符串
 */
export function renderMarkdown(rawContent) {
    if (!rawContent) return '';
    
    const placeholders = [];
    const mermaidBlocks = [];

    // 0. 提取 Mermaid 代码块
    let processed = rawContent.replace(/```mermaid\s*\n?([\s\S]*?)```/g, (match, diagram) => {
        const id = `@@@MERMAID_PLACEHOLDER_${mermaidBlocks.length}@@@`;
        mermaidBlocks.push({ id, diagram: diagram.trim() });
        return id;
    });

    // 1. 保护代码块
    processed = processed.replace(/(```[\s\S]*?```|`[^`\n]+`)/g, (match) => {
        const id = `@@@CODE_PLACEHOLDER_${placeholders.length}@@@`;
        placeholders.push({ id, content: match, type: 'code' });
        return id;
    });

    // 2. 提取块级公式 $$...$$
    processed = processed.replace(/\$\$\s*([\s\S]+?)\s*\$\$/g, (match, formula) => {
        try { katex.renderToString(formula, { throwOnError: true, displayMode: true }); }
        catch (e) { return match; }
        const id = `@@@MATH_BLOCK_${placeholders.length}@@@`;
        placeholders.push({ id, content: formula, type: 'math', display: true });
        return id;
    });

    // 3. 提取行内公式 $...$
    processed = processed.replace(/(?<!\$)\$([^\s\$](?:[^\$\n]*?[^\s\$])?)\$(?!\$)/g, (match, formula) => {
        try { katex.renderToString(formula, { throwOnError: true, displayMode: false }); }
        catch (e) { return match; }
        const id = `@@@MATH_INLINE_${placeholders.length}@@@`;
        placeholders.push({ id, content: formula, type: 'math', display: false });
        return id;
    });

    // 4. 还原代码块
    let contentToParse = processed;
    placeholders.forEach(p => { if (p.type === 'code') contentToParse = contentToParse.split(p.id).join(p.content); });

    // 5. Markdown 解析
    let htmlResult = marked.parse(contentToParse);

    // 6. 代码语法高亮
    htmlResult = htmlResult.replace(/<pre><code(?:\s+class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g, (match, lang, code) => {
        const decoded = code.replace(/</g, '<').replace(/>/g, '>').replace(/&/g, '&').replace(/"/g, '"').replace(/&#39;/g, "'");
        try {
            const r = (lang && hljs.getLanguage(lang)) ? hljs.highlight(decoded, { language: lang }) : hljs.highlightAuto(decoded);
            return `<pre><code class="hljs language-${lang || r.language || ''}">${r.value}</code></pre>`;
        } catch (e) { return match; }
    });

    // 7. 还原数学公式
    placeholders.forEach(p => {
        if (p.type === 'math') {
            let repl;
            try { repl = katex.renderToString(p.content, { displayMode: p.display, throwOnError: false, strict: false }); }
            catch (e) { repl = p.display ? `$$${p.content}$$` : `$${p.content}$`; }
            htmlResult = htmlResult.split(p.id).join(repl);
            const esc = p.id.replace(/@/g, '&#64;');
            if (htmlResult.includes(esc)) htmlResult = htmlResult.split(esc).join(repl);
        }
    });

    // 8. DOMPurify 安全清洗
    const interceptedHtml = htmlResult.replace(/<(style|script|iframe|html|body)/gi, '&lt;$1');
    let cleanHtml = DOMPurify.sanitize(interceptedHtml);

    // 9. 替换 mermaid 占位符为 <div class="k-mermaid-placeholder">
    //    MutationObserver 自动渲染为 SVG（见模块底部）
    mermaidBlocks.forEach(block => {
        const replacement = '<div class="k-mermaid-placeholder" data-diagram="' +
            encodeURIComponent(block.diagram) + '"></div>';
        cleanHtml = cleanHtml.split('<p>' + block.id + '</p>').join(replacement);
        cleanHtml = cleanHtml.split(block.id).join(replacement);
    });

    return `<div class="markdown-body">${cleanHtml}</div>`;
}

/* ──────────── Mermaid 自动渲染（MutationObserver，零调用方侵入）──────────── */

(function() {
    let mermaidP = null;
    let mermaidId = 0;
    let pending = false;

    function loadMermaid() {
        if (mermaidP) return mermaidP;
        mermaidP = import('mermaid').then(m => {
            const cs = getComputedStyle(document.documentElement);
            const cv = (n, fb) => { const v = cs.getPropertyValue(n).trim(); return v || fb; };
            m.default.initialize({
                startOnLoad: false,
                suppressErrorRendering: true,
                htmlLabels: false,
                theme: 'base',
                themeVariables: {
                    background:         cv('--bg-deep-dark', '#121212'),
                    primaryColor:       cv('--bg-surface', '#2c2c2e'),
                    primaryTextColor:   cv('--text-primary', '#e1e1e1'),
                    primaryBorderColor: cv('--border-color', '#3a3a3c'),
                    lineColor:          cv('--text-secondary', '#a0a0a0'),
                    secondaryColor:     cv('--bg-dark', '#1e1e1e'),
                    tertiaryColor:      cv('--bg-deep-dark', '#121212'),
                    fontFamily:         cv('--font-family', 'system-ui, sans-serif'),
                }
            });
            return m.default;
        });
        return mermaidP;
    }

    function renderOne(el, mermaid) {
        const diagram = decodeURIComponent(el.getAttribute('data-diagram') || '');
        if (!diagram) { el.textContent = '[Empty diagram]'; return Promise.resolve(); }
        const id = 'k-mermaid-svg-' + (++mermaidId);
        return mermaid.render(id, diagram).then(result => {
            let svg = result.svg.replace(/\s*style="[^"]*"/i, '');
            // 从父容器量宽度
            let w = 600;
            try {
                const pr = (el.parentElement || document.body).getBoundingClientRect();
                if (pr.width > 100) w = pr.width;
            } catch(e) {}
            const vb = svg.match(/viewBox="([^"]+)"/);
            if (vb) {
                const parts = vb[1].split(/\s+/);
                const vbW = parseFloat(parts[2]);
                if (vbW > 0) {
                    svg = svg.replace(/width="[^"]*"/, 'width="' + w + '"');
                    svg = svg.replace(/\s*height="[^"]*"/, '');
                }
            }
            el.outerHTML = svg;
        }).catch(() => {
            el.textContent = '[Mermaid syntax error]';
        });
    }

    function processPlaceholders() {
        pending = false;
        const list = document.querySelectorAll('.k-mermaid-placeholder:not([data-rendering])');
        if (list.length === 0) return;
        for (let i = 0; i < list.length; i++) list[i].setAttribute('data-rendering', '1');

        loadMermaid().then(mermaid => {
            let idx = 0;
            function next() {
                if (idx >= list.length) return;
                renderOne(list[idx], mermaid).then(() => { idx++; next(); });
            }
            next();
        }).catch(() => {
            for (let i = 0; i < list.length; i++) list[i].textContent = '[Failed to load mermaid]';
        });
    }

    function schedule() {
        if (pending) return;
        pending = true;
        requestAnimationFrame(() => { requestAnimationFrame(processPlaceholders); });
    }

    const observer = new MutationObserver(mutations => {
        for (const m of mutations) {
            for (const node of m.addedNodes) {
                if (node.nodeType === 1) {
                    if (node.classList?.contains('k-mermaid-placeholder')) { schedule(); return; }
                    if (node.querySelectorAll?.('.k-mermaid-placeholder').length > 0) { schedule(); return; }
                }
            }
        }
    });

    const startObserving = () => {
        if (document.body) observer.observe(document.body, { childList: true, subtree: true });
        else document.addEventListener('DOMContentLoaded', () => observer.observe(document.body, { childList: true, subtree: true }));
    };
    startObserving();
})();
