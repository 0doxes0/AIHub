import { LAYOUT } from './config';

/**
 * 将服务器返回的原始节点数据转换为前端可渲染的节点对象。
 * 单一 source of truth：App.jsx 初始加载、store.js projection 切换/undo-redo 共用。
 *
 * 计算内容：
 * - measuredNameW：LOD2 标题宽度（canvas measureText）
 * - lod0ComputedH：LOD0 卡片目标高度（基于 concept 文本行数估算）
 * - x/y fallback、phase 随机初始化
 */
export function prepareNodes(nodesData) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  ctx.font = 'bold 17px monospace';

  return nodesData.map(n => {
    const measured = ctx.measureText(n.name ?? '');
    const conceptChars = (n.concept ?? '').length;
    const conceptLines = Math.ceil(conceptChars / LAYOUT.LOD0_CONCEPT_CHARS_PER_LINE);
    const estimatedH = LAYOUT.HEADER_H + LAYOUT.LOD0_SUMMARY_H + LAYOUT.LOD0_DIVIDER_H
      + conceptLines * LAYOUT.LOD0_CONCEPT_LINE_H + 32;
    const lod0ComputedH = Math.min(LAYOUT.LOD0_CARD_H_MAX, Math.max(LAYOUT.LOD0_CARD_H_MIN, estimatedH));
    return {
      ...n,
      x: n.x ?? window.innerWidth / 2,
      y: n.y ?? window.innerHeight / 2,
      phase: Math.random() * Math.PI * 2,
      measuredNameW: measured.width + 16,
      lod0ComputedH,
    };
  });
}

/**
 * 将服务器返回的原始边数据关联到已定位的节点对象上。
 * 过滤掉端点不存在的边。
 */
export function linkEdges(edgesData, positionedNodes) {
  return edgesData.map(e => ({
    ...e,
    source: positionedNodes.find(n => n.id === e.sourceId),
    target: positionedNodes.find(n => n.id === e.targetId),
  })).filter(e => e.source && e.target);
}
