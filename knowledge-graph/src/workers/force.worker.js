// force.worker.js
import { forceSimulation, forceManyBody, forceX, forceY, forceLink } from 'd3-force';
import { FORCE_SIM } from '../config';

let sim = null;
let nodes = [];
let edges = [];
let params = {};
let draggingIds = new Set();
let lastSnapshotAt = 0;

const DEFAULTS = {
  chargeStrength: -3000,
  linkDistance: 350,
  centerStrength: 0.01,
  alphaDecay: 0.008,
  convergenceAlpha: 0.001,
  forceTheta: 0.9,
  centerX: 0,
  centerY: 0,
};

function createSimulation() {
  if (sim) sim.stop();

  const linkedEdges = edges.filter(e => {
    const s = typeof e.source === 'object' ? e.source.id : e.source;
    const t = typeof e.target === 'object' ? e.target.id : e.target;
    return nodes.some(n => n.id === s) && nodes.some(n => n.id === t);
  });

  sim = forceSimulation(nodes)
    .force('charge', forceManyBody()
      .strength(params.chargeStrength ?? DEFAULTS.chargeStrength)
      .theta(params.forceTheta ?? DEFAULTS.forceTheta))
    .force('x', forceX(params.centerX ?? DEFAULTS.centerX).strength(params.centerStrength ?? DEFAULTS.centerStrength))
    .force('y', forceY(params.centerY ?? DEFAULTS.centerY).strength(params.centerStrength ?? DEFAULTS.centerStrength))
    .force('link', forceLink(linkedEdges)
      .distance(params.linkDistance ?? DEFAULTS.linkDistance)
      .id(d => d.id))
    .alphaDecay(params.alphaDecay ?? DEFAULTS.alphaDecay)
    .on('tick', onTick);

  nodes.forEach(n => {
    n.vx = n.vx ?? 0;
    n.vy = n.vy ?? 0;
    // mobility:'fixed' 表示"力学锁定位置"，其他节点绕它排布。
    // 注意：fixed 不阻止用户手动拖拽。用户在画布上用 Alt+拖拽 仍然可以移动 fixed 节点。
    if (n.mobility === 'fixed') {
      n.fx = n.x;
      n.fy = n.y;
    }
  });
}





let _tickCount = 0;
function createSnapshot() {
  return nodes.map(n => ({
    id: n.id, x: n.x, y: n.y, vx: n.vx, vy: n.vy,
  }));
}

function onTick() {
  _tickCount++;




  const convergenceAlpha = params.convergenceAlpha ?? DEFAULTS.convergenceAlpha;

  // 1. 施加约束：fixed节点锁定位置（其他节点绕它排布），preference节点软引力
  //    fixed ≠ 不可拖拽。用户 Alt+拖拽 仍能移动 fixed 节点，拖拽期间 draggingIds 覆盖 fx/fy。
  nodes.forEach(n => {
    if (n.mobility === 'fixed' || draggingIds.has(n.id)) {
      n.fx = n.x;
      n.fy = n.y;
    } else {
      n.fx = null;
      n.fy = null;
      if (n.mobility === 'preference' && n.refx != null && n.refy != null) {
        const strength = n.refStrength ?? 0.3;
        const alpha = sim.alpha();
        n.vx = (n.vx ?? 0) + (n.refx - n.x) * strength * alpha;
        n.vy = (n.vy ?? 0) + (n.refy - n.y) * strength * alpha;
      }
      // weight驱动的velocity damping：weight 1→10 映射到 damping 0→1
      const w = n.weight ?? 1;
      const damping = Math.sqrt(Math.max(0, (w - 1) / 9));
      if (damping > 0) {
        n.vx = (n.vx ?? 0) * (1 - damping);
        n.vy = (n.vy ?? 0) * (1 - damping);
      }
    }
  });

  const currentAlpha = sim.alpha();

  if (draggingIds.size === 0 && currentAlpha < convergenceAlpha) {
    _tickCount = 0;
    sim.stop();
    const snapshot = createSnapshot();
    postMessage({ type: 'converged', nodes: snapshot, alpha: currentAlpha, _ts: performance.now() });
    return;
  }

  const now = performance.now();
  if (now - lastSnapshotAt >= FORCE_SIM.SNAPSHOT_INTERVAL_MS) {
    lastSnapshotAt = now;

    postMessage({ type: 'tick', nodes: createSnapshot(), alpha: currentAlpha, _ts: performance.now() });
  }


}

self.onmessage = (e) => {
  const { type, payload } = e.data;

  switch (type) {
    case 'init': {
      nodes = payload.nodes.map(n => ({
        ...n, vx: n.vx ?? 0, vy: n.vy ?? 0,
      }));
      edges = payload.edges || [];
      params = { ...DEFAULTS, ...payload.params };
      draggingIds.clear();
      lastSnapshotAt = 0;
      createSimulation();
      sim.stop(); // init不自动启动，等主线程发restart
      break;
    }

    case 'restart': {
      // 更新节点坐标（主线程可能在操作中改变了坐标）
      if (payload.nodes) {
        const incomingMap = Object.fromEntries(payload.nodes.map(n => [n.id, n]));
        nodes.forEach(n => {
          const incoming = incomingMap[n.id];
          if (incoming) {
            n.x = incoming.x;
            n.y = incoming.y;
            // !== undefined：undefined 不覆盖（初始加载时节点无 fx/fy，保留 createSimulation 中 fixed 节点的锁）；
            // null 覆盖（undo 恢复坐标后传入 fx:null，清除旧锁）；
            // 数字覆盖（拖拽时传入 fx:n.x，锁定新位置）。
            if (incoming.fx !== undefined) n.fx = incoming.fx;
            if (incoming.fy !== undefined) n.fy = incoming.fy;
            // 同步可能变更的属性
            if (incoming.mobility !== undefined) n.mobility = incoming.mobility;
            if (incoming.refx !== undefined) n.refx = incoming.refx;
            if (incoming.refy !== undefined) n.refy = incoming.refy;
            if (incoming.refStrength !== undefined) n.refStrength = incoming.refStrength;
          }
        });
      }
      // 链式调用确保alpha不被restart()重置为1
      sim.alpha(payload.alpha ?? 0.3).restart();

      break;
    }

    case 'updateNodes': {
      const incomingMap = Object.fromEntries(payload.nodes.map(n => [n.id, n]));
      nodes.forEach(n => {
        const incoming = incomingMap[n.id];
        if (incoming) {
            n.x = incoming.x;
            n.y = incoming.y;
            // !== undefined：与 restart 对齐。undefined 不覆盖，null 和数字覆盖。
            if (incoming.fx !== undefined) n.fx = incoming.fx;
            if (incoming.fy !== undefined) n.fy = incoming.fy;
        }
      });
      break;
    }

    case 'updateEdges': {
      edges = payload.edges || [];
      const linkedEdges = edges.filter(e => {
        const s = typeof e.source === 'object' ? e.source.id : e.source;
        const t = typeof e.target === 'object' ? e.target.id : e.target;
        return nodes.some(n => n.id === s) && nodes.some(n => n.id === t);
      });
      sim.force('link', forceLink(linkedEdges)
        .distance(params.linkDistance ?? DEFAULTS.linkDistance)
        .id(d => d.id));
      break;
    }

    case 'setDragging': {
      const wasDragging = draggingIds.size > 0;
      draggingIds = new Set(payload.nodeIds || []);
      if (draggingIds.size > 0) {
        // 拖动中保持固定 alpha，让邻居的力学反馈不会随拖动时间变弱。
        sim.alphaDecay(0).alpha(FORCE_SIM.DRAG_ALPHA).restart();
      } else {
        // 松手后恢复用户设置的衰减率；主线程随后发出的 restart 负责正常收敛。
        sim.alphaDecay(params.alphaDecay ?? DEFAULTS.alphaDecay);

      }
      break;
    }

    case 'stop': {
      if (sim) sim.stop();
      break;
    }

    case 'updateParams': {
      params = { ...params, ...payload };
      if (sim) {
        sim.force('charge', forceManyBody()
          .strength(params.chargeStrength ?? DEFAULTS.chargeStrength)
          .theta(params.forceTheta ?? DEFAULTS.forceTheta));
        sim.force('x', forceX(params.centerX ?? DEFAULTS.centerX).strength(params.centerStrength ?? DEFAULTS.centerStrength));
        sim.force('y', forceY(params.centerY ?? DEFAULTS.centerY).strength(params.centerStrength ?? DEFAULTS.centerStrength));
        const curLinks = sim.force('link')?.links?.() ?? [];
        sim.force('link', forceLink(curLinks)
          .distance(params.linkDistance ?? DEFAULTS.linkDistance)
          .id(d => d.id));
        sim.alphaDecay(params.alphaDecay ?? DEFAULTS.alphaDecay);
      }
      break;
    }
  }
};
