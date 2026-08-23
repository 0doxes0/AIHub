import * as d3 from 'd3';
import { LOD_THRESHOLDS, ANIM, LAYOUT, FOCUS, FORCE_SIM, FONT, LOD_MINUS_ONE, RING } from '../config';
import { useStore } from '../store';
import { renderMarkdown } from '../lib/markdownRenderer';
import { tickRefEditLayer } from '../refEditLayer';
import { enqueue } from '../executor';
import { performanceProfiler } from '../performanceProfiler';

const FULL_WIDTH = window.innerWidth;
const HEIGHT = window.innerHeight;

// ── 模块级状态 ──────────────────────────────────────────────────────────
// 单一数据源：所有「做过了就别再做」的状态收拢到一个 Map
// key: nodeId, value: { animPlayed, summaryLabelPlayed, conceptLabelPlayed, markdownRendered, focusDone }
// detailNodeId 变化时统一清空，不需要手动逐个清理
const detailRenderState = new Map();
let _prevDetailNodeId = null; // 跟踪上一帧的 detailNodeId，检测状态转换
let _prevRenderMode = null;
let _prevNodeLodsForEdgeGeometry = new Map();
let _lastEdgeGeometryRevision = -1;

// ── 按需DOM构建追踪 ──
const _cardBuiltIds = new Set();
const _hoverBuiltIds = new Set();
const _pendingCardRebuildIds = new Set();
const _pendingLod2RebuildIds = new Set();
const _renderedNodeLods = new Map();

// 暴露给 EditModal：保存后调用，触发卡片+LOD2销毁+重建
// 暴露给 EditModal：保存后调用，触发卡片+LOD2销毁+重建
export function invalidateCardCache(nodeId) {
  _pendingCardRebuildIds.add(nodeId);
  _pendingLod2RebuildIds.add(nodeId);
}
window.__invalidateCardCache = invalidateCardCache;

/** 在 data join 的 enter 回调中调用，处理编辑保存后的卡片/LOD2 DOM 重建 */
export function processPendingRebuilds(grp, d, nodeHoversRef) {
  // 编辑保存后标记的待重建卡片：销毁旧DOM后立即重建
  if (_pendingCardRebuildIds.has(d.id) && _cardBuiltIds.has(d.id)) {
    destroyCardDOM(grp);
    _cardBuiltIds.delete(d.id);
    detailRenderState.delete(d.id);
    buildCardDOM(grp);
    _cardBuiltIds.add(d.id);
    _pendingCardRebuildIds.delete(d.id);
  }
  // 编辑保存后标记的待重建LOD2标题/hover：销毁旧DOM后立即重建
  if (_pendingLod2RebuildIds.has(d.id)) {
    // 销毁旧的LOD2标题FO和下划线
    grp.selectAll('.lod2-title-fo').remove();
    grp.selectAll('.lod2-title-underline').remove();
    // 销毁旧的hover DOM并从_hoverBuiltIds中清除，下次hover时buildHoverDOM会重新创建
    grp.selectAll('.lod2-hover-bg').remove();
    grp.selectAll('.lod2-hover-stripes').remove();
    grp.selectAll('.lod2-hover-border').remove();
    grp.selectAll('.lod2-hover-fo').remove();
    _hoverBuiltIds.delete(d.id);
    // 重新创建LOD2标题FO（复制data join enter中的创建逻辑）
    const fontBias = useStore.getState().settings.fontBias ?? 1;
    const lod2TitleFo = grp.append('foreignObject')
      .attr('class', 'lod2-title-fo')
      .style('overflow', 'hidden')
      .style('display', 'none')
      .on('mouseenter', function (event, d) { nodeHoversRef.current[d.id] = true; })
      .on('mouseleave', function (event, d) { nodeHoversRef.current[d.id] = false; });
    const lod2TitleInner = lod2TitleFo.append('xhtml:div')
      .style('position', 'relative')
      .style('width', '100%')
      .style('height', '100%')
      .style('overflow', 'hidden')
      .style('display', 'flex')
      .style('align-items', 'center')
      .style('justify-content', 'flex-end');
    lod2TitleInner.append('xhtml:span')
      .attr('class', 'lod2-title-span')
      .style('color', '#ffffff')
      .style('font-size', `${FONT.LOD2_TITLE * fontBias}px`)
      .style('font-weight', 'bold')
      .style('white-space', 'nowrap')
      .style('padding-right', '8px');
    // 初始化时也应用搜索高亮
    const initQuery = useStore.getState().searchQuery;
    const initHit = useStore.getState().searchResultIds.has(d.id);
    const titleSpan = lod2TitleInner.select('.lod2-title-span').node();
    if (titleSpan) {
      titleSpan.innerHTML = initHit && initQuery
        ? getHighlightedHtml(d.name ?? '', initQuery, '#ffffff', '#00ff88')
        : (d.name ?? '');
    }
    // 重新创建LOD2标题下划线
    grp.append('line')
      .attr('class', 'lod2-title-underline')
      .style('display', 'none');
    // 清除缓存的name，让applyLOD2中重算measuredNameW
    d._lod2CachedName = undefined;
    // 清除摘要舱内容缓存键，让applyLOD2重新renderMarkdown（编辑后summary可能已变）
    d._lod2SummaryCacheKey = undefined;
    _pendingLod2RebuildIds.delete(d.id);
  }
}


export function invalidateLod2Cache(nodeId) {
  _pendingLod2RebuildIds.add(nodeId);
}

export function clearNodeRenderCache(nodeId) {
  _cardBuiltIds.delete(nodeId);
  _hoverBuiltIds.delete(nodeId);
  _renderedNodeLods.delete(nodeId);
  detailRenderState.delete(nodeId);
}

/** 清空所有模块级渲染缓存。graph 拓扑变化时（如切换 projection）调用，
 *  防止新的 <g> 元素复用旧 projection 的 _cardBuiltIds 导致卡片 DOM 不构建。 */
export function clearAllNodeRenderCaches() {
  _cardBuiltIds.clear();
  _hoverBuiltIds.clear();
  _renderedNodeLods.clear();
  detailRenderState.clear();
  _prevDetailNodeId = null;
}

// 模块级离屏canvas，用于LOD2标题宽度重算（编辑保存后name变化时更新measuredNameW）
const _lod2MeasureCanvas = document.createElement('canvas');
const _lod2MeasureCtx = _lod2MeasureCanvas.getContext('2d');
_lod2MeasureCtx.font = `bold ${FONT.LOD2_TITLE + 1}px system-ui, sans-serif`;

// ── 常量 ────────────────────────────────────────────────────────────────
// Type 颜色从 store.typeColors 读取（来源：GET /api/node-types，Neo4j :NodeType 节点）。
// 默认 fallback 颜色用于尚未分配颜色的 type。
const DEFAULT_TYPE_COLOR = '#7b8cff';

const EDGE_BASE_ALPHA = 0.055; // 对应 #ffffff0e

// 射线与矩形边界交点：从 (cx,cy) 向 (sx,sy) 方向，矩形半宽/半高
function getRayRectIntersect(sx, sy, cx, cy, halfW, halfH) {
  const dx = sx - cx, dy = sy - cy;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (len < 1) return { x: cx, y: cy };
  const nx = dx / len, ny = dy / len;
  let t_x = Infinity, t_y = Infinity;
  if (nx > 0) t_x = halfW / nx;
  else if (nx < 0) t_x = -halfW / nx;
  if (ny > 0) t_y = halfH / ny;
  else if (ny < 0) t_y = -halfH / ny;
  const t = Math.min(t_x, t_y);
  return { x: cx + nx * t, y: cy + ny * t };
}

export function getTypeColor(type) {
  const colors = useStore.getState().typeColors;
  return (type && colors[type]) || DEFAULT_TYPE_COLOR;
}

// ── Type 书签 tab 文字：自适应字号 + 背景对比色 ────────────────────────────
// 左侧书签 tab 高度固定（LOD1/LOD0 为 75，LOD-1 ×1.5），type 文字沿 tab 竖排。
// 固定字号会让长 type 名溢出 tab，因此按测量宽度等比缩小到恰好放下；
// 缩到下限仍放不下时才用 textLength 压缩（极长名字的兜底，保证绝不溢出）。
// 文字颜色按 tab 底色的 WCAG 相对亮度自动选深/浅，任何 type 颜色下都可读。
const TYPE_TAB = {
  REF_FONT: 10,             // 测量宽度用的参考字号（实际字号按此等比换算）
  MIN_FONT: 6.5,            // 缩小字号的下限，低于此值改用 textLength 压缩
  PAD_V: 12,                // tab 内上下留白总和
  TAB_H: 75,                // tab 高度（LOD1/LOD0），LOD-1 ×1.5
  CAP_RATIO: 0.72,          // 大写字母 cap height ≈ 0.72em，用于把字形带居中到 tab 宽度内
  LETTER_SPACING_EM: 0.08,  // 大写字母字距（em，随字号缩放）
};

const _typeTabMeasureCtx = document.createElement('canvas').getContext('2d');
_typeTabMeasureCtx.font = `700 ${TYPE_TAB.REF_FONT}px system-ui, sans-serif`;

/** 测量 type 文字在 REF_FONT 下的宽度（含字距），按文本内容缓存在 datum 上，
 *  type 变化（编辑/undo/redo）时自动重测。 */
function getTypeTabWidth(d) {
  const typeText = (d.type ?? 'NODE').toUpperCase();
  if (d._typeTabText !== typeText) {
    d._typeTabText = typeText;
    d._typeTabW = _typeTabMeasureCtx.measureText(typeText).width
      + typeText.length * TYPE_TAB.REF_FONT * TYPE_TAB.LETTER_SPACING_EM;
  }
  return d._typeTabW;
}

/** 自适应字号：上限 FONT.TYPE_TAB × fontBias，超过 tab 可用高度时等比缩小。
 *  modeScale：LOD1/LOD0 为 1，LOD-1 为 1.5。 */
function typeTabFontSize(d, modeScale) {
  const fontBias = useStore.getState().settings.fontBias ?? 1;
  const available = (TYPE_TAB.TAB_H - TYPE_TAB.PAD_V) * modeScale;
  const desired = FONT.TYPE_TAB * fontBias * modeScale;
  const fitMax = TYPE_TAB.REF_FONT * available / Math.max(getTypeTabWidth(d), 1);
  return Math.max(TYPE_TAB.MIN_FONT * modeScale, Math.min(desired, fitMax));
}

const _tabTextColorCache = new Map();
/** 按 tab 底色亮度挑可读文字色。0.179 是深/浅文字对比度相等的交点
 *  （sqrt(L_min×L_max)−0.05），不是凭感觉的 0.5。 */
function tabTextColor(hex) {
  if (_tabTextColorCache.has(hex)) return _tabTextColorCache.get(hex);
  let h = String(hex ?? '').replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  let lum = 0.3; // 解析失败时按中亮度处理，沿用深色文字
  if (/^[0-9a-f]{6}$/i.test(h)) {
    const n = parseInt(h, 16);
    const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    lum = 0.2126 * lin(n >> 16 & 255) + 0.7152 * lin(n >> 8 & 255) + 0.0722 * lin(n & 255);
  }
  const color = lum > 0.179 ? '#07070f' : '#f4f5ff';
  _tabTextColorCache.set(hex, color);
  return color;
}

/** 应用 type tab 文字的字号/压缩/文字色，全部带脏检查避免每帧冗余写入。
 *  返回本帧字号，供调用方据此计算字形带居中的 transform。 */
function applyTypeTabStyle(grp, d, color, modeScale) {
  const sel = grp.select('.scroll-left-tab-text');
  const fs = typeTabFontSize(d, modeScale);
  if (d._typeTabAppliedFs !== fs) {
    d._typeTabAppliedFs = fs;
    sel.style('font-size', `${fs}px`);
  }
  // 下限字号仍超出可用高度时用 textLength 压进 tab（仅极长 type 名触发）
  const available = (TYPE_TAB.TAB_H - TYPE_TAB.PAD_V) * modeScale;
  const squish = getTypeTabWidth(d) * (fs / TYPE_TAB.REF_FONT) > available + 0.5;
  if (d._typeTabSquished !== squish) {
    d._typeTabSquished = squish;
    sel.attr('textLength', squish ? available : null)
      .attr('lengthAdjust', squish ? 'spacingAndGlyphs' : null);
  }
  const fill = tabTextColor(color);
  if (d._typeTabAppliedFill !== fill) {
    d._typeTabAppliedFill = fill;
    sel.attr('fill', fill);
  }
  return fs;
}

const THEMES = {
  dark: {
    '--page-bg': '#07070f',
    '--card-bg': '#2a2a52f5, #171736f5 30%, #0d0d21eb 70%, #070712eb',
    '--sidebar-bg-start': '#13132a',
    '--sidebar-bg-end': '#0a0a1a',
    '--panel-bg-start': '#16162eF8',
    '--panel-bg-end': '#0e0e1eF8',
    '--card-text': '#ffffff',
    '--card-text-secondary': '#c3c3e6',
    '--card-border': '#ffffff1e',
    '--markdown-bg': '#0a0a14',
    '--markdown-code-bg': '#131d33',
    '--markdown-hr': '#ffffff14',
  },
  light: {
    '--page-bg': '#f0f0f5',
    '--card-bg': '#f8f8ff, #ffffff 30%, #f8f8ff 70%, #f0f0f8',
    '--sidebar-bg-start': '#e0e0ea',
    '--sidebar-bg-end': '#d0d0dc',
    '--panel-bg-start': '#f5f5faF8',
    '--panel-bg-end': '#e8e8f0F8',
    '--card-text': '#1a1a2e',
    '--card-text-secondary': '#4a4a6a',
    '--card-border': '#0000001e',
    '--markdown-bg': '#f5f5fa',
    '--markdown-code-bg': '#e8e8f0',
    '--markdown-hr': '#00000014',
  },
};

const _themeMedia = window.matchMedia('(prefers-color-scheme: dark)');

export function applyColorScheme(scheme) {
  const resolved = scheme === 'system' ? (_themeMedia.matches ? 'dark' : 'light') : scheme;
  const colors = THEMES[resolved];
  if (!colors) return;
  const root = document.documentElement;
  Object.entries(colors).forEach(([k, v]) => root.style.setProperty(k, v));
}

// 监听系统主题变化
_themeMedia.addEventListener('change', () => {
  const s = useStore.getState().settings.colorScheme;
  if (s === 'system') applyColorScheme('system');
});

// ── CSS 注入 ────────────────────────────────────────────────────────────
(function injectDetailKeyframes() {
  if (typeof document === 'undefined') return;
  const style = document.createElement('style');
  style.textContent = `
    @keyframes detailSlideIn {
      from { opacity: 0; transform: translateY(16px); }
      to   { opacity: 1; transform: translateY(0); }
    }
    @keyframes detailFadeIn {
      from { opacity: 0; }
      to   { opacity: 1; }
    }
    @keyframes detailPopIn {
      from { opacity: 0; transform: scale(0.85); }
      to   { opacity: 1; transform: scale(1); }
    }
    @keyframes detailSlideInLeft {
      from { opacity: 0; transform: translateX(20px); }
      to   { opacity: 1; transform: translateX(0); }
    }
    @keyframes edgeDashScroll {
      to { stroke-dashoffset: -20; }
    }
    .edge-animated .edge:not(.edge-low-lod) {
      animation: edgeDashScroll var(--edge-anim-speed, 0.4s) linear infinite;
    }
  `;
  document.head.appendChild(style);

  // LOD-1 卡片滚动条样式
  const scrollbarStyle = document.createElement('style');
  scrollbarStyle.textContent = `
    .lod0-scrollable-area {
      scrollbar-width: thin;
      scrollbar-color: #2a2a52 #0a0a1a;
    }
    .lod0-scrollable-area::-webkit-scrollbar {
      width: 6px;
    }
    .lod0-scrollable-area::-webkit-scrollbar-track {
      background: #0a0a1a;
      border-radius: 3px;
    }
    .lod0-scrollable-area::-webkit-scrollbar-thumb {
      background: #2a2a52;
      border-radius: 3px;
      transition: background 0.2s;
    }
    .lod0-scrollable-area::-webkit-scrollbar-thumb:hover {
      background: #4a4a8a;
    }
  `;
  document.head.appendChild(scrollbarStyle);

  const focusStyle = document.createElement('style');
  focusStyle.textContent = `.lod0-scrollable-area:focus { outline: none; }`;
  document.head.appendChild(focusStyle);

  const searchHighlightStyle = document.createElement('style');
  searchHighlightStyle.textContent = `
    :root { --search-highlight-intensity: 1; --glow-color: #00ff88; --glow-color-50: rgba(0,255,136,0.4); }
    @keyframes searchPulse {
      0%, 100% { filter: drop-shadow(0 0 calc(8px * var(--search-highlight-intensity)) var(--glow-color)); }
      50% { filter: drop-shadow(0 0 calc(16px * var(--search-highlight-intensity)) var(--glow-color)) drop-shadow(0 0 calc(24px * var(--search-highlight-intensity)) var(--glow-color-50)); }
    }
    .search-highlight {
      animation: searchPulse 1.5s ease-in-out infinite;
    }
  `;
  document.head.appendChild(searchHighlightStyle);
})();

// ── 搜索高亮辅助函数 ────────────────────────────────────────────────────
function setHighlightedSvgText(selection, text, query, baseColor = '#c3c3e6', highlightColor = '#00ff88') {
  selection.selectAll('tspan').remove();
  if (!text || !query || !query.trim()) {
    selection.text(text ?? '');
    return;
  }
  const q = query.trim().toLowerCase();
  const lowerText = (text ?? '').toLowerCase();
  const parts = [];
  let lastIndex = 0;
  while (true) {
    const idx = lowerText.indexOf(q, lastIndex);
    if (idx === -1) break;
    if (idx > lastIndex) parts.push({ text: text.slice(lastIndex, idx), hl: false });
    parts.push({ text: text.slice(idx, idx + q.length), hl: true });
    lastIndex = idx + q.length;
  }
  if (lastIndex < text.length) parts.push({ text: text.slice(lastIndex), hl: false });
  if (parts.length === 0) {
    selection.text(text);
    return;
  }
  parts.forEach((p, i) => {
    selection.append('tspan')
      .attr('fill', p.hl ? highlightColor : baseColor)
      .attr('font-weight', p.hl ? 'bold' : 'normal')
      .text(p.text);
  });
}

function getHighlightedHtml(text, query, baseColor = '#bac0db', highlightColor = '#00ff88') {
  if (!text || !query || !query.trim()) return text ?? '';
  const q = query.trim().toLowerCase();
  const lowerText = text.toLowerCase();
  let result = '';
  let lastIndex = 0;
  while (true) {
    const idx = lowerText.indexOf(q, lastIndex);
    if (idx === -1) break;
    if (idx > lastIndex) result += `<span style="color:${baseColor}">${escapeHtml(text.slice(lastIndex, idx))}</span>`;
    result += `<span style="color:${highlightColor};font-weight:600">${escapeHtml(text.slice(idx, idx + q.length))}</span>`;
    lastIndex = idx + q.length;
  }
  if (lastIndex < text.length) result += `<span style="color:${baseColor}">${escapeHtml(text.slice(lastIndex))}</span>`;
  return result;
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function highlightHtmlContent(html, query, highlightColor = '#00ff88') {
  if (!html || !query || !query.trim()) return html;
  const q = query.trim().toLowerCase();
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  const walker = document.createTreeWalker(tmp, NodeFilter.SHOW_TEXT, null, false);
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const node of textNodes) {
    const text = node.textContent;
    const lower = text.toLowerCase();
    if (!lower.includes(q)) continue;
    const frag = document.createDocumentFragment();
    let lastIdx = 0;
    let idx;
    while ((idx = lower.indexOf(q, lastIdx)) !== -1) {
      if (idx > lastIdx) frag.appendChild(document.createTextNode(text.slice(lastIdx, idx)));
      const span = document.createElement('span');
      span.style.color = highlightColor;
      span.style.fontWeight = '600';
      span.textContent = text.slice(idx, idx + q.length);
      frag.appendChild(span);
      lastIdx = idx + q.length;
    }
    if (lastIdx < text.length) frag.appendChild(document.createTextNode(text.slice(lastIdx)));
    node.parentNode.replaceChild(frag, node);
  }
  return tmp.innerHTML;
}

// ── DOM 构建 ────────────────────────────────────────────────────────────
function buildCardDOM(grp) {
  // 完整复制 App.jsx 中的 buildCardDOM 实现
  // scroll-card-body
  grp.append('rect')
    .attr('class', 'scroll-card-body')
    .attr('fill', '#07070f')
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'scroll-header-bg')
    .attr('fill', '#111124f5')
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'scroll-body-stripes')
    .attr('fill', 'url(#book-card-stripes)')
    .style('display', 'none');

  grp.append('line').attr('class', 'scroll-mid-divider').style('display', 'none');
  grp.append('line').attr('class', 'scroll-axis-top').style('display', 'none');
  grp.append('line').attr('class', 'scroll-axis-bottom').style('display', 'none');

  grp.append('path')
    .attr('class', 'scroll-left-book-tab')
    .style('display', 'none');

  grp.append('text')
    .attr('class', 'scroll-left-tab-text')
    .attr('fill', '#07070f')
    .attr('font-size', `${FONT.TYPE_TAB}px`)
    .attr('font-weight', '700')
    .attr('text-anchor', 'middle')
    .style('letter-spacing', `${TYPE_TAB.LETTER_SPACING_EM}em`)
    .style('display', 'none')
    .text(d => (d.type ?? 'NODE').toUpperCase());
  // DOM 已重建：清空 type tab 样式脏检查缓存，保证下一帧重写正确的字号/文字色
  grp.each(d => {
    d._typeTabAppliedFs = undefined;
    d._typeTabSquished = undefined;
    d._typeTabAppliedFill = undefined;
  });

  // 标题栏独立foreignObject
  const headerFo = grp.append('foreignObject')
    .attr('class', 'scroll-header-fo')
    .style('pointer-events', 'none')
    .style('display', 'none');

  const headerLayout = headerFo.append('xhtml:div')
    .attr('class', 'lod0-header-layout')
    .style('width', '100%')
    .style('height', '100%')
    .style('box-sizing', 'border-box')
    .style('display', 'flex')
    .style('align-items', 'center')
    .style('background', 'linear-gradient(35deg, #2a2a52f5 0%, #171736f5 30%, #0d0d21eb 70%, #070712eb 100%)')
    .style('padding', '0 14px')
    .style('overflow', 'hidden');

  headerLayout.append('xhtml:div')
    .attr('class', 'lod0-header-title')
    .style('width', '60%')
    .style('color', '#ffffff')
    .style('font-size', `${FONT.HEADER}px`)
    .style('font-weight', '700')
    .style('letter-spacing', '2px')
    .style('font-family', "'Georgia', 'Times New Roman', serif")
    .style('white-space', 'nowrap')
    .style('overflow', 'hidden')
    .style('text-overflow', 'ellipsis')
    .text(d => d.name);

  // LOD1 tags
  const tagsBox = headerLayout.append('xhtml:div')
    .attr('class', 'lod1-tags-box')
    .style('width', '40%')
    .style('display', 'flex')
    .style('justify-content', 'flex-end')
    .style('gap', '4px')
    .style('overflow', 'hidden');

  function buildTags(container, rawTags, budget) {
    let accW = 0;
    for (let i = 0; i < rawTags.length; i++) {
      const tagString = rawTags[i].trim();
      if (!tagString) continue;
      const estW = (tagString.length * 5.2) + 8;
      if (accW + estW > budget) break;
      accW += estW + 4;
      container.append('xhtml:span')
        .style('color', '#a78bfa')
        .style('font-size', '10px')
        .style('background', '#a78bfa12')
        .style('padding', '1px 4px')
        .style('border', '1px solid #a78bfa22')
        .style('border-radius', '2px')
        .text(tagString);
    }
  }

  tagsBox.each(function (d) {
    buildTags(d3.select(this), d.tags ? d.tags.split(',') : [], 110);
  });

  // LOD0 tags
  const tagsBoxLod0 = headerLayout.append('xhtml:div')
    .attr('class', 'lod0-tags-box')
    .style('width', '40%')
    .style('display', 'none')
    .style('justify-content', 'flex-end')
    .style('gap', '4px')
    .style('overflow', 'hidden');

  tagsBoxLod0.each(function (d) {
    buildTags(d3.select(this), d.tags ? d.tags.split(',') : [], 190);
  });

  // 内容区foreignObject
  const contentFo = grp.append('foreignObject')
    .attr('class', 'scroll-content-fo')
    .style('pointer-events', 'none')
    .style('display', 'none')
    .on('click', (event, d) => {
    });


  const layout = contentFo.append('xhtml:div')
    .style('width', '100%')
    .style('height', '100%')
    .style('box-sizing', 'border-box')
    .style('display', 'flex')
    .style('flex-direction', 'column')
    .style('padding-right', '10px')
    .style('padding-left', '14px')
    .style('pointer-events', 'none')
    .style('user-select', 'text')
    .on('click', (event, d) => {
      const mode = useStore.getState().mode;
      const detailNodeId = useStore.getState().detailNodeId;
    });


  // Summary section label
  layout.append('xhtml:div')
    .attr('class', 'lod0-summary-label-html')
    .style('display', 'none')
    .style('color', '#a0a0d0')
    .style('font-size', `${LOD_MINUS_ONE.FONT_SIZE_SECTION_LABEL}px`)
    .style('font-weight', '700')
    .style('letter-spacing', '1.5px')
    .style('padding', '0 10px 0 14px')
    .style('margin', `${LOD_MINUS_ONE.SUMMARY_LABEL_TOP_MARGIN}px 0 0 0`)
    .text('◆ SUMMARY');

  // Summary divider
  layout.append('xhtml:div')
    .attr('class', 'lod0-summary-divider-html')
    .style('display', 'none')
    .style('height', '1px')
    .style('min-height', '1px')
    .style('flex-shrink', '0')
    .style('background', '#ffffff1e')
    .style('margin', '4px 10px 0 14px');

  layout.append('xhtml:div')
    .attr('class', 'lod0-summary-inner')
    .style('color', '#bac0db')
    .style('font-size', `${FONT.LOD1_SUMMARY}px`)
    .style('line-height', '1.55')
    .style('box-sizing', 'border-box')
    .style('padding', '14px 16px 16px 16px')
    .style('overflow', 'hidden')
    .html(d => {
      const raw = renderMarkdown(d.summaryHtml || (d.summary ?? ''));
      const query = useStore.getState().searchQuery;
      const isHit = useStore.getState().searchResultIds.has(d.id);
      return isHit && query ? highlightHtmlContent(raw, query) : raw;
    });

  // 顶部渐变遮罩
  const scrollFadeTop = layout.append('xhtml:div')
    .attr('class', 'lod0-scroll-fade-top')
    .style('position', 'relative')
    .style('z-index', '1')
    .style('height', '40px')
    .style('margin', '0 -16px -39px -16px')
    .style('background', 'linear-gradient(to bottom, #07070f, transparent)')
    .style('-webkit-mask-image', 'linear-gradient(to right, transparent 0%, black 6%, black 94%, transparent 100%)')
    .style('mask-image', 'linear-gradient(to right, transparent 0%, black 6%, black 94%, transparent 100%)')
    .style('pointer-events', 'none')
    .style('opacity', '0')
    .style('transition', 'opacity 0.25s ease');

  const scrollableArea = layout.append('xhtml:div')
    .attr('class', 'lod0-scrollable-area')
    .attr('tabindex', '0')
    .style('display', 'flex')
    .style('flex-direction', 'column')
    .style('flex', '1')
    .style('overflow-y', 'auto')
    .style('overflow-x', 'hidden')
    .style('min-height', '0')
    .style('background', 'linear-gradient(to right, transparent 0%, #0a0a14 12px, #0a0a14 calc(100% - 12px), transparent 100%)')
    .style('padding', '4px 0px');

  // Concept section label + divider
  scrollableArea.append('xhtml:div')
    .attr('class', 'lod0-concept-label-html')
    .style('display', 'none')
    .style('color', '#a0a0d0')
    .style('font-size', `${LOD_MINUS_ONE.FONT_SIZE_SECTION_LABEL}px`)
    .style('font-weight', '700')
    .style('letter-spacing', '1.5px')
    .style('padding', '0 10px 0 14px')
    .style('margin', '16px 0 0 0')
    .text('◆ CONCEPT');

  scrollableArea.append('xhtml:div')
    .attr('class', 'lod0-concept-divider-html')
    .style('display', 'none')
    .style('height', '1px')
    .style('min-height', '1px')
    .style('flex-shrink', '0')
    .style('background', '#ffffff1e')
    .style('margin', '4px 10px 0 14px');

  scrollableArea.append('xhtml:div')
    .attr('class', 'lod0-concept-inner-html')
    .style('display', 'none')
    .style('color', '#8a90b0')
    .style('font-size', `${FONT.LOD0_CONCEPT}px`)
    .style('line-height', '1.6')
    .style('box-sizing', 'border-box')
    .style('padding', '12px 16px 16px 16px')
    .text(d => d.concept ?? '');

  // Detail section label + divider
  scrollableArea.append('xhtml:div')
    .attr('class', 'lod0-detail-label-html')
    .style('display', 'none')
    .style('color', '#a0a0d0')
    .style('font-size', `${LOD_MINUS_ONE.FONT_SIZE_SECTION_LABEL}px`)
    .style('font-weight', '700')
    .style('letter-spacing', '1.5px')
    .style('padding', '0 10px 0 14px')
    .style('margin', '16px 0 0 0')
    .text('◆ DETAIL');

  scrollableArea.append('xhtml:div')
    .attr('class', 'lod0-detail-divider-html')
    .style('display', 'none')
    .style('height', '1px')
    .style('min-height', '1px')
    .style('flex-shrink', '0')
    .style('background', '#ffffff1e')
    .style('margin', '4px 10px 0 14px');

  // 底部渐变遮罩
  const scrollFadeBottom = layout.append('xhtml:div')
    .attr('class', 'lod0-scroll-fade-bottom')
    .style('position', 'relative')
    .style('z-index', '1')
    .style('height', '40px')
    .style('margin', '-37px -16px 0 -16px')
    .style('background', 'linear-gradient(to top, #07070f, transparent)')
    .style('-webkit-mask-image', 'linear-gradient(to right, transparent 0%, black 6%, black 94%, transparent 100%)')
    .style('mask-image', 'linear-gradient(to right, transparent 0%, black 6%, black 94%, transparent 100%)')
    .style('pointer-events', 'none')
    .style('opacity', '0')
    .style('transition', 'opacity 0.25s ease');

  scrollableArea.append('xhtml:div')
    .attr('class', 'lod0-detail-inner-html')
    .style('display', 'none')
    .style('color', '#8a90b8')
    .style('font-size', `${LOD_MINUS_ONE.FONT_SIZE_DETAIL}px`)
    .style('line-height', '1.7')
    .style('box-sizing', 'border-box')
    .style('padding', '0 16px 16px 16px')
    .text(d => d.detail ?? '(Detail — Markdown rendering to be implemented)');

  // LOD0 concept区（旧版，保留兼容）
  const conceptFo = grp.append('foreignObject')
    .attr('class', 'lod0-concept-fo')
    .style('pointer-events', 'none')
    .style('display', 'none');

  const conceptLayout = conceptFo.append('xhtml:div')
    .style('width', '100%')
    .style('height', '100%')
    .style('box-sizing', 'border-box')
    .style('display', 'flex')
    .style('flex-direction', 'column');

  conceptLayout.append('xhtml:div')
    .attr('class', 'lod0-divider-line')
    .style('height', '1px')
    .style('background', 'linear-gradient(90deg, transparent, #ffffff18, transparent)')
    .style('margin', '0 16px');

  conceptLayout.append('xhtml:div')
    .style('color', '#8a90b0')
    .style('font-size', '11.5px')
    .style('line-height', '1.6')
    .style('box-sizing', 'border-box')
    .style('padding', '12px 16px 16px 16px')
    .style('overflow', 'hidden')
    .text(d => d.concept ?? '');

  // LOD-1 扩展：Detail区 + 按钮区
  grp.append('line')
    .attr('class', 'lod0-detail-accent')
    .attr('stroke', '#7b8cff33')
    .attr('stroke-width', 1.5)
    .style('display', 'none');

  grp.append('text')
    .attr('class', 'lod0-section-label-detail')
    .attr('fill', '#7878b0')
    .attr('font-size', '10px')
    .attr('font-weight', '700')
    .style('letter-spacing', '1.5px')
    .style('display', 'none')
    .text('◆ DETAIL');

  const detailFo = grp.append('foreignObject')
    .attr('class', 'lod0-detail-fo')
    .style('pointer-events', 'none')
    .style('display', 'none');
  detailFo.append('xhtml:div')
    .style('width', '100%').style('height', '100%')
    .style('color', '#8a90b8')
    .style('font-size', '12px')
    .style('line-height', '1.7')
    .style('overflow-y', 'auto')
    .style('box-sizing', 'border-box')
    .style('padding', '0 0 0 16px')
    .text(d => d.detail ?? '(Detail — Markdown rendering to be implemented)');

  grp.append('line')
    .attr('class', 'lod0-btn-divider')
    .attr('stroke', '#ffffff0c')
    .attr('stroke-width', 1)
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod0-btn-area')
    .attr('fill', '#08081a')
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod0-btn-edit')
    .attr('fill', '#111138')
    .attr('stroke', '#7b8cff44')
    .attr('stroke-width', 1)
    .attr('rx', 6)
    .style('cursor', 'pointer')
    .style('display', 'none')
    .on('click', (event, d) => {
      event.stopPropagation();
      const { setEditNodeId } = useStore.getState();
      setEditNodeId(d.id);
    })
    .on('mouseenter', function () { d3.select(this).attr('fill', '#1a1a55').attr('stroke', '#7b8cff88'); })
    .on('mouseleave', function () { d3.select(this).attr('fill', '#111138').attr('stroke', '#7b8cff44'); });

  grp.append('text')
    .attr('class', 'lod0-btn-edit-text')
    .attr('fill', '#a0a0e0')
    .attr('font-size', '13px')
    .attr('font-weight', '600')
    .style('pointer-events', 'none')
    .style('display', 'none')
    .text('Edit Node');

  // Delete Node 按钮（LOD-1详情卡片中Edit旁边）
  grp.append('rect')
    .attr('class', 'lod0-btn-delete')
    .attr('fill', '#1a1118')
    .attr('stroke', '#ff6b6b44')
    .attr('stroke-width', 1)
    .attr('rx', 6)
    .style('cursor', 'pointer')
    .style('display', 'none')
    .on('click', (event, d) => {
      event.stopPropagation();
      const { nodes, setNodes, setEdges, exitDetail, pushSnapshot } = useStore.getState();
      const node = nodes.find(n => n.id === d.id);
      if (!node) return;
      const relatedEdges = useStore.getState().edges.filter(e => e.sourceId === node.id || e.targetId === node.id);
      const targetId = node.id;
      const remainingNodes = nodes.filter(n => n.id !== targetId);
      const remainingEdges = useStore.getState().edges.filter(e => e.sourceId !== targetId && e.targetId !== targetId);
      // 通过执行器串行化：先调后端，确认成功后再入栈+更新前端状态
      enqueue({
        id: 'delete',
          execute: () => fetch(`/api/nodes/${targetId}?projectionId=${encodeURIComponent(useStore.getState().currentProjectionId)}`, { method: 'DELETE' }),
          onSuccess: () => {
            const action = pushSnapshot('delete', {
              layoutEffect: 'topology',
              forceAlpha: 0.3,
              affected: [{
                nodeId: node.id,
                oldName: node.name, newName: null,
                oldType: node.type, newType: null,
                oldSummary: node.summary, newSummary: null,
                oldSummaryHtml: node.summaryHtml, newSummaryHtml: null,
                oldConcept: node.concept, newConcept: null,
                oldDetail: node.detail, newDetail: null,
                oldTags: node.tags, newTags: null,
                oldX: node.x, oldY: node.y,
                oldMobility: node.mobility,
                oldWeight: node.weight,
                oldEdges: relatedEdges,
              }],
            });
            setNodes(remainingNodes);
            setEdges(remainingEdges);
            _cardBuiltIds.delete(d.id);
            _hoverBuiltIds.delete(d.id);
            detailRenderState.delete(d.id);
            exitDetail();
            return action;
          },
          onError: (err) => {
            console.error('[delete] failed:', err);
          },
        });
    })
    .on('mouseenter', function () { d3.select(this).attr('fill', '#2a1520').attr('stroke', '#ff6b6b88'); })
    .on('mouseleave', function () { d3.select(this).attr('fill', '#1a1118').attr('stroke', '#ff6b6b44'); });

  grp.append('text')
    .attr('class', 'lod0-btn-delete-text')
    .attr('fill', '#e08080')
    .attr('font-size', '13px')
    .attr('font-weight', '600')
    .style('pointer-events', 'none')
    .style('display', 'none')
    .text('Delete Node');

  // B-Box 调试渲染已移除

  // 把环、碰撞箱和 hit-area-dot 提到最前层，避免被卡片DOM遮挡
  // 在卡片DOM创建完成后只做一次，不每帧raise（避免虚假mouseleave/mouseenter循环）
  // 顺序：hover-pulse < drag-ring < hit-area-dot < drag-ring-hitarea，确保碰撞箱在最上层接收事件
  grp.select('.drag-ring-hover-pulse').raise();
  grp.select('.drag-ring').raise();
  grp.select('.hit-area-dot').raise();
  grp.select('.drag-ring-hitarea').raise();
}

/** 销毁节点的卡片DOM（移除所有scroll-*和lod0-*子元素，保留骨架元素） */
function destroyCardDOM(grp) {
  grp.selectAll('.scroll-card-body,.scroll-header-bg,.scroll-body-stripes,.scroll-mid-divider,.scroll-axis-top,.scroll-axis-bottom,.scroll-left-book-tab,.scroll-left-tab-text,.scroll-header-fo,.scroll-content-fo,.lod0-concept-fo,.lod0-detail-accent,.lod0-section-label-detail,.lod0-detail-fo,.lod0-btn-divider,.lod0-btn-area,.lod0-btn-edit,.lod0-btn-edit-text,.lod0-btn-delete,.lod0-btn-delete-text').remove();
}

/** 为节点按需构建LOD2 hover DOM（lod2-hover-bg、stripes、border、fo） */
function buildHoverDOM(grp) {
  grp.append('rect')
    .attr('class', 'lod2-hover-bg')
    .attr('fill', '#07070fdd')
    .attr('rx', 2)
    .style('pointer-events', 'none')
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod2-hover-stripes')
    .attr('fill', 'url(#book-card-stripes)')
    .attr('rx', 2)
    .style('pointer-events', 'none')
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod2-hover-border')
    .attr('fill', 'none')
    .attr('rx', 2)
    .style('pointer-events', 'none')
    .style('display', 'none');

  const lod2HoverFo = grp.append('foreignObject')
    .attr('class', 'lod2-hover-fo')
    .style('pointer-events', 'none')
    .style('display', 'none');

  lod2HoverFo.append('xhtml:div')
    .style('width', '100%')
    .style('height', '100%')
    .style('box-sizing', 'border-box')
    .style('padding', '8px 12px')
    .style('display', 'flex')
    .style('align-items', 'center')
    .style('color', '#bac0db')
    .style('font-size', `${FONT.LOD2_HOVER}px`)
    .style('line-height', '1.45')
    .style('overflow', 'hidden')
    .style('word-break', 'break-word')
    .html(d => {
      const raw = renderMarkdown(d.summaryHtml || (d.summary ?? ''));
      const query = useStore.getState().searchQuery;
      const isHit = useStore.getState().searchResultIds.has(d.id);
      return isHit && query ? highlightHtmlContent(raw, query) : raw;
    });
}

// ── LOD 渲染函数 ────────────────────────────────────────────────────────

function hideAll(grp) {
  grp.select('.lod3-label').style('display', 'none');
  grp.select('.lod2-title-fo').style('display', 'none');
  grp.select('.lod2-title-underline').style('display', 'none');
  grp.select('.lod2-hover-bg').style('display', 'none');
  grp.select('.lod2-hover-stripes').style('display', 'none');
  grp.select('.lod2-hover-border').style('display', 'none');
  grp.select('.lod2-hover-fo').style('display', 'none');
  grp.select('.scroll-card-body').style('display', 'none');
  grp.select('.scroll-axis-top').style('display', 'none');
  grp.select('.scroll-axis-bottom').style('display', 'none');
  grp.select('.scroll-header-fo').style('display', 'none');
  grp.select('.scroll-header-bg').style('display', 'none');
  grp.select('.scroll-body-stripes').style('display', 'none');
  grp.select('.scroll-mid-divider').style('display', 'none');
  grp.select('.scroll-left-book-tab').style('display', 'none');
  grp.select('.scroll-left-tab-text').style('display', 'none');
  grp.select('.scroll-content-fo').style('display', 'none');
  grp.select('.lod0-divider').style('display', 'none');
  grp.select('.lod0-concept-fo').style('display', 'none');
  grp.select('.center-dot').attr('transform', null);

  grp.select('.lod0-detail-accent').style('display', 'none');
  grp.select('.lod0-section-label-detail').style('display', 'none');
  grp.select('.lod0-concept-label-html').style('display', 'none');
  grp.select('.lod0-concept-divider-html').style('display', 'none');
  grp.select('.lod0-concept-inner-html').style('display', 'none');
  grp.select('.lod0-detail-label-html').style('display', 'none');
  grp.select('.lod0-detail-divider-html').style('display', 'none');
  grp.select('.lod0-concept-inner-html').style('display', 'none');
  grp.select('.lod0-detail-inner-html').style('display', 'none');
  grp.select('.lod0-detail-fo').style('display', 'none');
  grp.select('.lod0-btn-divider').style('display', 'none');
  grp.select('.lod0-btn-area').style('display', 'none');
  grp.select('.lod0-btn-edit').style('display', 'none');
  grp.select('.lod0-btn-edit-text').style('display', 'none');
  grp.select('.lod0-btn-delete').style('display', 'none');
  grp.select('.lod0-btn-delete-text').style('display', 'none');
  grp.select('.drag-ring').style('display', 'none');
  grp.select('.drag-ring-hover-pulse').style('display', 'none');
  grp.select('.drag-ring-hitarea').style('display', 'none');
}

function applyLOD4(grp, d, anim, stroke, ts, noNoise = false) {
  anim.lod1 = 0; anim.lod2 = 0;
  const r = LAYOUT.LOD4_DOT_R;
  const floatEnabled = useStore.getState().settings.nodeFloatLod4 !== false;
  const nx = noNoise || !floatEnabled ? 0 : ANIM.NOISE_AMP_LOD4 * Math.sin(ANIM.NOISE_SPEED * ts + (d.phase ?? 0));
  const ny = noNoise || !floatEnabled ? 0 : ANIM.NOISE_AMP_LOD4 * Math.cos(ANIM.NOISE_SPEED * ts + (d.phase ?? 0) * 1.3);
  d.computedX = d.x + nx;
  d.computedY = d.y + ny;
  grp.attr('transform', `translate(${d.computedX}, ${d.computedY})`);
  grp.select('.hit-area-dot').attr('r', r * 4).attr('cx', 0).attr('cy', 0);
  grp.select('.center-dot')
    .attr('d', `M 0,-${r} A ${r},${r} 0 1,1 0,${r} A ${r},${r} 0 1,1 0,-${r} Z`)
    .attr('fill', stroke)
    .attr('opacity', 0.5)
    .style('filter', 'none');
}

function applyLOD3(grp, d, anim, stroke, ts, counterScale, noNoise = false) {
  anim.lod1 = 0; anim.lod2 = 0;
  const animBias = useStore.getState().settings.animBias ?? 1;
  const fontBias = useStore.getState().settings.fontBias ?? 1;
  const floatEnabled = useStore.getState().settings.nodeFloatLod3 !== false;
  const nx = noNoise || !floatEnabled ? 0 : ANIM.NOISE_AMP_LOD3 * Math.sin(ANIM.NOISE_SPEED * animBias * ts + (d.phase ?? 0));
  const ny = noNoise || !floatEnabled ? 0 : ANIM.NOISE_AMP_LOD3 * Math.cos(ANIM.NOISE_SPEED * animBias * ts + (d.phase ?? 0) * 1.3);
  d.computedX = d.x + nx;
  d.computedY = d.y + ny;
  grp.attr('transform', `translate(${d.computedX}, ${d.computedY}) scale(${counterScale})`);
  grp.select('.hit-area-dot').attr('r', 17).attr('cx', 0).attr('cy', 0);
  grp.select('.center-dot')
    .attr('d', 'M 0,-4.5 A 4.5,4.5 0 1,1 0,4.5 A 4.5,4.5 0 1,1 0,-4.5 Z')
    .attr('fill', stroke)
    .attr('opacity', 0.88)
    .style('filter', `drop-shadow(0 0 7px ${stroke})`);
  grp.select('.lod3-label')
    .style('display', null)
    .attr('x', 0).attr('y', -11)
    .attr('fill', '#c3c3e6')
    .attr('font-size', `${FONT.LOD3_LABEL * fontBias}px`)
    .attr('opacity', 0.88);
  const searchQuery = useStore.getState().searchQuery;
  const isSearchHit = useStore.getState().searchResultIds.has(d.id);
  setHighlightedSvgText(grp.select('.lod3-label'), d.name ?? '', isSearchHit ? searchQuery : '', '#c3c3e6', '#00ff88');
  // ── 拖拽环（碰撞箱反飘动，渲染层跟随节点噪声）──
  renderRing(grp, d, anim, '#ffffff', { cx: 0, cy: 0, r: 14 }, false, 'none', {nx, ny}, RING.HIT_OUTER_EXTRA);
}

function applyLOD2(grp, d, anim, stroke, ts, counterScale, frameScale) {
  anim.lod0 = 0; anim.lod1 = 0;
  const animBias = useStore.getState().settings.animBias ?? 1;
  const fontBias = useStore.getState().settings.fontBias ?? 1;
  const floatEnabled = useStore.getState().settings.nodeFloatLod2 !== false;
  anim.lod2 = Math.min(1.0, anim.lod2 + ANIM.LOD2_SPEED * animBias * frameScale);
  const t2 = anim.lod2;
  const hoverT = anim.hoverT;
  // 常态化摘要舱（projection setting constantLod2Summary）：开启时摘要舱无需 hover 常驻，
  // 由 LOD2 展开动画 t2 驱动；hover 的视觉反馈仍由原始 hoverT 驱动。
  const constantSummary = (useStore.getState().resolvedProjectionSettings ?? {}).constantLod2Summary ?? false;
  const effectiveHoverT = constantSummary ? t2 : hoverT;

  const nx = floatEnabled ? ANIM.NOISE_AMP_LOD2 * Math.sin(ANIM.NOISE_SPEED * animBias * ts + (d.phase ?? 0)) : 0;
  const ny = floatEnabled ? ANIM.NOISE_AMP_LOD2 * Math.cos(ANIM.NOISE_SPEED * animBias * ts + (d.phase ?? 0) * 1.3) : 0;
  d.computedX = d.x + nx;
  d.computedY = d.y + ny;

  grp.attr('transform', `translate(${d.x}, ${d.y}) scale(${counterScale})`);
  grp.select('.hit-area-dot').attr('r', 17).attr('cx', 0).attr('cy', 0);

  grp.select('.center-dot')
    .attr('transform', `translate(${nx}, ${ny})`)
    .attr('d', hoverT > 0.5
      ? 'M 0,-8 L 2,-2 L 8,0 L 2,2 L 0,8 L -2,2 L -8,0 L -2,-2 Z'
      : 'M 0,-4.5 A 4.5,4.5 0 1,1 0,4.5 A 4.5,4.5 0 1,1 0,-4.5 Z')
    .attr('fill', stroke)
    .attr('opacity', 0.9 + hoverT * 0.1)
    .style('filter', `drop-shadow(0 0 ${7 + hoverT * 3}px ${stroke})`);

  if (d._lod2CachedName !== d.name) {
    d._lod2CachedName = d.name;
    d.measuredNameW = _lod2MeasureCtx.measureText(d.name ?? '').width + 16;
  }
  const fullW = (d.measuredNameW ?? 80) * fontBias;
  const currentTitleW = t2 * fullW;
  const textOpacity = t2 < ANIM.TEXT_APPEAR_THRESHOLD
    ? 0
    : (t2 - ANIM.TEXT_APPEAR_THRESHOLD) / (1 - ANIM.TEXT_APPEAR_THRESHOLD);

  grp.select('.lod2-title-fo')
    .style('display', null)
    .attr('x', -LAYOUT.LOD2_GAP - currentTitleW)
    .attr('y', -LAYOUT.LOD2_FO_H / 2)
    .attr('width', currentTitleW)
    .attr('height', LAYOUT.LOD2_FO_H)
    .attr('opacity', textOpacity);
  const searchQuery2 = useStore.getState().searchQuery;
  const isSearchHit2 = useStore.getState().searchResultIds.has(d.id);
  const titleEl = grp.select('.lod2-title-span').node();
  if (titleEl) {
    titleEl.innerHTML = isSearchHit2 && searchQuery2
      ? getHighlightedHtml(d.name ?? '', searchQuery2, '#c3c3e6', '#00ff88')
      : (d.name ?? '');
  }

  const ulY = LAYOUT.LOD2_FO_H / 2 + LAYOUT.LOD2_UNDERLINE_YGAP;
  grp.select('.lod2-title-underline')
    .style('display', null)
    .attr('x1', -LAYOUT.LOD2_GAP - currentTitleW - LAYOUT.LOD2_UNDERLINE_XSHIFT)
    .attr('y1', ulY)
    .attr('x2', -LAYOUT.LOD2_GAP - LAYOUT.LOD2_UNDERLINE_XSHIFT)
    .attr('y2', ulY)
    .attr('stroke', stroke)
    .attr('stroke-width', 1.2)
    .attr('opacity', t2 * 0.65);

  if (effectiveHoverT > 0) {
    const currentHoverW = effectiveHoverT * LAYOUT.HOVER_BOX_W;
    const boxX = LAYOUT.HOVER_BOX_GAP;
    const boxY = -LAYOUT.HOVER_BOX_H / 2;
    grp.select('.lod2-hover-bg')
      .style('display', null)
      .attr('x', boxX).attr('y', boxY)
      .attr('width', currentHoverW).attr('height', LAYOUT.HOVER_BOX_H);
    grp.select('.lod2-hover-stripes')
      .style('display', null)
      .attr('x', boxX).attr('y', boxY)
      .attr('width', currentHoverW).attr('height', LAYOUT.HOVER_BOX_H)
      .attr('opacity', 0.55);
    grp.select('.lod2-hover-border')
      .style('display', null)
      .attr('x', boxX).attr('y', boxY)
      .attr('width', currentHoverW).attr('height', LAYOUT.HOVER_BOX_H)
      .attr('stroke', stroke).attr('stroke-width', 0.8)
      .attr('opacity', effectiveHoverT * 0.7);
    grp.select('.lod2-hover-fo')
      .style('display', null)
      .attr('x', boxX).attr('y', boxY)
      .attr('width', currentHoverW).attr('height', LAYOUT.HOVER_BOX_H)
      .attr('opacity', effectiveHoverT);
    const hoverSummaryEl = grp.select('.lod2-hover-fo div').node();
    if (hoverSummaryEl) {
      // 脏检查：仅当摘要内容或搜索状态变化时重新 renderMarkdown。
      // 常态化摘要舱开启时每个 LOD2 节点每帧都走到这里，每帧 renderMarkdown
      // （DOM 解析）在多节点场景下会成为帧预算黑洞。
      const rawSummary = d.summaryHtml || (d.summary ?? '');
      const searchKey = isSearchHit2 && searchQuery2 ? searchQuery2 : '';
      const cacheKey = rawSummary + '\u0000' + searchKey;
      if (d._lod2SummaryCacheKey !== cacheKey) {
        d._lod2SummaryCacheKey = cacheKey;
        const rawHover = renderMarkdown(rawSummary);
        hoverSummaryEl.innerHTML = searchKey
          ? highlightHtmlContent(rawHover, searchQuery2)
          : rawHover;
      }
    }
  } else {
    grp.select('.lod2-hover-bg').style('display', 'none');
    grp.select('.lod2-hover-stripes').style('display', 'none');
    grp.select('.lod2-hover-border').style('display', 'none');
    grp.select('.lod2-hover-fo').style('display', 'none');
  }

  // ── 拖拽环（碰撞箱反飘动，渲染层跟随节点噪声）──
  // LOD2 组在 d.x,d.y（无噪声），碰撞箱不需偏移，视觉环手动加噪声偏移
  renderRing(grp, d, anim, '#ffffff', { cx: 0, cy: 0, r: 20 }, false, 'none', {nx: 0, ny: 0}, RING.HIT_OUTER_EXTRA);
  grp.select('.drag-ring').attr('transform', `translate(${nx}, ${ny})`);
}

function applyLOD1(grp, d, anim, stroke, color, currentZoom, frameScale) {
  anim.lod0 = 0; anim.lod2 = 0;
  const fontBias = useStore.getState().settings.fontBias ?? 1;
  anim.lod1 = Math.min(1.0, anim.lod1 + ANIM.LOD1_SPEED * frameScale);
  grp.select('.lod0-summary-inner').style('font-size', `${FONT.LOD1_SUMMARY * fontBias}px`).style('padding', '14px 16px 16px 16px');
  grp.select('.lod0-concept-inner-html').style('font-size', `${FONT.LOD0_CONCEPT * fontBias}px`).style('padding', '12px 16px 16px 16px');
  grp.select('.lod0-detail-inner-html').style('font-size', '12px').style('padding', '0 16px 16px 16px');
  grp.select('.lod0-summary-label-html').style('padding', '0 16px');
  grp.select('.lod0-summary-divider-html').style('margin', '4px 16px 0 16px');
  grp.select('.lod0-concept-label-html').style('padding', '0 16px');
  grp.select('.lod0-concept-divider-html').style('margin', '4px 16px 0 16px');
  grp.select('.lod0-detail-label-html').style('padding', '0 16px');
  grp.select('.lod0-detail-divider-html').style('margin', '4px 16px 0 16px');
  const t1 = anim.lod1;
  const { CARD_W, CARD_H, HEADER_H, LEFT_BOOK_TAB_W } = LAYOUT;

  d.computedX = d.x;
  d.computedY = d.y;

  const counterScale = Math.pow(currentZoom, -0.75);
  grp.attr('transform', `translate(${d.x}, ${d.y}) scale(${counterScale})`);
  // 扩大 hit-area-dot 覆盖整个卡片，hover 卡片任意位置都触发节点 hover
  const cardRadius = Math.sqrt((CARD_W / 2) ** 2 + (CARD_H / 2) ** 2);
  grp.select('.hit-area-dot').attr('r', cardRadius).attr('cx', 0).attr('cy', 0);

  const tWidth = t1 < 0.3 ? t1 / 0.3 : 1.0;
  const tHeight = t1 < 0.3 ? 0.01 : (t1 - 0.3) / 0.7;
  const currentW = tWidth * CARD_W;
  const currentH = tHeight * CARD_H;
  const cardX = -currentW / 2;
  const cardY = -currentH / 2;

  grp.select('.center-dot')
    .attr('d', 'M 0,-4.5 A 4.5,4.5 0 1,1 0,4.5 A 4.5,4.5 0 1,1 0,-4.5 Z')
    .attr('fill', stroke)
    .attr('opacity', Math.max(0, 1.0 - tHeight * 2.5))
    .style('filter', 'none');

  if (tHeight > 0.01) {
    grp.select('.scroll-axis-top')
      .style('display', null)
      .attr('x1', cardX).attr('y1', cardY)
      .attr('x2', cardX + currentW).attr('y2', cardY)
      .attr('stroke', stroke).attr('stroke-width', 2.2).attr('opacity', tHeight);
    grp.select('.scroll-axis-bottom')
      .style('display', null)
      .attr('x1', cardX).attr('y1', cardY + currentH)
      .attr('x2', cardX + currentW).attr('y2', cardY + currentH)
      .attr('stroke', stroke).attr('stroke-width', 2.2).attr('opacity', tHeight);
  }

  grp.select('.scroll-card-body')
    .style('display', null)
    .attr('x', cardX).attr('y', cardY)
    .attr('width', currentW).attr('height', currentH)
    .attr('stroke', stroke).attr('stroke-width', 0.8)
    .attr('opacity', tWidth)
    .style('filter', `drop-shadow(0 0 ${tWidth * 6}px ${stroke}1a)`);

  grp.select('.scroll-header-bg')
    .style('display', null)
    .attr('x', cardX + 0.5).attr('y', cardY + 0.5)
    .attr('width', Math.max(0, currentW - 1.0))
    .attr('height', Math.min(HEADER_H, currentH))
    .attr('opacity', tWidth * 0.9);

  if (currentH > HEADER_H) {
    grp.select('.scroll-body-stripes')
      .style('display', null)
      .attr('x', cardX + 0.5).attr('y', cardY + HEADER_H)
      .attr('width', Math.max(0, currentW - 1.0))
      .attr('height', Math.max(0, currentH - HEADER_H - 0.5))
      .attr('opacity', tWidth);
    grp.select('.scroll-mid-divider')
      .style('display', null)
      .attr('x1', cardX).attr('y1', cardY + HEADER_H)
      .attr('x2', cardX + currentW).attr('y2', cardY + HEADER_H)
      .attr('stroke', stroke).attr('opacity', tWidth * 0.35);
  }

  if (currentH >= 40) {
    const tabHeight = TYPE_TAB.TAB_H;
    const tabY = cardY + 10;
    grp.select('.scroll-left-book-tab')
      .style('display', null)
      .attr('d', `M ${cardX},${tabY} L ${cardX - LEFT_BOOK_TAB_W},${tabY + 3} L ${cardX - LEFT_BOOK_TAB_W},${tabY + tabHeight - 7} L ${cardX},${tabY + tabHeight} Z`)
      .attr('fill', color).attr('opacity', tWidth);
    // 自适应字号/对比文字色；baseline 取字形带中点，让文字在 tab 宽度内居中
    const tabFs = applyTypeTabStyle(grp, d, color, 1);
    const tabTextX = cardX - (LEFT_BOOK_TAB_W - tabFs * TYPE_TAB.CAP_RATIO) / 2;
    grp.select('.scroll-left-tab-text')
      .style('display', null)
      .attr('transform', `translate(${tabTextX}, ${tabY + tabHeight / 2 - 2}) rotate(-90)`)
      .attr('opacity', tWidth);
  }

  grp.select('.lod0-scrollable-area')
    .style('overflow', 'visible')
    .style('flex', 'none')
    .style('background', 'transparent');

  if (t1 > 0.7) {
    const fadeT = (t1 - 0.7) / 0.3;
    grp.select('.scroll-header-fo')
      .style('display', null)
      .attr('x', cardX).attr('y', cardY)
      .attr('width', currentW).attr('height', HEADER_H)
      .attr('opacity', fadeT);
    grp.select('.lod0-header-title')
      .style('font-size', `${FONT.LOD1_HEADER * fontBias}px`);
    grp.select('.lod0-header-layout')
      .style('padding', '0 14px');
    const lod1Query = useStore.getState().searchQuery;
    const lod1Hit = useStore.getState().searchResultIds.has(d.id);
    const lod1TitleEl = grp.select('.lod0-header-title').node();
    if (lod1TitleEl) {
      lod1TitleEl.innerHTML = lod1Hit && lod1Query
        ? getHighlightedHtml(d.name ?? '', lod1Query, '#ffffff', '#00ff88')
        : (d.name ?? '');
    }
    const lod1SummaryEl = grp.select('.lod0-summary-inner').node();
    if (lod1SummaryEl) {
      const rawSummary = renderMarkdown(d.summaryHtml || (d.summary ?? ''));
      lod1SummaryEl.innerHTML = lod1Hit && lod1Query
        ? highlightHtmlContent(rawSummary, lod1Query)
        : rawSummary;
    }
    grp.select('.scroll-content-fo')
      .style('display', null)
      .attr('x', cardX).attr('y', cardY + HEADER_H)
      .attr('width', currentW).attr('height', currentH - HEADER_H)
      .attr('opacity', fadeT);
    grp.select('.lod1-tags-box').style('display', 'flex');
    grp.select('.lod0-tags-box').style('display', 'none');
    grp.select('.lod0-summary-label-html').style('display', 'none');
    grp.select('.lod0-summary-divider-html').style('display', 'none');
    grp.select('.lod0-concept-label-html').style('display', 'none');
    grp.select('.lod0-concept-divider-html').style('display', 'none');
    grp.select('.lod0-concept-inner-html').style('display', 'none');
grp.select('.lod0-detail-label-html').style('display', 'none');
    grp.select('.lod0-detail-divider-html').style('display', 'none');
  }
  // ── 连接端口：仅在边缘离开状态或连线拖拽状态显示，始终完整位于卡片外侧 ──
  const portTarget = d._connectionPortTarget ?? d._edgePortTarget;
  if (!portTarget) {
    grp.select('.drag-ring').style('display', 'none');
    grp.select('.drag-ring-hover-pulse').style('display', 'none');
    grp.select('.drag-ring-hitarea').style('display', 'none');
    anim.cardPort = null;
    return;
  }
  let targetPort;
  if (d._connectionPortTarget) {
    const dx = portTarget.x - d.x;
    const dy = portTarget.y - d.y;
    const scale = Math.min(
      (currentW / 2) / Math.max(Math.abs(dx), 0.0001),
      (currentH / 2) / Math.max(Math.abs(dy), 0.0001),
    );
    const edgeX = dx * scale;
    const edgeY = dy * scale;
    const directionLength = Math.hypot(dx, dy) || 1;
    targetPort = {
      x: edgeX + (dx / directionLength) * LAYOUT.CARD_PORT_EDGE_OFFSET,
      y: edgeY + (dy / directionLength) * LAYOUT.CARD_PORT_EDGE_OFFSET,
    };
  } else if (portTarget.mode === 'resting') {
    targetPort = {
      x: 0,
      y: currentH / 2 + LAYOUT.CARD_PORT_EDGE_OFFSET,
    };
  } else {
    const edgeX = (portTarget.edgeX - d.x) / counterScale;
    const edgeY = (portTarget.edgeY - d.y) / counterScale;
    const outwardX = (portTarget.x - portTarget.edgeX) / counterScale;
    const outwardY = (portTarget.y - portTarget.edgeY) / counterScale;
    const edgeDistance = Math.hypot(outwardX, outwardY) || 1;
    targetPort = {
      x: edgeX + (outwardX / edgeDistance) * LAYOUT.CARD_PORT_EDGE_OFFSET,
      y: edgeY + (outwardY / edgeDistance) * LAYOUT.CARD_PORT_EDGE_OFFSET,
    };
  }
  const followSpeed = 1 - Math.pow(1 - ANIM.CARD_PORT_FOLLOW_SPEED, frameScale);
  const currentPort = anim.cardPort ?? targetPort;
  currentPort.x += (targetPort.x - currentPort.x) * followSpeed;
  currentPort.y += (targetPort.y - currentPort.y) * followSpeed;
  anim.cardPort = currentPort;
  renderRing(grp, d, anim, '#ffffff', { cx: currentPort.x, cy: currentPort.y, r: LAYOUT.CARD_PORT_R }, true, '#07070f');
}

function applyLOD0(grp, d, anim, stroke, color, currentZoom, frameScale, isDetailMode = false) {
  anim.lod1 = 0; anim.lod2 = 0;
  const fontBias = useStore.getState().settings.fontBias ?? 1;
  const animBias = useStore.getState().settings.animBias ?? 1;
  anim.lod0 = Math.min(1.0, anim.lod0 + ANIM.LOD0_SPEED * animBias * frameScale);
  const t = anim.lod0;
  const { HEADER_H, LEFT_BOOK_TAB_W, LOD0_CARD_W, LOD0_SUMMARY_H } = LAYOUT;
  const { LOD0_CARD_PHASE_SPLIT, LOD0_DIVIDER_SWEEP_END, LOD0_TEXT_START, LOD0_CONCEPT_SLIDE_PX, LOD0_DETAIL_START, LOD0_DETAIL_SLIDE_PX, LOD0_BTN_FADE_START } = ANIM;

  const targetCardW = isDetailMode ? LOD_MINUS_ONE.CARD_W : LOD0_CARD_W;
  const baseH = d.lod0ComputedH ?? LAYOUT.LOD0_CARD_H_MIN;
  const targetDetailExtraH = isDetailMode ? LOD_MINUS_ONE.DETAIL_MIN_H + LOD_MINUS_ONE.BUTTON_AREA_H + 40 : 0;
  anim.lodMinusOne = isDetailMode
    ? Math.min(1, (anim.lodMinusOne ?? 0) + ANIM.LOD_MINUS_ONE_SPEED * animBias * frameScale)
    : Math.max(0, (anim.lodMinusOne ?? 0) - ANIM.LOD_MINUS_ONE_SPEED * animBias * 3 * frameScale);
  const cardW = LOD0_CARD_W + (targetCardW - LOD0_CARD_W) * anim.lodMinusOne;

  const measuredH = (isDetailMode && d._lodMinusOneRawCardH) ? d._lodMinusOneRawCardH : null;
  const rawTargetH = measuredH ?? (baseH + targetDetailExtraH);
  // 卡片屏幕高度 = cardH × 根zoom k × counterScale k^-0.75 = cardH × k^0.25（见下方 transform）。
  // CARD_MAX_H_RATIO 约束的是视口占比，clamp 必须换算到世界坐标（除以 k^0.25）——
  // 旧实现直接拿屏幕像素 HEIGHT 夹世界坐标，只在 k=1 成立，放大时卡片会撑破视口上下。
  const screenScale = Math.pow(currentZoom, 0.25);
  const maxWorldH = (HEIGHT * LOD_MINUS_ONE.CARD_MAX_H_RATIO) / screenScale;
  const clampedTargetH = Math.min(rawTargetH, maxWorldH);
  // CARD_MIN_H 下限不得突破 maxWorldH 上限（高缩放下 600 的下限同样会超出视口）
  const targetCardH = isDetailMode ? Math.min(maxWorldH, Math.max(LOD_MINUS_ONE.CARD_MIN_H, clampedTargetH)) : clampedTargetH;
  const cardH = baseH + (targetCardH - baseH) * anim.lodMinusOne;
  if (!isDetailMode) {
    d._lodMinusOneRawCardH = null;
    d._lodMinusOneLogged = false;
  }

  d.computedX = d.x;
  d.computedY = d.y;

  const counterScale = Math.pow(currentZoom, -0.75);
  grp.attr('transform', `translate(${d.x}, ${d.y}) scale(${counterScale})`);
  grp.select('.hit-area-dot').attr('r', 40).attr('cx', 0).attr('cy', 0);

  const tCard = Math.min(1.0, t / LOD0_CARD_PHASE_SPLIT);
  const tWidth = tCard < 0.3 ? tCard / 0.3 : 1.0;
  const tHeight = tCard < 0.3 ? 0.01 : (tCard - 0.3) / 0.7;
  const currentW = tWidth * cardW;
  const currentH = tHeight * cardH;
  const cardX = -currentW / 2;
  const cardY = -currentH / 2;

  grp.select('.center-dot')
    .attr('d', 'M 0,-4.5 A 4.5,4.5 0 1,1 0,4.5 A 4.5,4.5 0 1,1 0,-4.5 Z')
    .attr('fill', stroke)
    .attr('opacity', Math.max(0, 1.0 - tHeight * 2.5))
    .style('filter', 'none');

  if (tHeight > 0.01) {
    grp.select('.scroll-axis-top')
      .style('display', null)
      .attr('x1', cardX).attr('y1', cardY)
      .attr('x2', cardX + currentW).attr('y2', cardY)
      .attr('stroke', stroke).attr('stroke-width', 2.2).attr('opacity', tHeight);
    grp.select('.scroll-axis-bottom')
      .style('display', null)
      .attr('x1', cardX).attr('y1', cardY + currentH)
      .attr('x2', cardX + currentW).attr('y2', cardY + currentH)
      .attr('stroke', stroke).attr('stroke-width', 2.2).attr('opacity', tHeight);
  }

  grp.select('.scroll-card-body')
    .style('display', null)
    .attr('x', cardX).attr('y', cardY)
    .attr('width', currentW).attr('height', currentH)
    .attr('stroke', stroke).attr('stroke-width', 0.8)
    .attr('opacity', tWidth)
    .style('filter', `drop-shadow(0 0 ${tWidth * 8}px ${stroke}22)`);

  grp.select('.scroll-header-bg')
    .style('display', null)
    .attr('x', cardX + 0.5).attr('y', cardY + 0.5)
    .attr('width', Math.max(0, currentW - 1.0))
    .attr('height', Math.min(HEADER_H, currentH))
    .attr('opacity', tWidth * 0.9);

  // stripes + mid-detail 模式下也显示
  if (currentH > HEADER_H) {
    grp.select('.scroll-body-stripes')
      .style('display', null)
      .attr('x', cardX + 0.5).attr('y', cardY + HEADER_H)
      .attr('width', Math.max(0, currentW - 1.0))
      .attr('height', Math.max(0, currentH - HEADER_H - 0.5))
      .attr('opacity', tWidth);
    grp.select('.scroll-mid-divider')
      .style('display', null)
      .attr('x1', cardX).attr('y1', cardY + HEADER_H)
      .attr('x2', cardX + currentW).attr('y2', cardY + HEADER_H)
      .attr('stroke', stroke).attr('opacity', tWidth * 0.35);
  }

  if (currentH >= 40) {
    const tabHeight = TYPE_TAB.TAB_H;
    const tabY = cardY + 10;
    grp.select('.scroll-left-book-tab')
      .style('display', null)
      .attr('d', `M ${cardX},${tabY} L ${cardX - LEFT_BOOK_TAB_W},${tabY + 3} L ${cardX - LEFT_BOOK_TAB_W},${tabY + tabHeight - 7} L ${cardX},${tabY + tabHeight} Z`)
      .attr('fill', color).attr('opacity', tWidth);
    // 自适应字号/对比文字色；baseline 取字形带中点，让文字在 tab 宽度内居中
    const tabFs = applyTypeTabStyle(grp, d, color, 1);
    const tabTextX = cardX - (LEFT_BOOK_TAB_W - tabFs * TYPE_TAB.CAP_RATIO) / 2;
    grp.select('.scroll-left-tab-text')
      .style('display', null)
      .attr('transform', `translate(${tabTextX}, ${tabY + tabHeight / 2 - 2}) rotate(-90)`)
      .attr('opacity', tWidth);
  }

  const effectiveHeaderH = isDetailMode ? 55 : HEADER_H;

  // 非detail模式：重置scrollable-area样式，清理LOD-1可能残留的深色背景/滚动/伸缩
  if (!isDetailMode) {
    grp.select('.lod0-scrollable-area')
      .style('overflow', 'visible')
      .style('flex', 'none')
      .style('background', 'transparent');
  }

  if (tCard > 0.7) {
    const fadeT = (tCard - 0.7) / 0.3;

    // 标题栏独立定位（固定在卡片顶部，不参与内容区）
    grp.select('.scroll-header-fo')
      .style('display', null)
      .attr('x', cardX).attr('y', cardY)
      .attr('width', currentW).attr('height', effectiveHeaderH)
      .attr('opacity', fadeT);

    // LOD-0 默认 style（LOD-1 覆盖由 applyDetailOverlay 处理）
    grp.select('.lod0-header-title').style('font-size', `${FONT.LOD0_HEADER * fontBias}px`);
    grp.select('.lod0-summary-label-html').style('display', 'none').style('padding', '0 16px');
    grp.select('.lod0-summary-divider-html').style('display', 'none').style('margin', '4px 16px 0 16px');
    grp.select('.lod0-summary-inner').style('font-size', '12px').style('padding', '14px 16px 16px 16px');
    grp.select('.lod0-concept-label-html').style('padding', '0 16px');
    grp.select('.lod0-concept-divider-html').style('margin', '4px 16px 0 16px');
    grp.select('.lod0-concept-inner-html').style('font-size', '11.5px').style('padding', '12px 16px 16px 16px');
    grp.select('.lod0-detail-label-html').style('padding', '0 16px');
    grp.select('.lod0-detail-divider-html').style('margin', '4px 16px 0 16px');
    grp.select('.lod0-detail-inner-html').style('font-size', '12px').style('padding', '0 16px 16px 16px');

    const contentY = cardY + effectiveHeaderH;
    const summaryFoH = currentH - effectiveHeaderH;
    grp.select('.scroll-content-fo')
      .style('display', null)
      .attr('x', cardX).attr('y', contentY)
      .attr('width', currentW)
      .attr('height', summaryFoH)
      .attr('opacity', fadeT);

    grp.select('.lod1-tags-box').style('display', 'none');
    grp.select('.lod0-tags-box').style('display', 'flex');
  }

  // 根据模式动态设置 content FO 内部 layout 的 pointer-events
  // LOD1 模式下设为 none 让点击穿透到 .node 触发 Focus 进入
  // LOD-1 模式下设为 auto 允许文字选择和按钮交互
  grp.select('.scroll-content-fo div')
    .style('pointer-events', isDetailMode ? 'auto' : 'none');

  // Phase 2 (t PHASE_SPLIT→DETAIL_START): concept区stagger
  const tConcept = Math.max(0, (t - LOD0_CARD_PHASE_SPLIT) / (LOD0_DETAIL_START - LOD0_CARD_PHASE_SPLIT));
  const tDivider = Math.min(1.0, tConcept / LOD0_DIVIDER_SWEEP_END);
  const tConceptText = Math.max(0, (tConcept - LOD0_TEXT_START) / (1 - LOD0_TEXT_START));

  const conceptLabelY = cardY + HEADER_H + LOD0_SUMMARY_H - 2;

  const conceptY = conceptLabelY + 24;
  const conceptH = currentH - conceptY + cardY;
  if (tConcept > 0 && conceptH > 0) {
    // Concept label + 分割线：LOD-0 默认隐藏 label，只显示分割线+正文
    grp.select('.lod0-concept-label-html').style('display', 'none');
    grp.select('.lod0-concept-divider-html')
      .style('display', tConcept > 0.15 ? null : 'none')
      .style('opacity', Math.min(1, (tConcept - 0.15) / 0.3));

    grp.select('.lod0-concept-inner-html')
      .style('display', tConceptText > 0 ? null : 'none')
      .style('opacity', Math.min(1, tConceptText));

    grp.select('.lod0-concept-fo').style('display', 'none');
  }

  // 非 detail 模式：重置 lodMinusOne 清除标记
  if (!isDetailMode) {
    // detailRenderState 已通过状态转换检测统一清空
  }

  // 返回 layout 供 applyDetailOverlay 使用（始终返回，detail 渲染不依赖 tCard 阈值）
  if (isDetailMode) {
    const fadeT = tCard > 0.7 ? (tCard - 0.7) / 0.3 : 0;
    return { cardX, cardY, currentW, currentH, effectiveHeaderH, fadeT, conceptY, conceptH, tConcept, stroke, color };
  }
  return null;
}

// ── applyDetailOverlay：所有 LOD-1 视觉覆盖的唯一入口 ──
// 加新 LOD-1 功能只需要改这个函数，不需要碰 applyLOD0
function applyDetailOverlay(grp, d, anim, L) {
  const fontBias = useStore.getState().settings.fontBias ?? 1;
  const { cardX, cardY, currentW, currentH, effectiveHeaderH, fadeT, conceptY, conceptH, tConcept, stroke, color } = L;

  // ── Header 放大 ──
  const detailScale = 1.5;
  grp.select('.lod0-header-title')
    .style('font-size', `${LOD_MINUS_ONE.FONT_SIZE_HEADER * fontBias}px`);
  grp.select('.lod0-header-layout')
    .style('padding', `0 ${12 * detailScale}px 0 ${20 * detailScale}px`);

  // 标签整体等比放大：高度75→112.5，宽度16→24
  const detailTabH = TYPE_TAB.TAB_H * detailScale;
  const detailTabW = LAYOUT.LEFT_BOOK_TAB_W * detailScale;
  const detailTabY = cardY + 10 * detailScale;
  grp.select('.scroll-left-book-tab')
    .attr('d', `M ${cardX},${detailTabY} L ${cardX - detailTabW},${detailTabY + 3 * detailScale} L ${cardX - detailTabW},${detailTabY + detailTabH - 7 * detailScale} L ${cardX},${detailTabY + detailTabH} Z`);
  // 自适应字号/对比文字色；baseline 取字形带中点，让文字在 tab 宽度内居中
  const tabFs = applyTypeTabStyle(grp, d, color, detailScale);
  const tabTextX = cardX - (detailTabW - tabFs * TYPE_TAB.CAP_RATIO) / 2;
  grp.select('.scroll-left-tab-text')
    .attr('transform', `translate(${tabTextX}, ${detailTabY + detailTabH / 2 - 2 * detailScale}) rotate(-90)`);

  // ── Summary label/divider：入场动画 ──
  const summaryVisible = fadeT > 0.3;
  grp.select('.lod0-summary-label-html')
    .style('display', summaryVisible ? null : 'none');
  grp.select('.lod0-summary-divider-html')
    .style('display', summaryVisible ? null : 'none');
  if (summaryVisible && !(detailRenderState.get(d.id)?.summaryLabelPlayed)) {
    const s = detailRenderState.get(d.id);
    if (s) s.summaryLabelPlayed = true;
    grp.select('.lod0-summary-label-html')
      .style('animation', 'detailSlideInLeft 0.4s ease-out both');
    grp.select('.lod0-summary-divider-html')
      .style('animation', 'detailFadeIn 0.45s ease-out both');
  }

  // ── Content FO 高度：减去 BUTTON_AREA_H 为底部按钮区留空间 ──
  const contentFoH = Math.max(0, currentH - effectiveHeaderH - LOD_MINUS_ONE.BUTTON_AREA_H);
  grp.select('.scroll-content-fo')
    .attr('height', contentFoH);

  // LOD-1下恢复scrollable-area为可滚动容器，带沉浸式阅读背景
  grp.select('.lod0-scrollable-area')
    .style('overflow', 'auto')
    .style('flex', '1')
    .style('background', 'linear-gradient(to right, transparent 0%, #0a0a14 6px, #0a0a14 calc(100% - 6px), transparent 100%)');

  // ── Concept label/divider：入场动画 ──
  if (tConcept > 0 && conceptH > 0) {
    const conceptVisible = tConcept > 0.15;
    grp.select('.lod0-concept-label-html')
      .style('display', conceptVisible ? null : 'none');
    grp.select('.lod0-concept-divider-html')
      .style('display', conceptVisible ? null : 'none');
    if (conceptVisible && !(detailRenderState.get(d.id)?.conceptLabelPlayed)) {
      const s = detailRenderState.get(d.id);
      if (s) s.conceptLabelPlayed = true;
      grp.select('.lod0-concept-label-html')
        .style('animation', 'detailSlideInLeft 0.4s ease-out both');
      grp.select('.lod0-concept-divider-html')
        .style('animation', 'detailFadeIn 0.45s ease-out both');
    }
  }

  // ── Phase 3: Detail区 + 按钮 ──
  const L_OD = LOD_MINUS_ONE;
  const detailLabelY = conceptY + conceptH + L_OD.SECTION_GAP;

  // 首次进入：触发 CSS animation + markdown 渲染
  const state = detailRenderState.get(d.id);
  const alreadyEntered = state?.animPlayed ?? false;
  if (!alreadyEntered) {
    const newState = { animPlayed: true, summaryLabelPlayed: state?.summaryLabelPlayed ?? false, conceptLabelPlayed: state?.conceptLabelPlayed ?? false, markdownRendered: false, focusDone: false };
    detailRenderState.set(d.id, newState);

    grp.select('.lod0-detail-label-html')
      .style('display', null)
      .style('animation', 'detailSlideIn 0.4s ease-out both');
    grp.select('.lod0-detail-divider-html')
      .style('display', null)
      .style('animation', 'detailFadeIn 0.45s ease-out both');

    const detailEl = grp.select('.lod0-detail-inner-html');
    if (!newState.markdownRendered) {
      newState.markdownRendered = true;
      try {
        const raw = d.detail ?? '<span style="color:#4a4a8a;font-style:italic;">Loading detail...</span>';
        detailEl.html(renderMarkdown(raw));
      } catch (e) {
        detailEl.text(d.detail ?? 'Loading detail...');
      }
    }
    detailEl
      .style('display', null)
      .style('animation', 'detailSlideIn 0.4s 0.06s ease-out both');

    grp.select('.lod0-btn-divider')
      .style('display', null)
      .style('animation', 'detailFadeIn 0.35s 0.12s ease-out both');
    grp.select('.lod0-btn-area')
      .style('display', null)
      .style('animation', 'detailFadeIn 0.35s 0.12s ease-out both');
    grp.select('.lod0-btn-edit')
      .style('display', null)
      .style('animation', 'detailPopIn 0.4s 0.15s ease-out both');
    grp.select('.lod0-btn-edit-text')
      .style('display', null)
      .style('animation', 'detailPopIn 0.4s 0.15s ease-out both');
    grp.select('.lod0-btn-delete')
      .style('display', null)
      .style('animation', 'detailPopIn 0.4s 0.15s ease-out both');
    grp.select('.lod0-btn-delete-text')
      .style('display', null)
      .style('animation', 'detailPopIn 0.4s 0.15s ease-out both');
  }

  // ── Padding / 字号覆盖 ──
  const px = L_OD.CONTENT_PADDING_X;
  grp.select('.lod0-summary-label-html').style('padding', `0 ${px}px`);
  grp.select('.lod0-summary-divider-html').style('margin', `4px ${px}px 0 ${px}px`);
  grp.select('.lod0-summary-inner')
    .style('font-size', `${L_OD.FONT_SIZE_SUMMARY * fontBias}px`)
    .style('padding', `14px ${px}px 16px ${px}px`);
  grp.select('.lod0-concept-label-html').style('padding', `0 ${px}px`);
  grp.select('.lod0-concept-divider-html').style('margin', `4px ${px}px 0 ${px}px`);
  grp.select('.lod0-concept-inner-html')
    .style('font-size', `${L_OD.FONT_SIZE_CONCEPT * fontBias}px`)
    .style('padding', `12px ${px}px 16px ${px}px`);
  grp.select('.lod0-detail-label-html').style('padding', `0 ${px}px`);
  grp.select('.lod0-detail-divider-html').style('margin', `4px ${px}px 0 ${px}px`);
  grp.select('.lod0-detail-inner-html')
    .style('font-size', `${L_OD.FONT_SIZE_DETAIL * fontBias}px`)
    .style('padding', `12px ${px}px 16px ${px}px`);

  // 已进入后：维持 display
  if (alreadyEntered) {
    grp.select('.lod0-detail-label-html').style('display', null);
    grp.select('.lod0-detail-divider-html').style('display', null);
    grp.select('.lod0-detail-inner-html').style('display', null);
    grp.select('.lod0-btn-divider').style('display', null);
    grp.select('.lod0-btn-area').style('display', null);
    grp.select('.lod0-btn-edit').style('display', null);
    grp.select('.lod0-btn-edit-text').style('display', null);
    grp.select('.lod0-btn-delete').style('display', null);
    grp.select('.lod0-btn-delete-text').style('display', null);

    // 异步fetch场景：首次渲染时detail尚未就绪，DOM中是loading占位符。
    // fetch返回后setNodes触发重渲染，但markdownRendered已为true，不会重新渲染。
    // 此处检测detail已就绪但DOM仍是loading，则重新渲染。
    if (d.detail && !state.markdownRendered) {
      // 实际上markdownRendered在首次渲染时已设为true，这里用DOM内容判断
    }
    const detailEl = grp.select('.lod0-detail-inner-html');
    const domText = detailEl.node()?.textContent ?? '';
    if (d.detail && domText.includes('Loading detail')) {
      state.markdownRendered = true; // 确保不再重复
      try {
        detailEl.html(renderMarkdown(d.detail));
      } catch (e) {
        detailEl.text(d.detail);
      }
    }
  }

  grp.select('.lod0-detail-fo').style('display', 'none');

  // ── 按钮区定位 ──
  const btnDividerY = cardY + currentH - L_OD.BUTTON_AREA_H;
  grp.select('.lod0-btn-divider')
    .attr('x1', cardX + 24).attr('y1', btnDividerY)
    .attr('x2', cardX + currentW - 24).attr('y2', btnDividerY);

  grp.select('.lod0-btn-area')
    .attr('x', cardX).attr('y', btnDividerY)
    .attr('width', currentW).attr('height', L_OD.BUTTON_AREA_H);

  const btnW = 110; const btnH = 34; const btnGap = 10;
  const totalBtnW = btnW * 2 + btnGap;
  const btnStartX = cardX + (currentW - totalBtnW) / 2;
  const btnY = btnDividerY + (L_OD.BUTTON_AREA_H - btnH) / 2;
  grp.select('.lod0-btn-edit')
    .attr('x', btnStartX).attr('y', btnY)
    .attr('width', btnW).attr('height', btnH);
  grp.select('.lod0-btn-edit-text')
    .attr('x', btnStartX + btnW / 2).attr('y', btnY + btnH / 2 + 4)
    .attr('text-anchor', 'middle');
  // Delete Node 按钮
  grp.select('.lod0-btn-delete')
    .style('display', null)
    .attr('x', btnStartX + btnW + btnGap).attr('y', btnY)
    .attr('width', btnW).attr('height', btnH);
  grp.select('.lod0-btn-delete-text')
    .style('display', null)
    .attr('x', btnStartX + btnW + btnGap + btnW / 2).attr('y', btnY + btnH / 2 + 4)
    .attr('text-anchor', 'middle');
}

// ── 共享环渲染：每个LOD的apply函数调此函数，传入位置参数 ──
// 环的样式（粗细、opacity曲线、hover高光）集中管理。
// 位置参数 {cx, cy, r} 由各LOD函数根据自身布局计算。
// 碰撞箱（drag-ring-hitarea）比视觉环大一圈，易选中。
// alwaysShow=true 时环不依赖 hover 状态，始终渲染（LOD1 用）。
// fill 用于视觉环填充色（LOD1 用卡片背景色 #07070f 遮挡穿过环的边线）。
// noiseOffset 用于碰撞箱反飘动（LOD2/3 碰撞箱不跟随节点噪声，防止误触）。
// hitOuterExtra 用于 LOD2/3 单独控制碰撞箱往外扩的像素，不影响内侧。
function renderRing(grp, d, anim, stroke, {cx, cy, r}, alwaysShow = false, fill = 'none', noiseOffset = {nx: 0, ny: 0}, hitOuterExtra = 0) {
  const dragRing = grp.select('.drag-ring');
  const hoverPulse = grp.select('.drag-ring-hover-pulse');
  const hitArea = grp.select('.drag-ring-hitarea');

  // reparent 拖动中，卫星节点不是合法放置目标：完全隐藏其拖拽环（不给出"可放置"的视觉提示）
  if (d._schematicInvalidDropTarget) {
    dragRing.style('display', 'none');
    hoverPulse.style('display', 'none');
    hitArea.style('display', 'none');
    return;
  }

  const isHovered = anim.hoverT > 0.01;
  const isRingHovered = (anim.ringHoverT ?? 0) > 0.01;

  if (!alwaysShow && !isHovered && !isRingHovered) {
    dragRing.style('display', 'none');
    hoverPulse.style('display', 'none');
    hitArea.style('display', 'none');
    return;
  }

  // 碰撞箱：LOD1 环在卡片下方，中间是空白，用实心圆覆盖；
  // LOD2/3 环在节点中心，用 stroke 镂空环带，中间不遮挡节点点击
  // 反飘动：碰撞箱位置减去噪声偏移，使其不跟随节点浮动
  const isOffCenterRing = fill !== 'none'; // LOD1 环有填充色，在卡片外
  if (isOffCenterRing) {
    // LOD1：实心圆
    hitArea
      .style('display', null)
      .style('pointer-events', null)
      .attr('cx', cx - noiseOffset.nx)
      .attr('cy', cy - noiseOffset.ny)
      .attr('r', r + RING.HIT_WIDTH / 2)
      .attr('stroke', null)
      .attr('stroke-width', null);
  } else {
    // LOD2/3：镂空环带，只响应 stroke 轨迹
    // 用 hitOuterExtra 偏移 stroke 中心，达到只扩外侧不扩内侧的效果
    // 内径 = r - HIT_WIDTH/2 不变，外径 = r + HIT_WIDTH/2 + hitOuterExtra
    const hitR = r + hitOuterExtra / 2;
    const hitW = RING.HIT_WIDTH + hitOuterExtra;
    hitArea
      .style('display', null)
      .style('pointer-events', 'stroke')
      .attr('cx', cx - noiseOffset.nx)
      .attr('cy', cy - noiseOffset.ny)
      .attr('r', hitR)
      .attr('stroke', 'transparent')
      .attr('stroke-width', hitW);
  }

  // 视觉环：细白线，不拦截事件
  // alwaysShow 时有基础可见度，hover 时再增强
  const baseOpacity = alwaysShow ? 0.35 : Math.min(0.55, anim.hoverT * 0.6);
  const ringOpacity = isRingHovered
    ? Math.min(0.68, baseOpacity + 0.22)
    : isHovered
      ? Math.min(0.55, baseOpacity + 0.2)
      : baseOpacity;
  const strokeW = isRingHovered ? 1.85 : 1.5;
  const pulseT = anim.ringHoverPulse ?? 0;

  dragRing
    .style('display', null)
    .attr('cx', cx)
    .attr('cy', cy)
    .attr('r', r)
    .attr('fill', fill)
    .attr('fill-opacity', 1.0)        // 填充始终不透明，遮挡穿过环的边线
    .attr('stroke', stroke)
    .attr('stroke-width', strokeW)
    .attr('stroke-opacity', ringOpacity)  // 仅边框透明度随 hover 变化
    .style('filter', isRingHovered ? 'drop-shadow(0 0 4px #48dfff)' : null);

  if (pulseT > 0.01) {
    const pulseProgress = 1 - pulseT;
    hoverPulse
      .style('display', null)
      .attr('cx', cx)
      .attr('cy', cy)
      .attr('r', r + 2 + pulseProgress * 7)
      .attr('stroke', '#d8faff')
      .attr('stroke-width', 0.9 - pulseProgress * 0.35)
      .attr('stroke-opacity', pulseT * 0.26)
      .style('filter', 'drop-shadow(0 0 3px #54e9ff)');
  } else {
    hoverPulse.style('display', 'none');
  }
}

export function buildRenderList(nodes, edges, zoomRef, focusState, settings) {
  const { k, x: tx, y: ty } = zoomRef.current ?? { k: 1, x: 0, y: 0 };
  const inFocus = focusState.mode === 'focus';
  const detailNodeId = focusState.detailNodeId;
  const focusVisibleIds = focusState.focusVisibleIds;
  const focusHopMap = focusState.focusHopMap ?? {};
  const focusTreeEdgeIds = focusState.focusTreeEdgeIds;

  const VIEWPORT_PADDING = 600;

  const visibleNodeIds = new Set();
  const nodeLodMap = new Map();

  // LOD -1模式：只渲染detailNodeId对应的节点，边全部隐藏
  if (detailNodeId) {
    visibleNodeIds.add(detailNodeId);
    nodeLodMap.set(detailNodeId, 'lod0');
    return { visibleNodeIds, visibleEdgeIds: new Set(), nodeLodMap, edgeLodMap: new Map(), currentZoom: k };
  }

  // 投影设置只读一次，clip 和 LOD 共用同一组参数
  const ls = useStore.getState().resolvedProjectionSettings ?? {};
  const bias = ls.bias ?? 0.3;
  const multiplier = ls.multiplier ?? 0.7;
  const gamma = ls.densityGamma ?? 1;
  const nodeLodZoom = ls.nodeLodZoom ?? 1;

  nodes.forEach(d => {
    if (inFocus) {
      // focus模式：可见性完全由focusVisibleIds决定，跳过viewport culling
      if (!focusVisibleIds || !focusVisibleIds.has(d.id)) return;
    } else {
      // normal模式：weight clip（与 LOD 共用 adjustedZoom + nodeLodZoom）
      const currentWeight = d.weight ?? 1.0;
      const weightFactor = gamma === 1
        ? bias + currentWeight * multiplier
        : bias + Math.pow(currentWeight, gamma) * multiplier;
      const adjustedZoom = k * weightFactor;
      if (adjustedZoom < LOD_THRESHOLDS.CLIP_MAX * nodeLodZoom) return;

      // viewport AABB culling（用d.x/d.y世界坐标，忽略噪声偏移——噪声幅度远小于padding）
      const sx = d.x * k + tx;
      const sy = d.y * k + ty;
      if (sx < -VIEWPORT_PADDING * k || sx > FULL_WIDTH + VIEWPORT_PADDING * k ||
        sy < -VIEWPORT_PADDING * k || sy > HEIGHT + VIEWPORT_PADDING * k) return;
    }

    visibleNodeIds.add(d.id);

    // 计算LOD（与 clip 共用同一组 bias/multiplier/gamma/nodeLodZoom）
    const nodeWeight = d.weight ?? 1.0;
    const weightFactor = gamma === 1
      ? bias + nodeWeight * multiplier
      : bias + Math.pow(nodeWeight, gamma) * multiplier;
    const adjustedZoom = k * weightFactor;
    let lod = computeNodeLOD(adjustedZoom);

    if (inFocus && d.id in focusHopMap) {
      const hop = focusHopMap[d.id];
      if (hop === 0) lod = 'lod0';
      else if (hop === 1) lod = 'lod2';
      else if (hop === 2) lod = 'lod3';
      else lod = 'lod3'; // hop≥3：至少显示名字，不降级到LOD4纯点
    }

    nodeLodMap.set(d.id, lod);
  });

  // @probe-keep: focus模式下0个可见节点 → 记录原因
  if (inFocus && visibleNodeIds.size === 0) {
    console.warn('[FOCUS-PROBE] buildRenderList: 0 visible nodes in focus mode!',
      '| focusVisibleIds:', focusVisibleIds === null ? 'NULL' : (focusVisibleIds === undefined ? 'UNDEFINED' : `Set(${focusVisibleIds.size})`),
      '| focusNodeId:', focusState.focusNodeId,
      '| totalNodes:', nodes.length,
      '| detailNodeId:', detailNodeId);
  }

  // 边过滤：任一端可见，focus模式额外要求是treeEdge
  // schematic projection 的 relTypeMapping：'ignore'（含未映射）的边不参与渲染
  const _projSettings = useStore.getState().resolvedProjectionSettings ?? {};
  const _isSchematic = useStore.getState().projectionSettings.layout_type === 'schematic';
  const _relTypeMapping = _isSchematic ? (_projSettings.relTypeMapping ?? {}) : null;
  const visibleEdgeIds = new Set();
  const edgeLodMap = new Map();
  const externalEdgeRendering = settings.externalEdgeRendering ?? 'rough';
  edges.forEach(e => {
    if (_relTypeMapping && (_relTypeMapping[e.type] ?? 'ignore') === 'ignore') return;
    const sid = e.source?.id ?? e.sourceId;
    const tid = e.target?.id ?? e.targetId;
    const sourceVisible = visibleNodeIds.has(sid);
    const targetVisible = visibleNodeIds.has(tid);
    if (!sourceVisible && !targetVisible) return;
    if (inFocus && focusTreeEdgeIds && !focusTreeEdgeIds.has(e.id)) return;
    const isExternalEdge = sourceVisible !== targetVisible;
    if (isExternalEdge && externalEdgeRendering === 'prune') return;
    visibleEdgeIds.add(e.id);
    edgeLodMap.set(e.id, !isExternalEdge || externalEdgeRendering === 'render' ? 'detail' : 'low');
  });

  return { visibleNodeIds, visibleEdgeIds, nodeLodMap, edgeLodMap, currentZoom: k };
}

export function tickGraph(g, nodes, zoomRef, nodeAnimsRef, hoversRef, selectedNodeIds, ts, frameScale, focusState, renderList) {
  // hoversRef: { current: nodeHoversRef<id→bool>, ring: ringHoversRef<id→bool> }
  const nodeHoversRef = hoversRef.current;
  const ringHoversRef = hoversRef.ring;
  // 状态转换检测：detailNodeId 变化时自动清空所有渲染缓存
  if (_prevDetailNodeId !== focusState.detailNodeId) {
    _renderedNodeLods.clear();
    detailRenderState.clear();
    // Detail mode 会将所有edge标记为hidden；退出时必须失效该缓存，强制既有edge路径重算可见性和端点。
    g.selectAll('.edge').each(function (d) {
      delete d._renderedHidden;
      delete d._renderedEdgeVisible;
      delete d._renderedEdgeLowLod;
      delete d._renderedEdgeStyle;
    });
    _prevDetailNodeId = focusState.detailNodeId;
  }
  const settings = useStore.getState().settings;
  const fontBias = settings.fontBias ?? 1;
  const animBias = settings.animBias ?? 1;
  const hlStroke = '#00ff88';
  // 常态化 LOD2 摘要舱：开启时 LOD2 节点的摘要舱 hover DOM 需在进入 LOD2 时即构建（而非等 hover）
  const constantLod2Summary = (useStore.getState().resolvedProjectionSettings ?? {}).constantLod2Summary ?? false;
  const { visibleNodeIds, visibleEdgeIds, nodeLodMap, edgeLodMap, currentZoom } = renderList;
  const edgeGeometryRevision = useStore.getState().edgeGeometryRevision;
  const edgeGeometryInvalidated = _lastEdgeGeometryRevision !== edgeGeometryRevision;
  _lastEdgeGeometryRevision = edgeGeometryRevision;
  const nodeLodsChanged = _prevNodeLodsForEdgeGeometry.size !== nodeLodMap.size ||
    [...nodeLodMap].some(([nodeId, lod]) => _prevNodeLodsForEdgeGeometry.get(nodeId) !== lod);
  _prevNodeLodsForEdgeGeometry = new Map(nodeLodMap);
  const counterScale = Math.pow(currentZoom, -0.75);
  const inFocus = focusState.mode === 'focus';
  const modeChanged = _prevRenderMode !== null && _prevRenderMode !== focusState.mode;
  _prevRenderMode = focusState.mode;
  const focusNodeCoords = focusState.focusNodeCoords;
  const focusNodeId = focusState.focusNodeId;

  const nodePassToken = performanceProfiler.start('renderer.nodePass');
  g.selectAll('.node').each(function (d) {
    const nodeStartedAt = performanceProfiler.isEnabled() ? performance.now() : null;
    const recordNodePass = (kind) => {
      performanceProfiler.count(`nodePass.${kind}`);
      if (nodeStartedAt != null) performanceProfiler.record(`renderer.nodePass.${kind}`, performance.now() - nodeStartedAt);
    };
    const grp = d3.select(this);
    // 编辑保存后标记的待重建卡片：销毁旧DOM后立即重建，不依赖后续LOD判断
    if (_pendingCardRebuildIds.has(d.id) && _cardBuiltIds.has(d.id)) {
      destroyCardDOM(grp);
      _cardBuiltIds.delete(d.id);
      detailRenderState.delete(d.id); // 清除LOD-1渲染缓存，确保下次进入时重新renderMarkdown
      buildCardDOM(grp);
      _cardBuiltIds.add(d.id);
      _pendingCardRebuildIds.delete(d.id);
    }
    // 编辑保存后标记的待重建LOD2标题/hover：销毁旧DOM后立即重建
    if (_pendingLod2RebuildIds.has(d.id)) {
      // 销毁旧的LOD2标题FO和下划线
      grp.selectAll('.lod2-title-fo').remove();
      grp.selectAll('.lod2-title-underline').remove();
      // 销毁旧的hover DOM并从_hoverBuiltIds中清除，下次hover时buildHoverDOM会重新创建
      grp.selectAll('.lod2-hover-bg').remove();
      grp.selectAll('.lod2-hover-stripes').remove();
      grp.selectAll('.lod2-hover-border').remove();
      grp.selectAll('.lod2-hover-fo').remove();
      _hoverBuiltIds.delete(d.id);
      // 重新创建LOD2标题FO（复制data join enter中的创建逻辑）
      const lod2TitleFo = grp.append('foreignObject')
        .attr('class', 'lod2-title-fo')
        .style('overflow', 'hidden')
        .style('display', 'none')
        .on('mouseenter', function (event, d) { nodeHoversRef.current[d.id] = true; })
        .on('mouseleave', function (event, d) { nodeHoversRef.current[d.id] = false; });
      const lod2TitleInner = lod2TitleFo.append('xhtml:div')
        .style('position', 'relative')
        .style('width', '100%')
        .style('height', '100%')
        .style('overflow', 'hidden')
        .style('display', 'flex')
        .style('align-items', 'center')
        .style('justify-content', 'flex-end');
      lod2TitleInner.append('xhtml:span')
        .attr('class', 'lod2-title-span')
        .style('color', '#ffffff')
        .style('font-size', `${FONT.LOD2_TITLE * fontBias}px`)
        .style('font-weight', 'bold')
        .style('white-space', 'nowrap')
        .style('padding-right', '8px');
      // 初始化时也应用搜索高亮
      const initQuery = useStore.getState().searchQuery;
      const initHit = useStore.getState().searchResultIds.has(d.id);
      const titleSpan = lod2TitleInner.select('.lod2-title-span').node();
      if (titleSpan) {
        titleSpan.innerHTML = initHit && initQuery
          ? getHighlightedHtml(d.name ?? '', initQuery, '#ffffff', '#00ff88')
          : (d.name ?? '');
      }
      // 重新创建LOD2标题下划线
      grp.append('line')
        .attr('class', 'lod2-title-underline')
        .style('display', 'none');
      // 清除缓存的name，让applyLOD2中重算measuredNameW
      d._lod2CachedName = undefined;
      // 清除摘要舱内容缓存键，让applyLOD2重新renderMarkdown（编辑后summary可能已变）
      d._lod2SummaryCacheKey = undefined;
      _pendingLod2RebuildIds.delete(d.id);
    }
    const isSelected = selectedNodeIds.has(d.id);
    if (!nodeAnimsRef.current[d.id]) {
      nodeAnimsRef.current[d.id] = { lod0: 0, lod1: 0, lod2: 0, hoverT: 0, ringHoverT: 0, ringHoverPulse: 0, lodMinusOne: 0 };
    }
    const anim = nodeAnimsRef.current[d.id];

    // LOD -1 详情卡片模式：只渲染detailNodeId对应的节点，复用LOD0卡片+Phase 3扩展
    const detailNodeId = focusState.detailNodeId;
    if (detailNodeId) {
      if (d.id !== detailNodeId) {
        grp.style('display', 'none');
        // 隐藏时清空 hover 状态，避免退出 focus 后环/高亮残留
// 教训：display:none 不触发 mouseleave，只有物理移出才触发。
//       任何依赖 mouseenter/mouseleave 来维护的状态，都不能靠事件自己清理，
//       必须在隐藏元素时同步清掉。
    ringHoversRef.current[d.id] = false;
        nodeHoversRef.current[d.id] = false;
        anim.ringHoverT = 0;
        anim.hoverT = 0;
        recordNodePass('hidden');
        return;
      }
      grp.style('display', null);
      // 进入 detail mode 时清空 hover 状态，避免退出后环/高亮残留
      ringHoversRef.current[d.id] = false;
      nodeHoversRef.current[d.id] = false;
      anim.ringHoverT = 0;
      anim.hoverT = 0;
      hideAll(grp);
      // detail mode 需要 card DOM 存在才能渲染。如果之前节点在 LOD2/3/4
      // （未构建过 card），此处补建，否则 applyLOD0/applyDetailOverlay 操作
      // 空 selection 无效果，导致用户看到空白。
      if (!_cardBuiltIds.has(d.id)) {
        buildCardDOM(grp);
        _cardBuiltIds.add(d.id);
      }
      const color = getTypeColor(d.type);
      // 搜索高亮：匹配的节点使用高亮颜色
      const isSearchHighlighted = useStore.getState().searchResultIds.has(d.id);
      const stroke = isSelected ? '#ffcfb0' : (isSearchHighlighted ? hlStroke : color);
      // 添加/移除搜索高亮类名
      if (isSearchHighlighted) {
        grp.classed('search-highlight', true);
      } else {
        grp.classed('search-highlight', false);
      }
      const lodLayout = applyLOD0(grp, d, anim, stroke, color, currentZoom, frameScale, true);
      if (lodLayout) applyDetailOverlay(grp, d, anim, lodLayout);



      // 轮询 scrollable-area 的 scrollTop 控制顶部渐变遮罩
      // 用原生 DOM API 而非 D3 select——渐变遮罩在 foreignObject 内部 HTML，D3 选择器不可达
      const scrollableEl = document.querySelector('.lod0-scrollable-area');
      const fadeTopEl = document.querySelector('.lod0-scroll-fade-top');
      const fadeBottomEl = document.querySelector('.lod0-scroll-fade-bottom');
      if (scrollableEl && fadeTopEl && fadeBottomEl) {
        fadeTopEl.style.opacity = scrollableEl.scrollTop > 0 ? '1' : '0';
        // 底部遮罩：未滚到底时显示（留 2px 容差避免浮点精度导致闪烁）
        const atBottom = scrollableEl.scrollTop + scrollableEl.clientHeight >= scrollableEl.scrollHeight - 2;
        fadeBottomEl.style.opacity = atBottom ? '0' : '1';
        // 动画完成后强制 focus scrollable 区域（仅一次），确保滚轮可用
        // 用 anim.lodMinusOne >= 1 判断动画完成，而非首次进入，因为焦点可能在动画期间被移走
        if (anim.lodMinusOne >= 1 && !(detailRenderState.get(d.id)?.focusDone)) {
          // 不抢占输入焦点：用户正在打字时（EditModal 等），跳过 focus，下一帧再试
          const active = document.activeElement;
          const isTyping = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
          if (!isTyping) {
            const s = detailRenderState.get(d.id);
            if (s) s.focusDone = true;
            scrollableEl.focus({ preventScroll: true });
          }
        }
      } else {
      }
      recordNodePass('visible');
      return;
    }

    if (!visibleNodeIds.has(d.id)) {
      grp.style('display', 'none');
      // 隐藏时清空 hover 状态，避免退出 focus 后环/高亮残留
      ringHoversRef.current[d.id] = false;
      nodeHoversRef.current[d.id] = false;
      anim.ringHoverT = 0;
      anim.hoverT = 0;
      recordNodePass('hidden');
      return;
    }
    grp.style('display', null);

    // ── hierarchy reparent 拖动：ghost 子树（降低 opacity + 禁用 pointer-events）──
    if (d._schematicDragGhost) {
      grp.style('opacity', 0.35).style('pointer-events', 'none');
    } else if (grp.style('opacity') === '0.35') {
      // 拖动结束后恢复（只在之前是 ghost 值时重置，避免覆盖其他 opacity 逻辑）
      grp.style('opacity', null).style('pointer-events', null);
    }

    if (inFocus && focusNodeCoords[d.id]) {
      const anim = focusState.focusAnimCoords;
      const target = focusNodeCoords[d.id];
      const cur = anim[d.id] ?? { x: d.x, y: d.y, startTime: 0 };
      // stagger：还没到该节点的动画开始时间，保持原地不动
      if (performance.now() < (cur.startTime ?? 0)) {
        recordNodePass('visible');
        return;
      }
      const speed = focusState.lerpSpeed;
      const effectiveSpeed = 1 - Math.pow(1 - speed, frameScale);
      cur.x += (target.x - cur.x) * effectiveSpeed;
      cur.y += (target.y - cur.y) * effectiveSpeed;
      anim[d.id] = cur;
      d.x = cur.x;
      d.y = cur.y;
    }

    const isHovered = nodeHoversRef.current[d.id] ?? false;
    anim.hoverT = isHovered
      ? Math.min(1.0, anim.hoverT + ANIM.HOVER_SPEED * animBias * frameScale)
      : Math.max(0.0, anim.hoverT - ANIM.HOVER_SPEED * animBias * frameScale);

    const isRingHovered = ringHoversRef.current[d.id] ?? false;
    const wasRingHovered = (anim.ringHoverT ?? 0) > 0.01;
    anim.ringHoverT = isRingHovered
      ? Math.min(1.0, (anim.ringHoverT ?? 0) + ANIM.HOVER_SPEED * animBias * frameScale)
      : Math.max(0.0, (anim.ringHoverT ?? 0) - ANIM.HOVER_SPEED * animBias * frameScale);
    anim.ringHoverPulse = isRingHovered && !wasRingHovered
      ? 1.0
      : Math.max(0.0, (anim.ringHoverPulse ?? 0) - 0.055 * animBias * frameScale);

    const color = getTypeColor(d.type);
    // 搜索高亮：匹配的节点使用高亮颜色
    const isSearchHighlighted = useStore.getState().searchResultIds.has(d.id);
    const stroke = isSelected ? '#ffcfb0' : (isSearchHighlighted ? '#00ff88' : color);

    const lod = nodeLodMap.get(d.id) ?? 'lod4';
    const lodChanged = _renderedNodeLods.get(d.id) !== lod;
    if (lodChanged) {
      hideAll(grp);
      _renderedNodeLods.set(d.id, lod);
    }

    // ── 按需构建卡片DOM（节点首次进入lod0或lod1时）──
    // lod0仅在focus模式出现，normal模式直接进入lod1，两者共用同一套卡片DOM
    if ((lod === 'lod0' || lod === 'lod1') && !_cardBuiltIds.has(d.id)) {
      buildCardDOM(grp);
      _cardBuiltIds.add(d.id);
    }
    // ── 按需构建hover DOM（节点首次hover时，即anim.hoverT > 0；
    //    或常态化摘要舱开启且节点处于 LOD2 时——摘要舱需常驻，不依赖 hover）──
    if (!_hoverBuiltIds.has(d.id) && (anim.hoverT > 0 || (constantLod2Summary && lod === 'lod2'))) {
      buildHoverDOM(grp);
      _hoverBuiltIds.add(d.id);
    }

    grp.classed('search-highlight', isSearchHighlighted);

    // applyLOD* currently mixes stable DOM state maintenance with animation and geometry updates.
    // Do not skip it based only on animation state: stale cards and hover rings have resulted.
    // Future performance work should split stable state reconciliation from dynamic animation updates.
    if (lod === 'lod0') applyLOD0(grp, d, anim, stroke, color, currentZoom, frameScale);
    else if (lod === 'lod4') applyLOD4(grp, d, anim, stroke, ts, inFocus);
    else if (lod === 'lod3') {
      applyLOD3(grp, d, anim, stroke, ts, counterScale, inFocus);
    }
    else if (lod === 'lod2') applyLOD2(grp, d, anim, stroke, ts, counterScale, frameScale);
    else applyLOD1(grp, d, anim, stroke, color, currentZoom, frameScale);

    // ── 退出lod0/lod1时销毁卡片DOM ──
    if (lod !== 'lod0' && lod !== 'lod1' && _cardBuiltIds.has(d.id)) {
      destroyCardDOM(grp);
      _cardBuiltIds.delete(d.id);
    }

    recordNodePass('visible');
  });
  performanceProfiler.end(nodePassToken);

  const edgeLp = useStore.getState().resolvedProjectionSettings ?? {};
  const showArrows = edgeLp.showEdgeArrows ?? false;
  const arrowSize = edgeLp.arrowSize ?? 1;
  const edgeWeight = edgeLp.edgeWeight ?? 1.2;
  const edgeOpacity = edgeLp.edgeAlpha ?? EDGE_BASE_ALPHA;
  const EDGE_DASH_MAP = { solid: null, dashed: '6,4', dotted: '2,4', '>>>': null };
  const needsCardEdgeEndpoints = edgeLp.showEdgeArrows || edgeLp.showEdgeLabel;
  // Edge DOM 仅在拓扑变化时绑定；力学 tick 会更新当前 store 节点对象。
  // 每帧按 ID 重新解析端点，避免 datum 保留旧 source/target 对象而使边滞后于节点。
  const currentNodesById = new Map(nodes.map(node => [node.id, node]));

  const getCenterPoints = (edgeDatum) => {
    const srcId = edgeDatum.sourceId ?? edgeDatum.source?.id;
    const tgtId = edgeDatum.targetId ?? edgeDatum.target?.id;
    const src = currentNodesById.get(srcId);
    const tgt = currentNodesById.get(tgtId);
    if (!src || !tgt) {
      performanceProfiler.count('edgeGeometry.missingEndpoint');
      return null;
    }
    return {
      x1: src.computedX ?? src.x,
      y1: src.computedY ?? src.y,
      x2: tgt.computedX ?? tgt.x,
      y2: tgt.computedY ?? tgt.y,
    };
  };

  // ── Helper: 计算边在B-Box边缘的端点 ──
  // 返回 { x1, y1, x2, y2 } 或 null（卡片重叠时跳过）
  const getEdgeBBoxPoints = (edgeDatum) => {
    const geometryToken = performanceProfiler.start('renderer.edgeGeometry.points');
    const srcId = edgeDatum.sourceId ?? edgeDatum.source?.id;
    const tgtId = edgeDatum.targetId ?? edgeDatum.target?.id;
    const src = currentNodesById.get(srcId);
    const tgt = currentNodesById.get(tgtId);
    if (!src || !tgt) {
      performanceProfiler.count('edgeGeometry.missingEndpoint');
      performanceProfiler.end(geometryToken);
      return null;
    }
    const srcLod = nodeLodMap.get(src.id) ?? 'lod4';
    const tgtLod = nodeLodMap.get(tgt.id) ?? 'lod4';
    const cs = Math.pow(currentZoom, -0.75);
    const srcIsCard = srcLod === 'lod0' || srcLod === 'lod1';
    const tgtIsCard = tgtLod === 'lod0' || tgtLod === 'lod1';
    performanceProfiler.count('edgeGeometry.calls');
    if (srcIsCard && tgtIsCard) performanceProfiler.count('edgeGeometry.cardToCard');
    else if (srcIsCard || tgtIsCard) performanceProfiler.count('edgeGeometry.oneCard');
    else performanceProfiler.count('edgeGeometry.simple');

    const srcX = src.computedX ?? src.x;
    const srcY = src.computedY ?? src.y;
    const tgtX = tgt.computedX ?? tgt.x;
    const tgtY = tgt.computedY ?? tgt.y;

    let x1, y1, x2, y2;

    // Source endpoint: B-Box边缘或中心点
    if (srcIsCard) {
      const baseW = srcLod === 'lod0' ? LAYOUT.LOD0_CARD_W : LAYOUT.CARD_W;
      const baseH = srcLod === 'lod0' ? (src.lod0ComputedH ?? LAYOUT.LOD0_CARD_H_MIN) : LAYOUT.CARD_H;
      const boundaryToken = performanceProfiler.start('renderer.edgeGeometry.cardBoundary');
      const p = getRayRectIntersect(tgtX, tgtY, srcX, srcY, (baseW/2)*cs, (baseH/2)*cs);
      performanceProfiler.end(boundaryToken);
      x1 = p.x; y1 = p.y;
    } else {
      x1 = srcX; y1 = srcY;
    }

    // Target endpoint: B-Box边缘或中心点
    if (tgtIsCard) {
      const baseW = tgtLod === 'lod0' ? LAYOUT.LOD0_CARD_W : LAYOUT.CARD_W;
      const baseH = tgtLod === 'lod0' ? (tgt.lod0ComputedH ?? LAYOUT.LOD0_CARD_H_MIN) : LAYOUT.CARD_H;
      const boundaryToken = performanceProfiler.start('renderer.edgeGeometry.cardBoundary');
      const p = getRayRectIntersect(srcX, srcY, tgtX, tgtY, (baseW/2)*cs, (baseH/2)*cs);
      performanceProfiler.end(boundaryToken);
      x2 = p.x; y2 = p.y;
    } else {
      x2 = tgtX; y2 = tgtY;
    }

    // Overlap check: 源端B-Box边缘点是否在目标B-Box内部
    const overlapToken = srcIsCard || tgtIsCard
      ? performanceProfiler.start('renderer.edgeGeometry.cardOverlap')
      : null;
    if (tgtIsCard) {
      const tHW = (tgtLod === 'lod0' ? LAYOUT.LOD0_CARD_W : LAYOUT.CARD_W) / 2 * cs;
      const tHH = (tgtLod === 'lod0' ? (tgt.lod0ComputedH ?? LAYOUT.LOD0_CARD_H_MIN) : LAYOUT.CARD_H) / 2 * cs;
      if (x1 >= tgtX - tHW && x1 <= tgtX + tHW && y1 >= tgtY - tHH && y1 <= tgtY + tHH) {
        performanceProfiler.count('edgeGeometry.overlapRejected');
        performanceProfiler.end(overlapToken);
        performanceProfiler.end(geometryToken);
        return null;
      }
    }
    if (srcIsCard) {
      const sHW = (srcLod === 'lod0' ? LAYOUT.LOD0_CARD_W : LAYOUT.CARD_W) / 2 * cs;
      const sHH = (srcLod === 'lod0' ? (src.lod0ComputedH ?? LAYOUT.LOD0_CARD_H_MIN) : LAYOUT.CARD_H) / 2 * cs;
      if (x2 >= srcX - sHW && x2 <= srcX + sHW && y2 >= srcY - sHH && y2 <= srcY + sHH) {
        performanceProfiler.count('edgeGeometry.overlapRejected');
        performanceProfiler.end(overlapToken);
        performanceProfiler.end(geometryToken);
        return null;
      }
    }

    performanceProfiler.end(overlapToken);
    performanceProfiler.end(geometryToken);
    return { x1, y1, x2, y2 };
  };

  // 同一条 edge 可能被基础线和多个 detail 装饰读取；本帧只解析一次端点。
  const edgePointsById = new Map();
  const getEdgePoints = (edgeDatum, edgeLod) => {
    if (edgePointsById.has(edgeDatum.id)) return edgePointsById.get(edgeDatum.id);
    const srcId = edgeDatum.sourceId ?? edgeDatum.source?.id;
    const tgtId = edgeDatum.targetId ?? edgeDatum.target?.id;
    const srcLod = nodeLodMap.get(srcId);
    const tgtLod = nodeLodMap.get(tgtId);
    const hasCardEndpoint = srcLod === 'lod0' || srcLod === 'lod1' || tgtLod === 'lod0' || tgtLod === 'lod1';
    const needsCardEndpoints = edgeLod !== 'low' && needsCardEdgeEndpoints && hasCardEndpoint;
    const points = needsCardEndpoints ? getEdgeBBoxPoints(edgeDatum) : getCenterPoints(edgeDatum);
    edgePointsById.set(edgeDatum.id, points);
    return points;
  };

  const visibleNodesFloat = [...nodeLodMap.values()].some(lod =>
    (lod === 'lod4' && settings.nodeFloatLod4 !== false) ||
    (lod === 'lod3' && settings.nodeFloatLod3 !== false) ||
    (lod === 'lod2' && settings.nodeFloatLod2 !== false)
  );
  // Focus退出会恢复节点坐标；LOD切换也会改变卡片边界/节点中心端点，即使力学已停也必须重写边坐标。
  const edgeCoordinatesMayMove = edgeGeometryInvalidated || nodeLodsChanged || modeChanged || inFocus || (window.__forceAlpha ?? 0) > 0 || visibleNodesFloat;

  // 边线：B-Box边缘到B-Box边缘，不穿入卡片
  const edgeParent = g.select('.edge').node()?.parentNode;
  if (edgeParent) d3.select(edgeParent).attr('opacity', null);
  let renderedEdgeLines = 0;
  const edgeGeometryToken = performanceProfiler.start('renderer.edgeGeometry');
  g.selectAll('.edge')
    .each(function(d) {
      const edgeStartedAt = performanceProfiler.isEnabled() ? performance.now() : null;
      const sel = d3.select(this);
      const edgeLod = edgeLodMap.get(d.id);
      const isLowLod = edgeLod === 'low';
      const isVisibleCandidate = !focusState.detailNodeId && visibleEdgeIds.has(d.id) && (edgeLp.edgeStyle !== '>>>' || isLowLod);
      if (!isVisibleCandidate && d._renderedHidden === true) {
        performanceProfiler.count('edgeGeometry.hiddenSkipped');
        return;
      }

      const wasVisible = d._renderedEdgeVisible === true;
      const srcId = d.sourceId ?? d.source?.id;
      const tgtId = d.targetId ?? d.target?.id;
      const srcLod = nodeLodMap.get(srcId);
      const tgtLod = nodeLodMap.get(tgtId);
      const hasCardEndpoint = srcLod === 'lod0' || srcLod === 'lod1' || tgtLod === 'lod0' || tgtLod === 'lod1';
      const needsCardEndpoints = edgeLod !== 'low' && needsCardEdgeEndpoints && hasCardEndpoint;
      const needsCoordinates = isVisibleCandidate && (!wasVisible || edgeCoordinatesMayMove || needsCardEndpoints);
      const pts = needsCoordinates ? getEdgePoints(d, edgeLod) : null;
      const visible = isVisibleCandidate && (needsCoordinates ? pts !== null : wasVisible);
      const writeStartedAt = performanceProfiler.isEnabled() ? performance.now() : null;
      if (d._renderedEdgeVisible !== visible) {
        sel.style('display', visible ? null : 'none');
        d3.select(this.parentNode).selectAll('.edge-hitarea').filter(hitEdge => hitEdge.id === d.id)
          .style('display', visible ? null : 'none');
        d._renderedEdgeVisible = visible;
      }
      if (d._renderedEdgeLowLod !== isLowLod) {
        sel.classed('edge-low-lod', isLowLod);
        d._renderedEdgeLowLod = isLowLod;
      }
      d._renderedHidden = !visible;
      if (visible && !isLowLod) renderedEdgeLines += 1;
      if (pts) {
        sel.attr('x1', pts.x1).attr('y1', pts.y1).attr('x2', pts.x2).attr('y2', pts.y2);
        d3.select(this.parentNode).selectAll('.edge-hitarea').filter(hitEdge => hitEdge.id === d.id)
          .attr('x1', pts.x1).attr('y1', pts.y1).attr('x2', pts.x2).attr('y2', pts.y2);
      } else if (visible) {
        performanceProfiler.count('edgeGeometry.coordinatesSkipped');
      }
      const strokeDasharray = isLowLod ? null : (EDGE_DASH_MAP[edgeLp.edgeStyle] ?? null);
      const previousStyle = d._renderedEdgeStyle;
      if (!previousStyle ||
        previousStyle.strokeWidth !== edgeWeight ||
        previousStyle.opacity !== edgeOpacity ||
        previousStyle.strokeDasharray !== strokeDasharray) {
        sel.attr('stroke-width', edgeWeight)
          .attr('opacity', edgeOpacity)
          .attr('stroke-dasharray', strokeDasharray);
        d._renderedEdgeStyle = {
          strokeWidth: edgeWeight,
          opacity: edgeOpacity,
          strokeDasharray,
        };
      }
      const edgeKind = visible ? 'visible' : 'hidden';
      performanceProfiler.count(`edgeGeometry.${edgeKind}`);
      if (writeStartedAt != null) performanceProfiler.record(`renderer.edgeGeometry.svgWrite.${edgeKind}`, performance.now() - writeStartedAt);
      if (edgeStartedAt != null) performanceProfiler.record(`renderer.edgeGeometry.${edgeKind}`, performance.now() - edgeStartedAt);
    });
  performanceProfiler.end(edgeGeometryToken);

  // 边线滚动动画（CSS stroke-dashoffset，仅 dashed/dotted）
  const useCssAnim = edgeLp.edgeAnimate && (edgeLp.edgeStyle === 'dashed' || edgeLp.edgeStyle === 'dotted');
  if (edgeParent) {
    d3.select(edgeParent).classed('edge-animated', useCssAnim);
    if (useCssAnim) {
      d3.select(edgeParent).style('--edge-anim-speed', `${edgeLp.edgeAnimSpeed ?? 0.4}s`);
    }
  }

  // 箭头：单独画在卡片边缘（追加到 edge 所在层，确保在 node 下方）
  const ARROW_LEN = 7 * arrowSize;
  const ARROW_HALF_W = 3.5 * arrowSize;
  const arrowContainer = edgeParent ? d3.select(edgeParent) : g;
  if (showArrows && edgeLp.edgeStyle !== '>>>') {
    const arrowToken = performanceProfiler.start('renderer.edgeArrows');
    const edgeSel = g.selectAll('.edge');
    const edgeData = edgeSel.data();
    arrowContainer.selectAll('.edge-arrow')
      .data(edgeData.filter(d => visibleEdgeIds.has(d.id) && edgeLodMap.get(d.id) === 'detail'), d => d.id)
      .join('polygon')
      .attr('class', 'edge-arrow')
      .attr('fill', '#ffffff')
      .attr('opacity', edgeOpacity)
      .attr('points', d => {
        const pts = getEdgePoints(d, edgeLodMap.get(d.id));
        if (!pts) return `${0},${0} ${0},${0} ${0},${0}`;
        const { x1, y1, x2, y2 } = pts;
        const dx = x2 - x1, dy = y2 - y1;
        const len = Math.sqrt(dx * dx + dy * dy);
        if (len < 1) return `${x1},${y1} ${x1},${y1} ${x1},${y1}`;

        const centerArrow = edgeLp.centerArrow ?? false;
        let ix, iy;
        if (centerArrow) {
          ix = (x1 + x2) / 2; iy = (y1 + y2) / 2;
        } else {
          ix = x2; iy = y2;
        }

        const adx = x1 - ix, ady = y1 - iy;
        const alen = Math.sqrt(adx * adx + ady * ady);
        if (alen < 1) return `${ix},${iy} ${ix},${iy} ${ix},${iy}`;
        const anx = adx / alen, any = ady / alen;
        const bx = ix + anx * ARROW_LEN, by = iy + any * ARROW_LEN;
        const px = -any * ARROW_HALF_W, py = anx * ARROW_HALF_W;
        return `${ix},${iy} ${bx + px},${by + py} ${bx - px},${by - py}`;
       });
    performanceProfiler.end(arrowToken);
  } else {
    arrowContainer.selectAll('.edge-arrow').remove();
  }

  // >>> 模式：沿边线画 chevron，不渲染端头箭头
  // 动画相位使 chevron 沿箭头方向滚动
  if (edgeLp.edgeStyle === '>>>') {
    const chevronToken = performanceProfiler.start('renderer.edgeChevrons');
    const edgeSel = g.selectAll('.edge');
    const edgeData = edgeSel.data();
    const chevronData = [];
    const chevronDensity = edgeLp.chevronDensity ?? 1;
    const chSpacing = 14 / chevronDensity;
    const MAX_CHEVRONS_PER_EDGE = 100;
    const chAnimSpeed = edgeLp.edgeAnimSpeed ?? 0.4;
    edgeData.forEach(d => {
      if (!visibleEdgeIds.has(d.id) || edgeLodMap.get(d.id) !== 'detail') return;
      const pts = getEdgePoints(d, edgeLodMap.get(d.id));
      if (!pts) return;
      const { x1, y1, x2, y2 } = pts;
      const sx = x1, sy = y1;
      const tx = x2, ty = y2;
      const dx = tx - sx, dy = ty - sy;
      const len = Math.sqrt(dx * dx + dy * dy);
      if (len < 20) return;
      const effectiveSpacing = Math.max(chSpacing, len / MAX_CHEVRONS_PER_EDGE);
      const chPhase = edgeLp.edgeAnimate
        ? ((Date.now() / 1000) / chAnimSpeed * effectiveSpacing) % effectiveSpacing
        : 0;
      const count = Math.ceil(len / effectiveSpacing) + 1;
      for (let i = -1; i <= count; i++) {
        const pos = i * effectiveSpacing + chPhase;
        if (pos < 0 || pos > len) continue;
        const t = pos / len;
        chevronData.push({
          id: d.id + '-ch' + i,
          cx: sx + dx * t, cy: sy + dy * t,
          ndx: dx / len, ndy: dy / len,
        });
      }
    });
    const CH_LEN = 4.2 * arrowSize, CH_HALF_W = 2.8 * arrowSize;
    arrowContainer.selectAll('.edge-chevron')
      .data(chevronData, d => d.id)
      .join('path')
      .attr('class', 'edge-chevron')
      .attr('stroke', '#ffffff')
      .attr('stroke-width', edgeWeight)
      .attr('opacity', edgeOpacity)
      .attr('fill', 'none')
      .attr('d', d => {
        const bx = d.cx - d.ndx * CH_LEN, by = d.cy - d.ndy * CH_LEN;
        const px = -d.ndy * CH_HALF_W, py = d.ndx * CH_HALF_W;
        return `M ${d.cx},${d.cy} L ${bx + px},${by + py} M ${d.cx},${d.cy} L ${bx - px},${by - py}`;
       });
    performanceProfiler.end(chevronToken);
  } else {
    arrowContainer.selectAll('.edge-chevron').remove();
  }

  // 边标签：在箭头前显示关系类型，形成 "CONTAINS▶" 效果
  if (edgeLp.showEdgeLabel) {
    const labelToken = performanceProfiler.start('renderer.edgeLabels');
    const edgeSel = g.selectAll('.edge');
    const edgeData = edgeSel.data();
    const labelContainer = arrowContainer;
    labelContainer.selectAll('.edge-label-group')
      .data(edgeData.filter(d => visibleEdgeIds.has(d.id) && edgeLodMap.get(d.id) === 'detail' && (d.renderLabel || d.type)), d => d.id)
      .join('g')
      .attr('class', 'edge-label-group')
      .each(function(d) {
        const grp = d3.select(this);
        const pts = getEdgePoints(d, edgeLodMap.get(d.id));
        if (!pts) { grp.style('display', 'none'); return; }
        grp.style('display', null);
        const { x1, y1, x2, y2 } = pts;
        const dx = x2 - x1, dy = y2 - y1;
        const len = Math.sqrt(dx * dx + dy * dy);
        if (len < 1) return;
        const ndx = dx / len, ndy = dy / len;

        // 文字位置：偏前面（给箭头留空间），偏移后与卡片重叠则标红
        const label = d.renderLabel || d.type || '';
        let text = grp.select('text');
        if (text.empty()) {
          text = grp.append('text')
            .attr('text-anchor', 'middle')
            .attr('dominant-baseline', 'central')
            .attr('fill', '#c0c0e0')
            .attr('font-size', 9)
            .attr('font-family', 'monospace')
            .attr('pointer-events', 'none');
        }
        text.text(label).attr('opacity', edgeLp.edgeLabelOpacity ?? 1);
        const textNode = text.node();

        // 测量文本宽度
        let textW = 0;
        if (textNode) {
          try {
            const bbox = textNode.getBBox();
            textW = bbox.width;
          } catch (e) {
            textW = label.length * 5.4;
          }
        }
        if (!textW) textW = label.length * 5.4;

        const cx = (x1 + x2) / 2;
        const cy = (y1 + y2) / 2;
        const BIAS = textW / 2 + ARROW_LEN + 5;
        const lx = cx - ndx * BIAS;
        const ly = cy - ndy * BIAS;

        // 判断偏移后的标签位置是否与源端或目标端卡片重叠
        const src = d.source;
        const tgt = d.target;
        const srcLod = nodeLodMap.get(src.id) ?? 'lod4';
        const tgtLod = nodeLodMap.get(tgt.id) ?? 'lod4';
        const cs = Math.pow(currentZoom, -0.75);
        const srcX = src.computedX ?? src.x;
        const srcY = src.computedY ?? src.y;
        const tgtX = tgt.computedX ?? tgt.x;
        const tgtY = tgt.computedY ?? tgt.y;

        let overlaps = false;
        if (srcLod === 'lod0' || srcLod === 'lod1') {
          const sHW = ((srcLod === 'lod0' ? LAYOUT.LOD0_CARD_W : LAYOUT.CARD_W) / 2) * cs;
          const sHH = ((srcLod === 'lod0' ? (src.lod0ComputedH ?? LAYOUT.LOD0_CARD_H_MIN) : LAYOUT.CARD_H) / 2) * cs;
          // 标签文本的源头端边缘（最靠近源卡片的一端）
          const nearX = lx - ndx * textW / 2;
          const nearY = ly - ndy * textW / 2;
          if (nearX >= srcX - sHW && nearX <= srcX + sHW && nearY >= srcY - sHH && nearY <= srcY + sHH) overlaps = true;
        }
        if (!overlaps && (tgtLod === 'lod0' || tgtLod === 'lod1')) {
          const tHW = ((tgtLod === 'lod0' ? LAYOUT.LOD0_CARD_W : LAYOUT.CARD_W) / 2) * cs;
          const tHH = ((tgtLod === 'lod0' ? (tgt.lod0ComputedH ?? LAYOUT.LOD0_CARD_H_MIN) : LAYOUT.CARD_H) / 2) * cs;
          // 标签文本的目标端边缘（最靠近目标卡片的一端）
          const farX = lx + ndx * textW / 2;
          const farY = ly + ndy * textW / 2;
          if (farX >= tgtX - tHW && farX <= tgtX + tHW && farY >= tgtY - tHH && farY <= tgtY + tHH) overlaps = true;
        }

        if (overlaps) {
          text.attr('fill', '#c0c0e0');
          // 偏移后与卡片重叠：直接渲染到边的中心（忽略偏移），避免被遮住
          var finalX = (x1 + x2) / 2;
          var finalY = (y1 + y2) / 2;
        } else {
          text.attr('fill', '#c0c0e0');
          var finalX = lx;
          var finalY = ly;
        }

        const angle = Math.atan2(dy, dx) * 180 / Math.PI;
        const flip = angle > 90 || angle < -90;

        grp.attr('transform', `translate(${finalX},${finalY}) rotate(${flip ? angle + 180 : angle})`);

        // 背景矩形：自适应
        if (textNode) {
          const bbox = textNode.getBBox();
          let bg = grp.select('.edge-label-bg');
          if (bg.empty()) {
            bg = grp.insert('rect', 'text')
              .attr('class', 'edge-label-bg')
              .attr('fill', '#0a0a1aee')
              .attr('rx', 2).attr('ry', 2)
              .attr('pointer-events', 'none');
          }
          bg.attr('x', bbox.x - 3)
            .attr('y', bbox.y - 1)
            .attr('width', bbox.width + 6)
            .attr('height', bbox.height + 2);
        }
      });
    performanceProfiler.end(labelToken);
  } else {
    arrowContainer.selectAll('.edge-label-group').remove();
  }

  if (!performanceProfiler.isEnabled()) return {};
  const stats = {
    svgNodes: g.selectAll('.node').size(),
    svgEdges: g.selectAll('.edge').size(),
    svgArrows: arrowContainer.selectAll('.edge-arrow').size(),
    svgChevrons: arrowContainer.selectAll('.edge-chevron').size(),
    svgLabels: arrowContainer.selectAll('.edge-label-group').size(),
    foreignObjects: g.selectAll('foreignObject').size(),
    animatedEdgeLines: useCssAnim ? renderedEdgeLines : 0,
    lowLodEdges: [...edgeLodMap.values()].filter(lod => lod === 'low').length,
    edgeGeometryCardToCard: 0,
    edgeGeometryOneCard: 0,
    edgeGeometrySimple: 0,
  };
  const geometryCounters = performanceProfiler.getWindowCounters?.() ?? {};
  stats.edgeGeometryCardToCard = geometryCounters['edgeGeometry.cardToCard'] ?? 0;
  stats.edgeGeometryOneCard = geometryCounters['edgeGeometry.oneCard'] ?? 0;
  stats.edgeGeometrySimple = geometryCounters['edgeGeometry.simple'] ?? 0;
  Object.entries(stats).forEach(([name, value]) => performanceProfiler.gauge(name, value));
  return stats;
}

export function computeNodeLOD(effectiveZoom) {
  const nodeLodZoom = useStore.getState().resolvedProjectionSettings?.nodeLodZoom ?? 1;
  if (effectiveZoom < LOD_THRESHOLDS.LOD4_MAX * nodeLodZoom) return 'lod4';
  if (effectiveZoom < LOD_THRESHOLDS.LOD3_MAX * nodeLodZoom) return 'lod3';
  if (effectiveZoom < LOD_THRESHOLDS.LOD2_MAX * nodeLodZoom) return 'lod2';
  return 'lod1';
}


export function computeFocusVisible(focusNodeId, edges, hops) {
  const adjMap = {};
  edges.forEach(e => {
    if (!adjMap[e.sourceId]) adjMap[e.sourceId] = [];
    if (!adjMap[e.targetId]) adjMap[e.targetId] = [];
    adjMap[e.sourceId].push(e.targetId);
    adjMap[e.targetId].push(e.sourceId);
  });

  const visited = new Set([focusNodeId]);
  let frontier = [focusNodeId];
  for (let i = 0; i < hops; i++) {
    const next = [];
    frontier.forEach(id => {
      (adjMap[id] ?? []).forEach(nbr => {
        if (!visited.has(nbr)) {
          visited.add(nbr);
          next.push(nbr);
        }
      });
    });
    frontier = next;
  }
  return visited;
}
