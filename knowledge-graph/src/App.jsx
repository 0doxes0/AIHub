import { useEffect, useRef, useState } from 'react';
import * as d3 from 'd3';
import { useStore } from './store';
import { LOD_THRESHOLDS, ANIM, LAYOUT, FOCUS, FORCE_SIM, FONT, LOD_MINUS_ONE } from './config';
import Sidebar from './Sidebar';
import EditModal from './EditModal';
import ContextMenu from './ContextMenu';
import QuickCreate from './QuickCreate';
import EdgeEditModal from './EdgeEditModal';
import { initRefEditLayer, tickRefEditLayer, wasJustDropped } from './refEditLayer';
import { useForceWorker } from './useForceWorker';
import { renderMarkdown } from './lib/markdownRenderer';
import FloatingToolbar from './FloatingToolbar';
import TrashView from './TrashView';
import { enqueue } from './executor';
import { savePreFocusSnapshot, saveProjectionConverged, saveStacks } from './persistence';
import { createConnectionAction } from './connectionAction';
import { createReparentAction } from './reparentAction';
import { deleteEdgeAction } from './edgeAction';
import { prepareNodes, linkEdges } from './nodePreparation';
import { getSubtreeIds, getParentEdge, getSatelliteParentEdge } from './layout/schematic';
import PerformanceHUD from './PerformanceHUD';
import { performanceProfiler } from './performanceProfiler';
import {
  tickGraph,
  buildRenderList,
  computeNodeLOD,
  computeFocusVisible,
  getTypeColor,
  applyColorScheme,
  invalidateCardCache,
  clearNodeRenderCache,
  clearAllNodeRenderCaches,
  processPendingRebuilds,
} from './renderer/lodRenderer';


const SIDEBAR_W = 280;



// 双击进LOD-1的pending状态：第一次click设250ms窗口，第二次click（无论落在哪）进LOD-1
// 不用浏览器dblclick事件——focus动画后节点移动，第二次click大概率落在空白，dblclick不会触发
let _detailPending = null; // { nodeId, timer }
const DETAIL_DBLCLICK_WINDOW = 250;

let invalidViewportTransformReported = false;

function applyViewportTransform(svgElement, zoom, transform, source) {
  const next = { k: transform.k, x: transform.x, y: transform.y };
  if (!Number.isFinite(next.k) || !Number.isFinite(next.x) || !Number.isFinite(next.y)) {
    if (!invalidViewportTransformReported) {
      invalidViewportTransformReported = true;
      console.error('[viewport] invalid viewport transform producer', {
        source,
        next,
        currentViewport: useStore.getState().viewport,
        stack: new Error().stack,
      });
    }
    return false;
  }
  d3.select(svgElement).call(zoom.transform, transform);
  return true;
}





export default function App() {
  const { nodes, setNodes, edges, setEdges, selectedNodeIds, currentProjectionId, undo, redo } = useStore();
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  // 注意：Sidebar组件内部有自己的open变量（Sidebar.jsx第33行），独立决定显隐。
  // 这里的sidebarOpen仅用于计算svgWidth的transition，必须与Sidebar内部的open逻辑完全一致，
  // 否则画布宽度和Sidebar实际显隐状态会错位。修改任一侧时务必同步另一侧。
  const sidebarOpen = useStore(s => s.selectedNodeIds.size > 0 && s.mode !== 'focus');
  const viewportReady = useStore(s => s.viewportReady);
  const debugProfiling = useStore(s => s.settings.debugProfiling ?? false);
  const colorScheme = useStore(s => s.settings.colorScheme ?? 'dark');
  const [ww, setWw] = useState(window.innerWidth);
  const [wh, setWh] = useState(window.innerHeight);
  const wwRef = useRef(ww);
  const whRef = useRef(wh);
  const svgWidth = sidebarOpen ? ww - SIDEBAR_W : ww;
  const runFocusForceRef = useRef(null);
  const focusAnimCoordsRef = useRef({}); // focus动画插值坐标层，key: nodeId, value: {x, y}
  const originalCoordsRef = useRef({});  // 进入focus前的原始坐标快照，退出时恢复d.x/d.y
  const [contextMenu, setContextMenu] = useState(null); // null | { screenPos, worldPos, target }
  const [edgeEdit, setEdgeEdit] = useState(null); // null | { edgeId, screenPos }
  const [quickCreate, setQuickCreate] = useState(null); // null | { screenPos: {x,y}, worldPos: {x,y} }
  // 关掉所有悬浮卡片。设计原则：关闭是"用户做了别的动作"的副作用，由动作发生处
  // （中央 click、节点 click、undo/redo、拉连接）统一调用，而不是浮层自己挂监听
  // 去偷听全局事件（那会和 d3-zoom 抢事件、且永远补不全触发源）。新增浮层在此加一行。
  function dismissTransientOverlays() {
    setContextMenu(null);
    setQuickCreate(null);
    setEdgeEdit(null);
  }
  const [boxSelRect, setBoxSelRect] = useState(null); // null | { x, y, w, h } 视口坐标
  const focusVisibleIdsRef = useRef(null); // 缓存focus模式下的可见节点ID集合
  const exitFocusTargetRef = useRef(null); // 退出时要居中的节点ID，exitFocus()清掉store前存下来
  const svgRef = useRef(null);
  const gRef = useRef(null);
  const edgeLayerRef = useRef(null);
  const nodeLayerRef = useRef(null);
  const zoomRef = useRef({ k: 1, x: 0, y: 0 });
  const zoomInstanceRef = useRef(null);
  const fpsRef = useRef(null);
  const fpsTimestamps = useRef([]);
  const simRef = useRef(null);
  const dragStateRef = useRef(null); // { nodeId, node, startX, startY, moved, altDrag }
  const boxSelectRef = useRef(null); // { startX, startY } 视口坐标，框选起点
  const boxSelRectRef = useRef(null); // { x, y, w, h } 框选矩形（ref，mouseup时用）
  const svgWidthRef = useRef(svgWidth);
  const domBuiltRef = useRef(false); // DOM只build一次，防止力学Worker每tick setNodes触发重建
  const savedViewportRef = useRef(null); // 从 IndexedDB 加载的 viewport，等 zoom instance 就绪后应用
  useForceWorker(); // 挂载 window.__forceActions，供 Sidebar/refEditLayer 使用

  useEffect(() => {
    applyColorScheme(colorScheme);
  }, [colorScheme]);

  // 内部节点时间轴过渡状态机 (每个节点独立拥有 0.0 到 1.0 的自主时间状态)
  const nodeAnimsRef = useRef({});
  // 内存级节点独立 Hover 状态状态机，驱动四角星芒与右侧扁长舱段的显隐
  const nodeHoversRef = useRef({});
  // 拖拽环独立 hover 状态（环 hover 时高光更强）
  const ringHoversRef = useRef({});
  // LOD1边缘端口只记住鼠标当前所在卡片及唯一的端口来源卡片，避免相邻卡片同时产生端口。
  const cardEdgePortRef = useRef({ insideNodeId: null, activeNodeId: null });

  // 环拖拽连边状态：null | { sourceNodeId, sourceX, sourceY, curX, curY, moved }
  const dragEdgeRef = useRef(null);
  // 拖拽反馈独立拥有自己的 SVG 图层和 rAF；绝不写入 LOD renderer 管理的 .drag-ring。
  const dragFeedbackRef = useRef(null);
  // Pointer capture can disconnect native hover from renderer state. When changing event transport,
  // verify input → interaction state → rendered geometry → consumer before patching downstream geometry.
  // If geometry is missing, restore the renderer's producer state rather than inventing an endpoint here.
  // Pointer capture prevents target nodes from receiving their normal hover events during a connection drag.
  const dragTargetHoverRef = useRef(null);
  // Assigned by the pointer lifecycle effect so connection drag can start its scheduler immediately.
  const startConnectionAutoPanRef = useRef(null);

  useEffect(() => {
    performanceProfiler.setEnabled(debugProfiling);
  }, [debugProfiling]);

  function clearCardEdgePort() {
    performanceProfiler.span('cardPort.clear', () => {
      const nodes = useStore.getState().nodes;
      performanceProfiler.count('cardPort.nodesScanned', nodes.length);
      nodes.forEach(node => { node._edgePortTarget = null; });
      cardEdgePortRef.current.insideNodeId = null;
      cardEdgePortRef.current.activeNodeId = null;
    });
  }

  function clearDragTargetHover() {
    const targetNodeId = dragTargetHoverRef.current;
    if (!targetNodeId) return;
    nodeHoversRef.current[targetNodeId] = false;
    ringHoversRef.current[targetNodeId] = false;
    dragTargetHoverRef.current = null;
  }

  function stopDragFeedback() {
    const feedback = dragFeedbackRef.current;
    if (!feedback) return;
    if (feedback.rafId != null) cancelAnimationFrame(feedback.rafId);
    feedback.sourceLayer.remove();
    feedback.targetLayer?.remove();
    feedback.bridgeLine.remove();
    dragFeedbackRef.current = null;
  }

  function startDragFeedback(nodeGroup) {
    stopDragFeedback();

    const sourceLayer = nodeGroup.append('g')
      .attr('class', 'drag-connect-feedback')
      .style('pointer-events', 'none');
    const sourceConverge = sourceLayer.append('circle').attr('fill', 'none');
    const sourceRing = sourceLayer.append('circle').attr('fill', 'none');
    const sourceCore = sourceLayer.append('circle');
    const sourceBridgeRing = sourceLayer.append('circle').attr('fill', 'none');
    const sourceBridgeCore = sourceLayer.append('circle');
    const bridgeLine = d3.select(gRef.current).append('line')
      .attr('class', 'drag-connect-bridge')
      .style('pointer-events', 'none')
      .style('display', 'none');

    // feedback 必须盖在视觉环之上，但因 pointer-events:none 不会阻断 hitarea 或画布 mouseup。
    sourceLayer.raise();
    const feedback = {
      sourceLayer,
      nodeGroup,
      sourceConverge,
      sourceRing,
      sourceCore,
      sourceBridgeRing,
      sourceBridgeCore,
      bridgeLine,
      targetLayer: null,
      targetGroup: null,
      targetNodeId: null,
      targetRing: null,
      targetCore: null,
      bridgeStartedAt: null,
      bridgeEndpoints: null,
      startedAt: performance.now(),
      rafId: null,
    };
    dragFeedbackRef.current = feedback;

    const render = (now) => {
      if (dragFeedbackRef.current !== feedback || !nodeGroup.node()?.isConnected) return;
      const renderStartedAt = performance.now();
      const ring = nodeGroup.select('.drag-ring');
      const ringNode = ring.node();
      if (!ringNode) {
        feedback.rafId = requestAnimationFrame(render);
        return;
      }

      const elapsed = now - feedback.startedAt;
      // LOD1 卡片 DOM 可能在拖拽开始后追加到 node group；蓝色连接头必须回到所有可见节点元素之上。
      feedback.sourceLayer.raise();
      renderTetherLayer({
        layer: feedback.sourceLayer,
        converge: feedback.sourceConverge,
        ring: feedback.sourceRing,
        core: feedback.sourceCore,
        bridgeRing: feedback.sourceBridgeRing,
        bridgeCore: feedback.sourceBridgeCore,
      }, ring, elapsed, feedback.targetLayer != null, feedback.bridgeEndpoints, now - feedback.bridgeStartedAt);

      if (feedback.targetLayer && feedback.targetGroup) {
        const targetRing = feedback.targetGroup.select('.drag-ring');
        if (!targetRing.empty()) {
          feedback.targetLayer.raise();
          const bridgeElapsed = now - feedback.bridgeStartedAt;
          const bridgeProgress = Math.min(1, bridgeElapsed / 460);
          const bridgePulse = Math.sin(bridgeProgress * Math.PI);
          const cyanGlow = 0.62 - bridgePulse * 0.32;
          const targetCx = Number(targetRing.attr('cx')) || 0;
          const targetCy = Number(targetRing.attr('cy')) || 0;
          const targetRadius = Number(targetRing.attr('r')) || 20;
          const bridgeDx = (feedback.bridgeEndpoints?.x2 ?? 0) - (feedback.bridgeEndpoints?.x1 ?? 0);
          const bridgeDy = (feedback.bridgeEndpoints?.y2 ?? 0) - (feedback.bridgeEndpoints?.y1 ?? 0);
          const bridgeLength = Math.hypot(bridgeDx, bridgeDy) || 1;
          const bridgeShiftX = (bridgeDx / bridgeLength) * bridgePulse * 1.7;
          const bridgeShiftY = (bridgeDy / bridgeLength) * bridgePulse * 1.7;
          feedback.targetLayer.attr('transform', targetRing.attr('transform') || null);
          feedback.targetRing
            .attr('cx', targetCx).attr('cy', targetCy).attr('r', targetRadius)
            .attr('stroke', '#9cefff').attr('stroke-width', 2.25)
            .attr('stroke-opacity', cyanGlow)
            .style('filter', `drop-shadow(0 0 ${7 - bridgePulse * 3}px #38dfff)`);
          feedback.targetCore
            .attr('cx', targetCx).attr('cy', targetCy).attr('r', 4.6)
            .attr('fill', '#bff7ff').attr('fill-opacity', cyanGlow * 0.72)
            .style('filter', `drop-shadow(0 0 ${7 - bridgePulse * 3}px #58e9ff)`);
          if (feedback.bridgeEndpoints && bridgeProgress < 1) {
            feedback.bridgeLine
              .style('display', null)
              .attr('x1', feedback.bridgeEndpoints.x1 + bridgeShiftX)
              .attr('y1', feedback.bridgeEndpoints.y1 + bridgeShiftY)
              .attr('x2', feedback.bridgeEndpoints.x2 - bridgeShiftX)
              .attr('y2', feedback.bridgeEndpoints.y2 - bridgeShiftY)
              .attr('stroke', '#f4feff').attr('stroke-width', 1.25)
              .attr('stroke-opacity', bridgePulse * 0.82)
              .style('filter', 'drop-shadow(0 0 7px #d9f8ff)');
            feedback.targetBridgeRing
              .attr('cx', targetCx - bridgeShiftX).attr('cy', targetCy - bridgeShiftY).attr('r', targetRadius + bridgePulse * 0.8)
              .attr('stroke', '#effdff').attr('stroke-width', 1.2 + bridgePulse * 0.35)
              .attr('stroke-opacity', bridgePulse * 0.4)
              .style('filter', 'drop-shadow(0 0 6px #d9f8ff)');
            feedback.targetBridgeCore
              .attr('cx', targetCx - bridgeShiftX).attr('cy', targetCy - bridgeShiftY).attr('r', 3.5 + bridgePulse * 2.2)
              .attr('fill', '#f4feff').attr('fill-opacity', bridgePulse * 0.42)
              .style('filter', 'drop-shadow(0 0 7px #d9f8ff)');
          } else {
            feedback.bridgeLine.style('display', 'none');
            feedback.targetBridgeRing.attr('stroke-opacity', 0);
            feedback.targetBridgeCore.attr('fill-opacity', 0);
          }
        }
      }

      feedback.rafId = requestAnimationFrame(render);
      performanceProfiler.record('connection.feedback', performance.now() - renderStartedAt);
    };
    feedback.rafId = requestAnimationFrame(render);
  }

  function startConnectionDrag(event, node, nodeGroup) {
    if (event.altKey || useStore.getState().detailNodeId || useStore.getState().mode === 'focus') return;
    dismissTransientOverlays();
    clearCardEdgePort();
    cardEdgePortRef.current.insideNodeId = null;
    event.stopPropagation();
    event.preventDefault();
    const captureEl = svgRef.current;
    try {
      captureEl?.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is unavailable only when the browser has already ended this pointer.
    }
    const { k, x: tx, y: ty } = zoomRef.current;
    const worldX = (event.clientX - tx) / k;
    const worldY = (event.clientY - ty) / k;
    const ringEl = nodeGroup.select('.drag-ring');
    let sourceX = node.x;
    let sourceY = node.y;
    let sourceRingR = 20;
    if (!ringEl.empty()) {
      ringEl.style('display', null);
      const rect = ringEl.node().getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        sourceX = (rect.left + rect.width / 2 - tx) / k;
        sourceY = (rect.top + rect.height / 2 - ty) / k;
        sourceRingR = rect.width / 2 / k;
      }
    }
    node._connectionPortTarget = { x: worldX, y: worldY };
    dragEdgeRef.current = {
      sourceNodeId: node.id,
      sourceX,
      sourceY,
      sourceRingR,
      curX: worldX,
      curY: worldY,
      moved: false,
      targetNode: null,
      pointerId: event.pointerId,
      captureEl,
    };
    startConnectionAutoPanRef.current?.({
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
    });
    startDragFeedback(nodeGroup);
    const initDx = worldX - sourceX;
    const initDy = worldY - sourceY;
    const initDist = Math.sqrt(initDx * initDx + initDy * initDy);
    const vInitX = initDist > 0.01 ? sourceX + (initDx / initDist) * sourceRingR : sourceX;
    const vInitY = initDist > 0.01 ? sourceY + (initDy / initDist) * sourceRingR : sourceY;
    d3.select(svgRef.current).select('.drag-edge-line')
      .style('display', null)
      .style('animation', 'edgeDashScroll 0.48s linear infinite')
      .attr('x1', vInitX).attr('y1', vInitY)
      .attr('x2', worldX).attr('y2', worldY);
  }

  function updateDragBridgeFeedback(targetNode, targetGroup, endpoints) {
    const feedback = dragFeedbackRef.current;
    if (!feedback) return;
    if (!targetNode) {
      feedback.targetLayer?.remove();
      feedback.targetLayer = null;
      feedback.targetGroup = null;
      feedback.targetNodeId = null;
      feedback.bridgeEndpoints = null;
      feedback.bridgeLine.style('display', 'none');
      return;
    }
    if (feedback.targetNodeId !== targetNode.id) {
      feedback.targetLayer?.remove();
      feedback.targetLayer = targetGroup.append('g')
        .attr('class', 'drag-connect-feedback')
        .style('pointer-events', 'none');
      feedback.targetRing = feedback.targetLayer.append('circle').attr('fill', 'none');
      feedback.targetCore = feedback.targetLayer.append('circle');
      feedback.targetBridgeRing = feedback.targetLayer.append('circle').attr('fill', 'none');
      feedback.targetBridgeCore = feedback.targetLayer.append('circle');
      feedback.targetLayer.raise();
      feedback.targetGroup = targetGroup;
      feedback.targetNodeId = targetNode.id;
      feedback.bridgeStartedAt = performance.now();
    }
    feedback.bridgeEndpoints = endpoints;
  }

  function renderTetherLayer(parts, ring, elapsed, bridgeActive, bridgeEndpoints = null, bridgeElapsed = 0) {
    const cx = Number(ring.attr('cx')) || 0;
    const cy = Number(ring.attr('cy')) || 0;
    const radius = Number(ring.attr('r')) || 20;
    parts.layer.attr('transform', ring.attr('transform') || null);
    const t = Math.min(1, elapsed / 400);
    const converge = 1 - Math.pow(1 - Math.min(1, t / 0.72), 3);
    const hold = Math.max(0, 1 - Math.max(0, (t - 0.6) / 0.4));
    // Tether 结束后，同一套 ring/core 接手为 drag-active 状态；命中 target 时再提高一档。
    const activeGlow = bridgeActive ? 0.62 : 0.52;
    const bridgeProgress = bridgeActive ? Math.min(1, bridgeElapsed / 460) : 1;
    const bridgePulse = bridgeActive ? Math.sin(bridgeProgress * Math.PI) : 0;
    const cyanGlow = activeGlow - bridgePulse * 0.32;
    const bridgeDx = (bridgeEndpoints?.x2 ?? 0) - (bridgeEndpoints?.x1 ?? 0);
    const bridgeDy = (bridgeEndpoints?.y2 ?? 0) - (bridgeEndpoints?.y1 ?? 0);
    const bridgeLength = Math.hypot(bridgeDx, bridgeDy) || 1;
    const bridgeShiftX = (bridgeDx / bridgeLength) * bridgePulse * 1.7;
    const bridgeShiftY = (bridgeDy / bridgeLength) * bridgePulse * 1.7;
    parts.converge
      .attr('cx', cx).attr('cy', cy).attr('r', radius + 20 - converge * 18.5)
      .attr('stroke', '#b4f4ff').attr('stroke-width', 1.2)
      .attr('stroke-opacity', (1 - converge) * 0.52)
      .style('filter', 'drop-shadow(0 0 6px #6defff)');
    parts.ring
      .attr('cx', cx).attr('cy', cy).attr('r', radius)
      .attr('stroke', '#9cefff').attr('stroke-width', bridgeActive ? 2.25 : 2.05)
      .attr('stroke-opacity', Math.max(hold * 0.54, cyanGlow))
      .style('filter', `drop-shadow(0 0 ${7 - bridgePulse * 3}px #38dfff)`);
    parts.core
      .attr('cx', cx).attr('cy', cy).attr('r', 4.6)
      .attr('fill', '#bff7ff').attr('fill-opacity', Math.max(hold * 0.5, cyanGlow * 0.72))
      .style('filter', `drop-shadow(0 0 ${7 - bridgePulse * 3}px #58e9ff)`);
    parts.bridgeRing
      .attr('cx', cx + bridgeShiftX).attr('cy', cy + bridgeShiftY).attr('r', radius + bridgePulse * 0.8)
      .attr('stroke', '#effdff').attr('stroke-width', 1.2 + bridgePulse * 0.35)
      .attr('stroke-opacity', bridgePulse * 0.4)
      .style('filter', 'drop-shadow(0 0 6px #d9f8ff)');
    parts.bridgeCore
      .attr('cx', cx + bridgeShiftX).attr('cy', cy + bridgeShiftY).attr('r', 3.5 + bridgePulse * 2.2)
      .attr('fill', '#f4feff').attr('fill-opacity', bridgePulse * 0.42)
      .style('filter', 'drop-shadow(0 0 7px #d9f8ff)');
  }

  // 同步 svgWidthRef（派生值变化时）
  useEffect(() => { svgWidthRef.current = svgWidth; }, [svgWidth]);

  // 窗口缩放自适应
  useEffect(() => {
    const onResize = () => {
      const nw = window.innerWidth;
      const nh = window.innerHeight;
      setWw(nw);
      setWh(nh);
      wwRef.current = nw;
      whRef.current = nh;
      // 同步更新网格层 rects 尺寸
      if (svgRef.current) {
        for (let i = 0; i < 4; i++) {
          d3.select(svgRef.current).select(`.grid-${i}-rect`)
            .attr('width', nw).attr('height', nh);
        }
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 应用从 IndexedDB 恢复的 viewport 到 d3 zoom
  function applySavedViewport() {
    const saved = savedViewportRef.current;
    if (!svgRef.current || !zoomInstanceRef.current) return;
    if (saved) {
      const svg = d3.select(svgRef.current);
      if (!Number.isFinite(saved.x) || !Number.isFinite(saved.y) || !Number.isFinite(saved.zoom)) {
        console.error('[viewport] invalid saved viewport from IndexedDB', saved);
      } else {
        const t = d3.zoomIdentity.translate(saved.x, saved.y).scale(saved.zoom);
        applyViewportTransform(svgRef.current, zoomInstanceRef.current, t, 'saved-viewport-restore');
      }
      savedViewportRef.current = null; // 应用后清空，避免重复应用
    }
    // viewport 已就绪，允许渲染
    useStore.getState().setViewportReady(true);
  }

  // 1. 数据装载与硬核拓扑底壳解算
  useEffect(() => {
    // 初始配色方案
    applyColorScheme(useStore.getState().settings.colorScheme ?? 'dark');
    // beforeunload：退出时立即保存 viewport
    const handleBeforeUnload = () => {
      useStore.getState().saveViewportNow();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    // 先加载保存的projection，再加载数据
    useStore.getState().loadProjectionFromDB().then(savedProjectionId => {
      const projectionId = savedProjectionId || useStore.getState().currentProjectionId;
      // 先获取projection列表（填充缓存，同时获取layout_type信息）
      return fetch('/api/projections').then(r => r.json()).then(projections => {
        useStore.setState({ _projectionsCache: projections });
        const proj = projections.find(p => p.id === projectionId);
        return { projectionId, layoutType: proj?.layout_type ?? 'manual' };
      });
    }).then(({ projectionId, layoutType }) => {
      return Promise.all([
        fetch(`/api/nodes?projectionId=${encodeURIComponent(projectionId)}`).then(r => r.json()),
        fetch(`/api/edges?projectionId=${encodeURIComponent(projectionId)}`).then(r => r.json()),
      ]).then(([nodesData, edgesData]) => ({ projectionId, layoutType, nodesData, edgesData }));
    }).then(async ({ projectionId, layoutType, nodesData, edgesData }) => {

      const positioned = prepareNodes(nodesData);
      positioned.forEach(n => {
        nodeAnimsRef.current[n.id] = { lod0: 0, lod1: 0, lod2: 0, hoverT: 0, ringHoverT: 0, ringHoverPulse: 0, lodMinusOne: 0 };
        nodeHoversRef.current[n.id] = false;
      });

      const linkedEdges = linkEdges(edgesData, positioned);

      // 力学启动条件：仅 manual projection（usesForceSimulation === layoutType === 'manual'）
      // schematic layout 由 loadProjectionSettings → recomputeSchematicLayout 处理
      // fail-safe：layoutType 检测失败（undefined）时不启动力学
      if (layoutType === 'manual') {
        window.__forceActions?.init(positioned, linkedEdges, window.innerWidth / 2, window.innerHeight / 2);
      }

      setNodes(positioned);
      setEdges(edgesData);

      // 从 IndexedDB 恢复 undo/redo 栈
      useStore.getState().loadFromIndexedDB(positioned).then(result => {
        if (result.valid) {
          useStore.getState().restoreStacks(result.undoStack, result.redoStack);
          // 启动时栈健康检查：如果栈顶有未关闭的edit action（意外退出残留），标记closed
          const st = useStore.getState();
          const topAction = st.undoStack.length > 0 ? st.undoStack[st.undoStack.length - 1] : null;
          if (topAction && topAction.type === 'edit' && !topAction._closed) {
            const newUndo = [...st.undoStack];
            newUndo[newUndo.length - 1] = { ...topAction, _closed: true };
            useStore.setState({ undoStack: newUndo });
            saveStacks(newUndo, st.redoStack);
          }
        } else {
          const confirmed = window.confirm(
            `检测到节点数据已变更（${result.missing.length} 个节点在快照中存在但当前数据中不存在），撤销/重做历史可能失效。是否仍要加载？\n\n（加载后可能导致意外行为，建议丢弃历史栈）`
          );
          if (confirmed) {
            useStore.getState().restoreStacks(result.undoStack, result.redoStack);
          }
          // 用户取消则丢弃栈，保持空栈
        }
      });

      // 从 IndexedDB 恢复 preFocusSnapshot（刷新后如果之前有未消费的快照，加载到store）
      // 初始化时mode已是normal，不会触发setMode，因此加载后直接设_pendingRestore
      useStore.getState().loadPreFocusSnapshotFromDB().then(snapshot => {
        const st = useStore.getState();
        // 检查栈顶是否有未收敛的力学操作（刷新前拖拽后未等力学收敛就关闭了页面）
        const topAction = st.undoStack.length > 0 ? st.undoStack[st.undoStack.length - 1] : null;
        // 使用 store 的 _FORCE_ACTION_TYPES 作为单一数据源，避免多处维护力学操作类型列表
        const forceActionTypes = useStore.getState()._FORCE_ACTION_TYPES;
        const hasUnsettledForce = topAction && topAction.forceSimUnsettled && forceActionTypes.includes(topAction.type);
        // 交叉校验：即使 forceSimUnsettled=true（IndexedDB 中 stale 数据），
        // 如果当前 projection 已标记为 converged，则不触发恢复——数据是稳定的。
        const isProjectionConverged = st.projectionConverged[st.currentProjectionId];
        const needsPendingRestore = snapshot || (hasUnsettledForce && !isProjectionConverged);
        if (st.mode === 'normal' && needsPendingRestore) {
          useStore.setState({ _pendingRestore: true });
        }
      });

      // 从 IndexedDB 恢复 viewport（暂存，等 zoom instance 就绪后应用）
      useStore.getState().loadViewportFromDB().then(viewport => {
        if (viewport) {
          savedViewportRef.current = viewport;
          // 如果 zoom instance 已就绪，立即应用
          if (zoomInstanceRef.current && svgRef.current) {
            applySavedViewport();
          }
        } else {
          // 没有保存的 viewport（首次使用），zoom instance 就绪后直接标记 ready
          if (zoomInstanceRef.current && svgRef.current) {
            useStore.getState().setViewportReady(true);
          }
          // 否则等 useEffect 2 中 zoom 就绪后标记
        }
      });

      // 从 IndexedDB 恢复 per-projection viewport map
      useStore.getState().loadViewportMapFromDB();

      // 从 IndexedDB 恢复 projection MRU（最近使用）顺序
      useStore.getState().loadProjectionMRUFromDB();

      // 从 IndexedDB 恢复 showTrash 状态
      useStore.getState().loadShowTrashFromDB();

      // 从 IndexedDB 恢复 UI settings（animBias, fontBias, colorScheme 等）
      useStore.getState().loadSettingsFromDB().then(savedSettings => {
        if (savedSettings?.colorScheme) {
          applyColorScheme(savedSettings.colorScheme);
        }
      });

      // 加载当前 projection 的 settings
      useStore.getState().loadProjectionSettings();

      // 加载 NodeType 颜色映射（来源 Neo4j :NodeType，供 lodRenderer 和 UI 组件统一使用）
      useStore.getState().loadTypeColors();
    });

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, []);

  // 2. 视口动态矩阵控制
  useEffect(() => {
    if (!svgRef.current || !gRef.current) return;

    let wheelVelocity = 0;
    let inertiaFrame = null;
    let lastInertiaTime = null;
    let lastMousePos = [wwRef.current / 2, whRef.current / 2];

    const zoom = d3.zoom()
      .scaleExtent([0.05, 12])
      .filter(event => event.type !== 'dblclick' && event.type !== 'wheel' && !event.ctrlKey)
      .on('zoom', (event) => {
        performanceProfiler.span('viewport.zoom', () => {
          zoomRef.current = { k: event.transform.k, x: event.transform.x, y: event.transform.y };
          d3.select(gRef.current).attr('transform', event.transform);
          performanceProfiler.span('viewport.grid', () => updateGrid(event.transform));
          // 同步到 store viewport（debounce 保存）
          useStore.getState().setViewport({
            x: event.transform.x,
            y: event.transform.y,
            zoom: event.transform.k,
          });
        });
      });

    zoomInstanceRef.current = zoom;
    const svg = d3.select(svgRef.current);
    svg.call(zoom);

    // 设置全局viewport应用函数，供switchProjection和undo/redo调用
    window.__applySwitchedViewport = (targetViewport) => {
      if (!svgRef.current || !zoomInstanceRef.current || !targetViewport) return;
      const { x, y, zoom: z } = targetViewport;
      applyViewportTransform(
        svgRef.current,
        zoomInstanceRef.current,
        d3.zoomIdentity.translate(x, y).scale(z),
        'projection-switch',
      );
    };

    // 如果有从 IndexedDB 恢复的 viewport，此时应用；否则直接标记 ready
    if (savedViewportRef.current) {
      applySavedViewport();
    } else if (useStore.getState().viewportReady === false) {
      // 没有保存的 viewport（首次使用），直接标记 ready
      useStore.getState().setViewportReady(true);
    }

    function applyInertia(t) {
      if (Math.abs(wheelVelocity) < 0.0008) {
        wheelVelocity = 0;
        lastInertiaTime = null;
        return;
      }
      // 滚轮惯性原本按rAF帧数推进；按60 FPS基准换算后，低帧率下的缩放速度与衰减保持一致。
      const frameScale = lastInertiaTime == null
        ? 1
        : Math.min(8, Math.max(0, (t - lastInertiaTime) / (1000 / 144)));
      lastInertiaTime = t;
      svg.call(zoom.scaleBy, Math.exp(wheelVelocity * frameScale), lastMousePos);
      wheelVelocity *= Math.pow(0.950, frameScale);
      inertiaFrame = requestAnimationFrame(applyInertia);
    }

    svg.on('wheel.custom', (event) => {
      // LOD-1 详情卡片模式下不拦截滚轮，让 scrollable 区域原生滚动
      if (useStore.getState().detailNodeId) return;
      event.preventDefault();
      if (inertiaFrame) cancelAnimationFrame(inertiaFrame);
      lastInertiaTime = null;
      lastMousePos = d3.pointer(event);
      const zoomSpeed = useStore.getState().settings.zoomSpeed ?? 1;
      const delta = -event.deltaY * 0.0002 * zoomSpeed;
      wheelVelocity = wheelVelocity * 0.5 + delta;
      wheelVelocity = Math.max(-0.25, Math.min(0.25, wheelVelocity));
      inertiaFrame = requestAnimationFrame(applyInertia);
    }, { passive: false });

    return () => {
      if (inertiaFrame) cancelAnimationFrame(inertiaFrame);
    };
  }, []);

  // 底层同步多级网格
  function updateGrid(t) {
    if (!svgRef.current) return;
    const svg = d3.select(svgRef.current);
    const { k, x: tx, y: ty } = t;
    const LEVELS = [
      { id: 'grid-0', size: 1920, r: 1.8 },
      { id: 'grid-1', size: 480, r: 1.8 },
      { id: 'grid-2', size: 120, r: 1.8 },
      { id: 'grid-3', size: 30, r: 1.8 },
    ];
    LEVELS.forEach(({ id, size }) => {
      const screenSize = size * k;
      let opacity = 0;
      const TARGET = 120;
      const BAND = 6;
      const MAX_OP = 0.24;
      const ratio = screenSize / TARGET;
      if (ratio > 1 / BAND && ratio < BAND) {
        const fade = 1 - Math.abs(Math.log(ratio) / Math.log(BAND));
        opacity = Math.max(0, fade) * MAX_OP;
      }
      svg.select(`#${id}`)
        .attr('x', ((tx % screenSize) + screenSize) % screenSize)
        .attr('y', ((ty % screenSize) + screenSize) % screenSize)
        .attr('width', screenSize)
        .attr('height', screenSize);
      svg.select(`.${id}-rect`).attr('opacity', opacity);
    });
  }

  // 2.5. Focus 进入：居中 viewport（在状态更新后执行，svgWidthRef 已考虑侧边栏）
  const focusNodeIdForCenter = useStore(s => s.focusNodeId);
  useEffect(() => {
    if (!focusNodeIdForCenter || !svgRef.current || !zoomInstanceRef.current) return;
    const orig = originalCoordsRef.current[focusNodeIdForCenter];
    if (!orig) return;
    const k = 1.2;
    const svgWidth = svgWidthRef.current;
    const cx = svgWidth / 2;
    const tx = cx - k * orig.x;
    const ty = whRef.current / 2 - k * orig.y;
    applyViewportTransform(
      svgRef.current,
      zoomInstanceRef.current,
      d3.zoomIdentity.translate(tx, ty).scale(k),
      'focus-center',
    );
  }, [focusNodeIdForCenter]);

  // 2.5b. 搜索跳转: 点击搜索结果后居中 viewport（与 2.5 相同的 zoom 逻辑）
  const jumpToNodeTs = useStore(s => s._jumpToNodeTs);
  useEffect(() => {
    const nodeId = useStore.getState().jumpToNodeId;
    if (!nodeId || !svgRef.current || !zoomInstanceRef.current) return;
    const node = useStore.getState().nodes.find(n => n.id === nodeId);
    if (!node) return;
    // 如果当前在 focus 模式，先退出 focus 再跳转
    const mode = useStore.getState().mode;
    if (mode === 'focus') {
      useStore.getState().exitFocus();
    }
    const k = 1.2;
    const svgWidth = svgWidthRef.current;
    const cx = svgWidth / 2;
    const tx = cx - k * node.x;
    const ty = whRef.current / 2 - k * node.y;
    applyViewportTransform(
      svgRef.current,
      zoomInstanceRef.current,
      d3.zoomIdentity.translate(tx, ty).scale(k),
      'search-jump',
    );
  }, [jumpToNodeTs]);

  // 2.6. LOD-1 进入/退出：居中卡片 + 禁用/恢复 viewport 拖动
  const detailNodeId = useStore(s => s.detailNodeId);
  useEffect(() => {
    if (!svgRef.current || !zoomInstanceRef.current) return;
    const svg = d3.select(svgRef.current);
    if (detailNodeId) {
      clearCardEdgePort();
      // 进入 LOD-1：保存原始坐标快照，用快照坐标居中（和 focus 模式一致）
      const node = nodes.find(n => n.id === detailNodeId);
      if (node) {
        if (!originalCoordsRef.current[detailNodeId]) {
          originalCoordsRef.current[detailNodeId] = { x: node.x, y: node.y };
        }
        const orig = originalCoordsRef.current[detailNodeId];
        const k = 1.2;
        // 使用当前实际 svg 宽度（考虑侧边栏），而非 ref（可能滞后）
        const svgWidth = svgWidthRef.current;
        const cx = svgWidth / 2;
        const tx = cx - k * orig.x;
const ty = whRef.current / 2 - k * orig.y;
        // 直接设置 transform，不用 transition，避免和侧边栏动画叠加产生漂移
        applyViewportTransform(
          svgRef.current,
          zoomInstanceRef.current,
          d3.zoomIdentity.translate(tx, ty).scale(k),
          'detail-center',
        );
      }
      // 禁用 viewport 拖动（移除 d3 zoom 的 mousedown 绑定）
      svg.on('mousedown.zoom', null);
    } else {
      // 退出 LOD-1：坐标和alpha恢复由tick循环的统一入口处理（_pendingRestore）。
      // 此处只清理动画层引用和重置滚动渐变遮罩。
      // 注意：仅在非 focus 模式下清空 ref。focus 模式下 detailNodeId 也是 null，
      // 但 nodes 变化会重新触发此 effect，不能误清 focusVisibleIdsRef。
      const currentMode = useStore.getState().mode;
      if (currentMode !== 'focus') {
        originalCoordsRef.current = {};
        focusAnimCoordsRef.current = {};
        focusVisibleIdsRef.current = null;
      }
      svg.call(zoomInstanceRef.current);
      // 重置滚动渐变遮罩的 opacity（LOD-1 滚轮轮询可能已将其设为 1，退出后残留）
      const fadeTop = document.querySelector('.lod0-scroll-fade-top');
      const fadeBottom = document.querySelector('.lod0-scroll-fade-bottom');
      if (fadeTop) fadeTop.style.opacity = '0';
      if (fadeBottom) fadeBottom.style.opacity = '0';
    }
  }, [detailNodeId, nodes]);

  // 2.6. LOD-1 detail延迟fetch：进入detailMode时触发fetch，拿到后写入节点对象
  const detailNodeIdForFetch = useStore(s => s.detailNodeId);
  useEffect(() => {
    if (!detailNodeIdForFetch) return;
    const node = nodes.find(n => n.id === detailNodeIdForFetch);
    if (!node || node._detailLoaded) return;
    const { fetchDetail } = useStore.getState();
    fetchDetail(detailNodeIdForFetch).then(detailText => {
      if (detailText !== null) {
        node.detail = detailText;
        node._detailLoaded = true;
        useStore.getState().setNodes([...nodes]);
      }
    });
  }, [detailNodeIdForFetch, nodes]);

  // 2.7. LOD-1 预测量：进入 detailMode 时创建离屏元素测量内容高度
  // 离屏元素 visibility:hidden（有布局，scrollHeight 可用），测量完即销毁。
  // 避开了卡片内 display:none 导致 scrollHeight=0 的问题。
  // 现在使用Markdown渲染器来正确测量渲染后的HTML高度
  const detailNodeIdForMeasure = useStore(s => s.detailNodeId);
  useEffect(() => {
    if (!detailNodeIdForMeasure) return;
    const detailNode = nodes.find(n => n.id === detailNodeIdForMeasure);
    if (!detailNode) return;
    // 等待fetch完成后再测量完整高度，避免首次测量时detail为空导致卡片高度不足
    if (!detailNode._detailLoaded) return;
    if (detailNode._lodMinusOneRawCardH) return;

    // 创建离屏测量容器，复制 .lod0-scrollable-area 的内部结构
    // 使用Markdown渲染器渲染concept和detail内容
    const fontBias = useStore.getState().settings.fontBias ?? 1;
    const L = LOD_MINUS_ONE;
    const px = L.CONTENT_PADDING_X;
    const contentW = L.CARD_W - px * 2;
    const offscreen = document.createElement('div');
    offscreen.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;';

    // 渲染concept和detail的Markdown内容（带fallback）
    let conceptHtml, detailHtml;
    try { conceptHtml = detailNode.concept ? renderMarkdown(detailNode.concept) : ''; } catch { conceptHtml = detailNode.concept ?? ''; }
    try { detailHtml = detailNode.detail ? renderMarkdown(detailNode.detail) : ''; } catch { detailHtml = detailNode.detail ?? ''; }

    offscreen.innerHTML = `
      <div style="display:flex;flex-direction:column;width:${contentW}px;font-family:monospace;">
        <div style="color:#a0a0d0;font-size:${L.FONT_SIZE_SECTION_LABEL * fontBias}px;font-weight:700;letter-spacing:1.5px;padding:0 ${px}px;margin:16px 0 0 0;">◆ CONCEPT</div>
        <div style="height:1px;background:#ffffff1e;margin:4px ${px}px 0 ${px}px;"></div>
        <div style="color:#8a90b0;font-size:${L.FONT_SIZE_CONCEPT * fontBias}px;line-height:1.6;padding:12px ${px}px 16px ${px}px;">${conceptHtml}</div>
        <div style="color:#a0a0d0;font-size:${L.FONT_SIZE_SECTION_LABEL * fontBias}px;font-weight:700;letter-spacing:1.5px;padding:0 ${px}px;margin:16px 0 0 0;">◆ DETAIL</div>
        <div style="height:1px;background:#ffffff1e;margin:4px ${px}px 0 ${px}px;"></div>
        <div style="color:#8a90b8;font-size:${L.FONT_SIZE_DETAIL * fontBias}px;line-height:1.7;padding:0 ${px}px 16px ${px}px;">${detailHtml}</div>
      </div>
    `;
    document.body.appendChild(offscreen);

    // 等一帧让浏览器完成布局后读 scrollHeight
    requestAnimationFrame(() => {
      const scrollH = offscreen.scrollHeight || 0;
      const effectiveHeaderH = 55;
      const summaryH = LAYOUT.LOD0_SUMMARY_H + 28;
      const rawCardH = effectiveHeaderH + summaryH + scrollH + LOD_MINUS_ONE.BUTTON_AREA_H + LOD_MINUS_ONE.SECTION_GAP + 16;
      detailNode._lodMinusOneRawCardH = rawCardH;
      document.body.removeChild(offscreen);
    });
  }, [detailNodeIdForMeasure, nodes]);

  // 3. 数据驱动：DOM 树的装配与防 Clip 优化 (原汁原味还原)
  // Track Projection identity and graph topology so shared nodes across
  // Projections cannot retain stale edge DOM and its attached render elements.
  // 仅坐标变化时（力学Worker每tick setNodes）跳过，避免昂贵的data join重建
  const _prevNodeIdsRef = useRef(null);
  const _prevEdgesRef = useRef(edges);
  useEffect(() => {
    if (!gRef.current) return;
    const edgeLayer = d3.select(edgeLayerRef.current);
    const nodeLayer = d3.select(nodeLayerRef.current);
    const fontBias = useStore.getState().settings.fontBias ?? 1;

    if (nodes.length === 0) {
      // 空projection：清除所有残留的SVG元素
      edgeLayer.selectAll('.edge').remove();
      d3.select(gRef.current).selectAll('.edge-arrow, .edge-chevron, .edge-label-group').remove();
      nodeLayer.selectAll('.node').remove();
      _prevNodeIdsRef.current = null;
      _prevEdgesRef.current = edges;
      return;
    }

    const currentGraphSignature = [
      currentProjectionId,
      nodes.map(n => n.id).sort().join(','),
      edges.map(e => `${e.id}:${e.sourceId}:${e.targetId}`).sort().join(','),
    ].join('|');
    if (_prevNodeIdsRef.current === currentGraphSignature) {
      // 拓扑未变，但边属性可能被编辑（type/renderLabel/weight/tags/comment）。
      // setEdges 创建新数组引用；力学 tick 只改 nodes 不改 edges，不会每帧触发。
      if (_prevEdgesRef.current !== edges) {
        _prevEdgesRef.current = edges;
        const edgeData = edges.map(e => ({
          ...e,
          source: nodes.find(n => n.id === e.sourceId),
          target: nodes.find(n => n.id === e.targetId),
        })).filter(e => e.source && e.target);
        edgeLayer.selectAll('.edge').data(edgeData, d => d.id);
        edgeLayer.selectAll('.edge-hitarea').data(edgeData, d => d.id);
      }
      return;
    }
    _prevNodeIdsRef.current = currentGraphSignature;
    _prevEdgesRef.current = edges;

    // 图拓扑变化（如切换 projection）：清理模块级渲染缓存，
    // 防止新的 <g> 元素复用旧 projection 的 _cardBuiltIds 导致卡片 DOM 不构建。
    clearAllNodeRenderCaches();

    // 建立线网络
    const edgeData = edges.map(e => ({
      ...e,
      source: nodes.find(n => n.id === e.sourceId),
      target: nodes.find(n => n.id === e.targetId),
    })).filter(e => e.source && e.target);

    const edgeLp = useStore.getState().resolvedProjectionSettings ?? {};
    const edgeWeight = edgeLp.edgeWeight ?? 1.2;
    const EDGE_BASE_ALPHA = 0.055;
    const EDGE_DASH_MAP = { solid: null, dashed: '6,4', dotted: '2,4' };
    edgeLayer.selectAll('.edge')
      .data(edgeData, d => d.id)
      .join('line')
      .attr('class', 'edge')
      .attr('stroke', '#ffffff')
      .attr('stroke-width', edgeWeight)
      .attr('stroke-dasharray', EDGE_DASH_MAP[edgeLp.edgeStyle] ?? null);

    // 视觉线保持纤细；透明热区只用于稳定命中右键编辑操作。
    edgeLayer.selectAll('.edge-hitarea')
      .data(edgeData, d => d.id)
      .join('line')
      .attr('class', 'edge-hitarea')
      .attr('stroke', 'transparent')
      .attr('stroke-width', Math.max(12, edgeWeight * 6))
      .style('pointer-events', 'stroke');

    // 建立卡片核心实体
    nodeLayer.selectAll('.node')
      .data(nodes, d => d.id)
      .join(enter => {
        const grp = enter.append('g')
          .attr('class', 'node')
          // 编辑保存后标记的待重建卡片/LOD2：由 processPendingRebuilds 统一处理
          .each(function (d) { processPendingRebuilds(d3.select(this), d, nodeHoversRef); })
          .style('cursor', 'pointer')
          .on('pointerdown', function (event, d) {
            // Premise: Shift+拖动节点/卡片任意位置直接进入连接创建模式。
            // 仅限 LOD1/2/3：LOD4 点太小易误触；LOD0/-1 为 focus/detail 模式不建连接
            //   （startConnectionDrag 内另有 focus/detail 守卫作双重保险）。
            // 直接抓环走 drag-ring-hitarea 的 pointerdown（其先触发并 stopPropagation，不重复）。
            if (event.shiftKey && !event.altKey) {
              const lod = computeNodeLOD(zoomRef.current.k * (0.4 + (d.weight ?? 1.0) * 0.8));
              if (lod === 'lod1' || lod === 'lod2' || lod === 'lod3') {
                startConnectionDrag(event, d, d3.select(this));
              }
            }
          })
          .on('mousedown', function (event, d) {
             // Shift+拖（无Alt）在 LOD1/2/3 已由 pointerdown 接管为连接模式，这里阻止普通拖动
             if (event.shiftKey && !event.altKey) {
               const lod = computeNodeLOD(zoomRef.current.k * (0.4 + (d.weight ?? 1.0) * 0.8));
               if (lod === 'lod1' || lod === 'lod2' || lod === 'lod3') return;
             }
              // LOD-1 详情卡片模式下禁止拖动节点
              if (useStore.getState().detailNodeId) return;
              if (!event.altKey) return;
              const interaction = useStore.getState().resolvedProjectionInteraction;
              if (!interaction.canDragNodes && !interaction.canDragToReparent) return;
              event.stopPropagation();
             event.preventDefault();
             const { mode, selectedNodeIds, nodes, edges, resolvedProjectionSettings } = useStore.getState();
            if (mode === 'focus') return;

            // ── hierarchy reparent 拖动（schematic + hierarchy 专属）──
            if (interaction.canDragToReparent) {
              const relTypeMapping = resolvedProjectionSettings?.relTypeMapping ?? {};
              // 卫星节点：检测是否为卫星，若是则用卫星边作为 parentEdge（reparent = 重新挂载卫星）
              const satelliteEdge = getSatelliteParentEdge(d.id, edges, relTypeMapping);
              const isSatelliteNode = !!satelliteEdge;
              const subtreeIds = isSatelliteNode
                ? new Set([d.id])  // 卫星没有子树
                : getSubtreeIds(d.id, edges, relTypeMapping);
              const subtreeNodes = nodes.filter(n => subtreeIds.has(n.id));
              const parentEdge = isSatelliteNode
                ? satelliteEdge
                : getParentEdge(d.id, edges, relTypeMapping);
              // 标记子树为 ghost 状态（renderer 读取此标记降低 opacity + 禁用 pointer-events）
              subtreeNodes.forEach(n => { n._schematicDragGhost = true; });
              // 标记所有卫星节点为非法放置目标（renderer 读取此标记，拖动期间隐藏其拖拽环）
              nodes.forEach(n => {
                n._schematicInvalidDropTarget = !!getSatelliteParentEdge(n.id, edges, relTypeMapping);
              });
              dragStateRef.current = {
                mode: 'hierarchy-reparent',
                nodeId: d.id,
                subtreeIds: [...subtreeIds],
                subtreeNodes,
                parentEdge,
                startX: event.clientX,
                startY: event.clientY,
                startPositions: subtreeNodes.map(n => ({ id: n.id, x: n.x, y: n.y })),
                moved: false,
                dropTargetId: null,
              };
              d3.select(svgRef.current).style('cursor', 'grabbing');
              return;
            }

            // ── manual 位置拖动（原有逻辑）──
            const inSelection = selectedNodeIds.has(d.id) && selectedNodeIds.size > 1;
            // 捕获拖拽前全量状态到 _pendingDragSnapshot，不入栈。
            // PATCH成功后才用此快照调用 pushSnapshot。
            const dragNodeIds = (inSelection
              ? nodes.filter(n => selectedNodeIds.has(n.id))
              : [d]).map(n => n.id);
            const snapshot = {
              nodeCoords: nodes.map(n => ({
                id: n.id, x: n.x, y: n.y,
                weight: n.weight, mobility: n.mobility,
                refx: n.refx, refy: n.refy, refStrength: n.refStrength,
              })),
              alpha: window.__forceAlpha ?? 0,
              draggedNodeIds: dragNodeIds,
            };
            useStore.setState({ _pendingDragSnapshot: snapshot, _dragInProgress: true });
            const dragNodes = inSelection
              ? nodes.filter(n => selectedNodeIds.has(n.id))
              : (d.mobility === 'fixed' ? [d] : [d]);
            dragStateRef.current = {
              nodeId: d.id,
              nodes: dragNodes,
              startX: event.clientX,
              startY: event.clientY,
              // 记录拖拽起始时的视口平移，供 onMouseMove 补偿自动滚动造成的视口位移
              startTx: zoomRef.current.x,
              startTy: zoomRef.current.y,
              startPositions: dragNodes.map(n => ({ id: n.id, x: n.x, y: n.y })),
              moved: false,
              altDrag: true,
              isFixed: !inSelection && d.mobility === 'fixed',
            };
            d3.select(svgRef.current).style('cursor', 'grabbing');
          })
          .on('click', (event, d) => {
            event.stopPropagation();
            if (event.altKey) return;
            if (dragStateRef.current?.moved) return;
            if (svgRef.current?._dragJustEnded) return;
            dismissTransientOverlays();
            const { refEditNodeId, setRefEditNode } = useStore.getState();
            if (refEditNodeId) { setRefEditNode(null); return; }

            const { mode, focusNodeId, settings, nodes, edges, enterFocus, exitFocus, toggleSelectNode, clearSelection } = useStore.getState();

            if (event.ctrlKey || event.metaKey) {
              toggleSelectNode(d.id);
              return;
            }

            if (mode === 'focus' && focusNodeId === d.id) {
              // 单击已focus节点 → 进入LOD -1详情卡片
              const { enterDetail } = useStore.getState();
              enterDetail(d.id);
              return;
            }
            // 双击进LOD-1：设pending，250ms内第二次click（无论落在哪）触发enterDetail
            // 不用浏览器dblclick——focus动画后节点移动，第二次click大概率落在空白
            if (_detailPending) {
              clearTimeout(_detailPending.timer);
              if (_detailPending.nodeId === d.id) {
                _detailPending = null;
                const { enterDetail } = useStore.getState();
                enterDetail(d.id);
                return;
              }
              _detailPending = null;
            }
            _detailPending = {
              nodeId: d.id,
              timer: setTimeout(() => {
                _detailPending = null;
              }, DETAIL_DBLCLICK_WINDOW),
            };
            if (mode !== 'focus' && svgRef.current) {
              // 进入Focus前保存完整快照：alpha + viewport + 全量节点坐标
              // 任何情况下回到Normal模式时统一从此快照恢复
              const alpha = window.__forceAlpha ?? 0;
              const vt = d3.zoomTransform(svgRef.current);
              const viewport = { x: vt.x, y: vt.y, zoom: vt.k };
              const nodeCoords = nodes.map(n => ({ id: n.id, x: n.x, y: n.y }));
              useStore.getState().savePreFocusSnapshot(alpha, viewport, nodeCoords);
              // 保留originalCoordsRef用于Focus动画的坐标插值（lerp）
              originalCoordsRef.current = { __viewport: { k: vt.k, x: vt.x, y: vt.y } };
              nodes.forEach(n => { originalCoordsRef.current[n.id] = { x: n.x, y: n.y }; });
            }
            clearSelection();
            enterFocus(d.id);
            lastEnterFocusTimeRef.current = performance.now();
            const visibleIds = computeFocusVisible(d.id, edges, settings.focusHops);
            console.log('[FOCUS-PROBE] enterFocus:', d.id, '| visibleIds.size:', visibleIds.size, '| edges.length:', edges.length, '| hops:', settings.focusHops, '| runFocusForceRef exists:', !!runFocusForceRef.current, '| prevMode:', mode, '| prevFocusNodeId:', focusNodeId); // @probe-keep
            runFocusForceRef.current?.(d.id, visibleIds, nodes, edges);
          })
          .on('dblclick', (event, d) => {
            event.stopPropagation();
            event.preventDefault();
            if (event.altKey) return;
            // 浏览器原生dblclick作为fallback：两次click都在节点上时触发
            if (_detailPending) {
              clearTimeout(_detailPending.timer);
              _detailPending = null;
            }
            const { enterDetail } = useStore.getState();
            enterDetail(d.id);
          });

        // 中心点
        grp.append('path')
          .attr('class', 'center-dot');

        // LOD3：点正上方文字，跟grp一起动
        grp.append('text')
          .attr('class', 'lod3-label')
          .attr('text-anchor', 'middle')
          .attr('fill', '#c3c3e6')
          .attr('font-size', '13px')
          .style('pointer-events', 'none')
          .style('display', 'none');

        // LOD2：左侧标题容器FO，overflow hidden，从右往左展开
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
          .style('padding-right', '8px')
          .text(d => d.name ?? '');

        // LOD2：标题下划线
        grp.append('line')
          .attr('class', 'lod2-title-underline')
          .style('display', 'none');

        // LOD2 Hover右侧摘要舱已移至buildHoverDOM()按需创建
        // LOD1卡片结构（scroll-*、lod0-*等）已移至buildCardDOM()按需创建

        // hit area，捕获鼠标事件
        grp.append('circle')
          .attr('class', 'hit-area-dot')
          .attr('r', 20)
          .attr('fill', 'transparent')
          .attr('stroke', 'none')
          .on('mouseenter', function (event, d) { nodeHoversRef.current[d.id] = true; })
          .on('mouseleave', function (event, d) { nodeHoversRef.current[d.id] = false; });

        // 拖拽环碰撞箱（实心透明圆，不镂空，覆盖环区域）
        grp.append('circle')
          .attr('class', 'drag-ring-hitarea')
          .attr('fill', 'transparent')
          .attr('stroke', 'none')
          .style('cursor', 'grab')
          .style('display', 'none')
          .on('mouseenter', function (event, d) {
            // reparent 拖动中：drop target 高亮统一由 onMouseMove 管理（其排除卫星等非法目标），
            // 此处不再自行高亮，避免卫星节点出现"可放置"的错误提示
            if (dragStateRef.current?.mode === 'hierarchy-reparent') return;
            ringHoversRef.current[d.id] = true;
            nodeHoversRef.current[d.id] = true;
          })
          .on('mouseleave', function (event, d) {
            if (dragStateRef.current?.mode === 'hierarchy-reparent') return;
            ringHoversRef.current[d.id] = false;
            nodeHoversRef.current[d.id] = false;
          })
            .on('pointerdown', function (event, d) {
              startConnectionDrag(event, d, d3.select(this.parentNode));
            });

        // 拖拽环视觉层（纯显示，不拦截事件）
        grp.append('circle')
          .attr('class', 'drag-ring-hover-pulse')
          .attr('fill', 'none')
          .style('pointer-events', 'none')
          .style('display', 'none');

        grp.append('circle')
          .attr('class', 'drag-ring')
          .attr('fill', 'none')
          .style('pointer-events', 'none')
          .style('display', 'none');

        return grp;
      });
  }, [nodes, edges]);

  useEffect(() => {
    runFocusForceRef.current = (focusNodeId, visibleIds, nodes, edges) => {
      focusVisibleIdsRef.current = visibleIds;
      const focusNode = nodes.find(n => n.id === focusNodeId);
      if (!focusNode) return;

      const { settings } = useStore.getState();
      const hopRadiusX = settings.hopRadiusX ?? FOCUS.HOP_RADIUS_X;
      const hopRadiusY = settings.hopRadiusY ?? FOCUS.HOP_RADIUS_Y;
      const nodeWeightInfluence = settings.nodeWeightInfluence ?? FOCUS.NODE_WEIGHT_INFLUENCE;
      const edgeWeightInfluence = settings.edgeWeightInfluence ?? FOCUS.EDGE_WEIGHT_INFLUENCE;
      const degreeInfluence = settings.degreeInfluence ?? FOCUS.DEGREE_INFLUENCE;

      const nodeMap = Object.fromEntries(nodes.map(n => [n.id, n]));

      // 建立邻接表，保留边的weight
      const adjMap = {};
      edges.forEach(e => {
        if (!adjMap[e.sourceId]) adjMap[e.sourceId] = [];
        if (!adjMap[e.targetId]) adjMap[e.targetId] = [];
        const ew = e.weight ?? 1.0;
        adjMap[e.sourceId].push({ id: e.targetId, edgeWeight: ew });
        adjMap[e.targetId].push({ id: e.sourceId, edgeWeight: ew });
      });

      // 全局出度表（基于完整邻接表，不受当前visible scope影响）
      const degreeMap = {};
      nodes.forEach(n => { degreeMap[n.id] = (adjMap[n.id] ?? []).length; });

      // Dijkstra，cost = degreeFactor/edgeWeight，等cost时选pathWeight最大的
      // degreeFactor = 1 + ln(degree+1) * influence，压低高出度节点的路径优先级
      const dist = { [focusNodeId]: 0 };
      const pathWeight = { [focusNodeId]: nodeMap[focusNodeId]?.weight ?? 1.0 };
      const parent = { [focusNodeId]: null };
      const visited = new Set();
      const queue = [{ id: focusNodeId, cost: 0 }];

      while (queue.length > 0) {
        queue.sort((a, b) => a.cost - b.cost);
        const { id: cur, cost: curCost } = queue.shift();
        if (visited.has(cur)) continue;
        visited.add(cur);

        (adjMap[cur] ?? []).forEach(({ id: nbr, edgeWeight }) => {
          if (!visibleIds.has(nbr)) return;
          const degreeFactor = 1 + Math.log((degreeMap[nbr] ?? 1) + 1) * degreeInfluence;
          const edgeCost = degreeFactor / (edgeWeight * edgeWeightInfluence + 0.001);
          const newCost = curCost + edgeCost;
          const nbrNodeW = nodeMap[nbr]?.weight ?? 1.0;
          const newPathW = pathWeight[cur] + nbrNodeW * nodeWeightInfluence;

          if (!(nbr in dist) || newCost < dist[nbr] || (newCost === dist[nbr] && newPathW > pathWeight[nbr])) {
            dist[nbr] = newCost;
            pathWeight[nbr] = newPathW;
            parent[nbr] = cur;
            queue.push({ id: nbr, cost: newCost });
          }
        });
      }

      // 从parent关系建最短路径树，记录每个节点的深度和子树
      const children = {};
      Object.keys(parent).forEach(id => {
        if (parent[id] === null) return;
        if (!children[parent[id]]) children[parent[id]] = [];
        children[parent[id]].push(id);
      });

      const hopMap = {};
      const computeHop = (id, hop) => {
        hopMap[id] = hop;
        (children[id] ?? []).forEach(c => computeHop(c, hop + 1));
      };
      computeHop(focusNodeId, 0);

      // 计算每个节点的子树权重（用于扇区分配）
      const subtreeWeight = {};
      const A = FOCUS.SUBTREE_SELF_WEIGHT;
      const B = FOCUS.SUBTREE_DECAY;

      const computeSubtreeWeight = (id) => {
        const nw = nodeMap[id]?.weight ?? 1.0;
        const childrenW = (children[id] ?? []).reduce((sum, c) => sum + computeSubtreeWeight(c) * B, 0);
        subtreeWeight[id] = nw * A + childrenW;
        return subtreeWeight[id];
      };
      computeSubtreeWeight(focusNodeId);

      // 递归布局：每个节点在父节点分配的扇区内居中，子节点在扇区内按子树权重分配
      const coords = {};
      // 用进入focus前的原始坐标作anchor，避免lerp污染导致反复切换时anchor漂移
      const anchorOriginal = originalCoordsRef.current[focusNodeId];
      const anchorX = anchorOriginal ? anchorOriginal.x : focusNode.x;
      const anchorY = anchorOriginal ? anchorOriginal.y : focusNode.y;

      // 任何非root节点向其children分配的扇形角度上限，防止大权重节点的children无限铺开
      const MAX_CHILD_SPAN = FOCUS.MAX_CHILD_SPAN;

      const layoutNode = (id, depth, angleStart, angleEnd) => {
        const midAngle = (angleStart + angleEnd) / 2;
        if (id === focusNodeId) {
          coords[id] = { x: anchorX, y: anchorY };
        } else {
          // 第一圈额外放大，后续圈在上圈基础上保持标准间距
          const effectiveDepth = depth - 1 + (FOCUS.FIRST_HOP_SCALE ?? 1);
          coords[id] = {
            x: anchorX + effectiveDepth * hopRadiusX * Math.cos(midAngle),
            y: anchorY + effectiveDepth * hopRadiusY * Math.sin(midAngle),
          };
        }

        const kids = children[id] ?? [];
        if (kids.length === 0) return;

        // root (depth=0) 的children绕整圆展开；其他节点cap到MAX_CHILD_SPAN，以midAngle居中
        const ownSpan = angleEnd - angleStart;
        const childrenSpan = depth === 0 ? ownSpan : Math.min(ownSpan, MAX_CHILD_SPAN);
        const childStart = midAngle - childrenSpan / 2;

        // 按kid当前相对parent的原始角度排序——parent也必须用原始坐标，否则depth>1时坐标系不一致导致角度反向
        const parentOriginal = originalCoordsRef.current[id] ?? nodeMap[id];
        const sortedKids = [...kids].sort((a, b) => {
          const na = originalCoordsRef.current[a] ?? nodeMap[a];
          const nb = originalCoordsRef.current[b] ?? nodeMap[b];
          const angleA = Math.atan2((na?.y ?? 0) - (parentOriginal?.y ?? 0), (na?.x ?? 0) - (parentOriginal?.x ?? 0));
          const angleB = Math.atan2((nb?.y ?? 0) - (parentOriginal?.y ?? 0), (nb?.x ?? 0) - (parentOriginal?.x ?? 0));
          // 相对midAngle的角度差，让分配从最接近childStart的方向开始
          const da = ((angleA - childStart) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
          const db = ((angleB - childStart) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
          return da - db;
        });

        const totalW = sortedKids.reduce((s, c) => s + subtreeWeight[c], 0);
        let cursor = childStart;
        sortedKids.forEach(kid => {
          const slice = (subtreeWeight[kid] / totalW) * childrenSpan;
          layoutNode(kid, depth + 1, cursor, cursor + slice);
          cursor += slice;
        });
      };

      layoutNode(focusNodeId, 0, -Math.PI, Math.PI);

      // 从parent表提取Dijkstra最短路径树上的边，focus mode只渲染这些
      const treeEdgeIds = new Set();
      edges.forEach(e => {
        if (parent[e.targetId] === e.sourceId || parent[e.sourceId] === e.targetId) {
          treeEdgeIds.add(e.id);
        }
      });

      // originalCoordsRef已在click handler里写入（mode还是normal时），这里不再重复
      const now = performance.now();
      focusAnimCoordsRef.current = {};
      nodes.forEach(n => {
        if (coords[n.id]) {
          const hop = hopMap[n.id] ?? 0;
          focusAnimCoordsRef.current[n.id] = {
            x: n.x,
            y: n.y,
            startTime: now + hop * FOCUS.HOP_ANIM_DELAY_MS,
          };
        }
      });


      useStore.getState().setFocusNodeCoords(coords);
      useStore.getState().setFocusHopMap(hopMap);
      useStore.getState().setFocusTreeEdgeIds(treeEdgeIds);
    };
  }, []);

  // 全局底层多阶网格与斜纹 Pattern 注入 (原样搬运)
  useEffect(() => {
    if (!svgRef.current) return;
    const svg = d3.select(svgRef.current);

    svg.select('defs').remove();
    const defs = svg.append('defs');

    const stripePattern = defs.append('pattern')
      .attr('id', 'book-card-stripes')
      .attr('patternUnits', 'userSpaceOnUse')
      .attr('width', 9)
      .attr('height', 9);
    stripePattern.append('path')
      .attr('d', 'M-2,2 L2,-2 M0,9 L9,0 M7,11 L11,7')
      .attr('stroke', '#ffffff')
      .attr('stroke-width', 0.8)
      .attr('opacity', 0.045);

    const gridG = svg.insert('g', ':first-child').attr('class', 'grid-layer');
    const LEVELS = [
      { id: 'grid-0', size: 3000, r: 1.8 },
      { id: 'grid-1', size: 750, r: 1.8 },
      { id: 'grid-2', size: 180, r: 1.8 },
      { id: 'grid-3', size: 45, r: 1.8 },
    ];

    LEVELS.forEach(({ id, size, r }) => {
      const pat = defs.append('pattern')
        .attr('id', id)
        .attr('patternUnits', 'userSpaceOnUse')
        .attr('x', 0).attr('y', 0)
        .attr('width', size).attr('height', size);
      pat.append('circle')
        .attr('cx', 0).attr('cy', 0)
        .attr('r', r)
        .attr('fill', '#ffffff');

      gridG.append('rect')
        .attr('class', `${id}-rect`)
        .attr('width', window.innerWidth).attr('height', window.innerHeight)
        .attr('fill', `url(#${id})`)
        .attr('opacity', 0);
    });

    // Edge arrow marker
    defs.append('marker')
      .attr('id', 'edge-arrow')
      .attr('viewBox', '0 0 10 10')
      .attr('refX', '10')
      .attr('refY', '5')
      .attr('markerWidth', '6')
      .attr('markerHeight', '6')
      .attr('orient', 'auto')
      .append('path')
      .attr('d', 'M 0 0 L 10 5 L 0 10 z')
      .attr('fill', '#ffffff44');

    updateGrid(d3.zoomIdentity);
  }, []);

  // 4. 自主高频时间脉冲驱动 (统一接管所有物理渲染)
  useEffect(() => {
    let animFrame;
    let previousTickTime = null;


    const tick = (t) => {


      const frameScale = previousTickTime == null
        ? 1
        : Math.min(8, Math.max(0, (t - previousTickTime) / (1000 / 144)));
      previousTickTime = t;
      const currentNodes = nodesRef.current;
      performanceProfiler.beginFrame(t);
      const timestamps = fpsTimestamps.current;
      timestamps.push(t);
      if (timestamps.length > 60) timestamps.shift();
      if (fpsRef.current && timestamps.length > 1) {
        const avgFps = (timestamps.length - 1) * 1000 / (timestamps[timestamps.length - 1] - timestamps[0]);
        const frameDelta = t - timestamps[timestamps.length - 2];
        fpsRef.current._fpsText = `${frameDelta.toFixed(1)}ms   avg ${avgFps.toFixed(1)}fps`;
      }
      // 力学约束与收敛检测已移至 force.worker.js
      // Worker 通过 postMessage 推送坐标，主线程在 onmessage 中更新 store

      if (gRef.current && currentNodes.length > 0) {
        const { mode, focusNodeId, detailNodeId, focusNodeCoords, focusHopMap, focusTreeEdgeIds, edges, settings, selectedNodeIds } = useStore.getState();
        // 更新搜索高亮辉光强度CSS变量
        const _hi = settings.searchHighlightIntensity ?? 1;
        if (document.documentElement.style.getPropertyValue('--search-highlight-intensity') !== String(_hi)) {
          document.documentElement.style.setProperty('--search-highlight-intensity', _hi);
        }
        const _hlA = Math.max(0.2, Math.min(1, _hi));
        const _glowColor = `rgba(0,255,136,${_hlA})`;
        const _glowColor50 = `rgba(0,255,136,${_hlA * 0.4})`;
        if (document.documentElement.style.getPropertyValue('--glow-color') !== _glowColor) {
          document.documentElement.style.setProperty('--glow-color', _glowColor);
          document.documentElement.style.setProperty('--glow-color-50', _glowColor50);
        }

        // ── 统一恢复入口：任何情况下进入Normal模式时，从preFocus快照恢复 ──
        // 替代原来散落在originalCoordsRef/exitFocus/exitDetail中的恢复逻辑。
        // 快照在进入Focus前由click handler保存（savePreFocusSnapshot），
        // 包含alpha、viewport、全量节点坐标。刷新后从IndexedDB加载。
        const { _pendingRestore, _preFocusSnapshot } = useStore.getState();
        if (_pendingRestore) {
          const snap = _preFocusSnapshot;
          if (snap) {
            // 路径A：有preFocus快照（正常退出Focus/LOD-1/Edit）
            // 恢复坐标、viewport，alpha优先用快照值，但若栈顶有未收敛力学操作则覆盖为0.3
            const coordMap = Object.fromEntries(snap.nodeCoords.map(c => [c.id, c]));
            currentNodes.forEach(n => {
              const c = coordMap[n.id];
              if (c) {
                n.x = c.x; n.y = c.y;
                // 恢复mobility后重新锁定fixed节点，与_applyForceFullState对齐。
                // 如果后续不restart（alpha=0），fixed节点依赖此处的fx/fy保持锁定。
                if (n.mobility === 'fixed') {
                  n.fx = n.x;
                  n.fy = n.y;
                } else {
                  n.fx = null;
                  n.fy = null;
                }
              }
            });
            if (zoomInstanceRef.current && svgRef.current) {
              const { x, y, zoom } = snap.viewport;
              applyViewportTransform(
                svgRef.current,
                zoomInstanceRef.current,
                d3.zoomIdentity.translate(x, y).scale(zoom),
                'pre-focus-restore',
              );
            }
            // 检查栈顶是否有未收敛力学操作：有则用0.3覆盖快照alpha
            const { undoStack } = useStore.getState();
            let resumeAlpha = snap.alpha;
            if (undoStack.length > 0) {
              const topAction = undoStack[undoStack.length - 1];
              if (topAction.simUnsettled && ['drag', 'setMobility', 'setRefStrength', 'setRefPoint'].includes(topAction.type)) {
                resumeAlpha = 0.3;
              }
            }
            window.__forceAlpha = resumeAlpha;
            if (resumeAlpha > 0.001 && useStore.getState().resolvedProjectionInteraction.usesForceSimulation) {
              window.__forceActions?.restart(currentNodes, resumeAlpha);
            }
            // 清除IndexedDB中的快照（已消费）
            savePreFocusSnapshot(null);
          } else if (useStore.getState().resolvedProjectionInteraction.usesForceSimulation) {
            // 路径B：无快照但有_pendingRestore（刷新后栈顶有未收敛力学操作）
            // 节点坐标已从DB加载，直接用当前坐标；alpha用0.3重启力学
            window.__forceAlpha = 0.3;
            window.__forceActions?.restart(currentNodes, 0.3);
          }
          // 清除标志和快照
          useStore.setState({ _pendingRestore: false, _preFocusSnapshot: null });
        }

        // 退出focus/LOD-1时清空动画层（坐标恢复已由上面的统一入口处理）
        if (mode !== 'focus') {
          focusAnimCoordsRef.current = {};
          originalCoordsRef.current = {};
          focusVisibleIdsRef.current = null;
        }
        // @probe-keep: 检测 focus 模式下 focusVisibleIds 为 null 的异常窗口
        if (mode === 'focus' && !focusVisibleIdsRef.current) {
          console.warn('[FOCUS-PROBE] ANOMALY: mode=focus but focusVisibleIdsRef is null! focusNodeId:', focusNodeId, '| detailNodeId:', detailNodeId, '| focusNodeCoords keys:', Object.keys(focusNodeCoords).length, '| focusHopMap keys:', Object.keys(focusHopMap).length);
        }
        const focusState = {
          mode,
          focusNodeId,
          detailNodeId,
          focusVisibleIds: focusVisibleIdsRef.current,
          focusNodeCoords,
          focusHopMap,
          focusTreeEdgeIds,
          focusAnimCoords: focusAnimCoordsRef.current,
          lerpSpeed: FOCUS.LERP_SPEED,
        };
        const renderList = performanceProfiler.span('renderer.renderList', () => buildRenderList(currentNodes, edges, zoomRef, focusState, settings));
        if (fpsRef.current) {
          const fpsStr = fpsRef.current._fpsText ?? '';
          const alphaStr = window.__forceAlpha != null ? `α=${window.__forceAlpha.toFixed(4)}  ` : '';
          const zoomStr = `zoom:${zoomRef.current.k.toFixed(2)}`;
          fpsRef.current.textContent = `${fpsStr}  ${alphaStr}${zoomStr}  nodes:${renderList.visibleNodeIds.size} edges:${renderList.visibleEdgeIds.size}`;
        }
        const rendererStats = performanceProfiler.span('renderer.tickGraph', () => tickGraph(
          d3.select(gRef.current), currentNodes, zoomRef, nodeAnimsRef,
          { current: nodeHoversRef, ring: ringHoversRef },
          selectedNodeIds, t, frameScale,
          focusState, renderList
        ));
        performanceProfiler.setFrameContext({
          mode,
          edgeStyle: useStore.getState().resolvedProjectionSettings?.edgeStyle ?? 'solid',
          edgeAnimate: useStore.getState().resolvedProjectionSettings?.edgeAnimate ?? false,
          nodesTotal: currentNodes.length,
          nodesVisible: renderList.visibleNodeIds.size,
          edgesTotal: edges.length,
          edgesVisible: renderList.visibleEdgeIds.size,
          ...rendererStats,
        });
        performanceProfiler.gauge('nodesTotal', currentNodes.length);
        performanceProfiler.gauge('nodesVisible', renderList.visibleNodeIds.size);
        performanceProfiler.gauge('edgesTotal', edges.length);
        performanceProfiler.gauge('edgesVisible', renderList.visibleEdgeIds.size);
        const refLayerToken = performanceProfiler.start('renderer.refEditLayer');
        tickRefEditLayer(d3.select(gRef.current), zoomRef);
        performanceProfiler.end(refLayerToken);
      }

      performanceProfiler.endFrame(performance.now());
      animFrame = requestAnimationFrame(tick);
    };
    animFrame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(animFrame);
  }, []);

  // 记录上次 enterFocus 的时间戳，用于双击窗口内阻止空白点击退出
  const lastEnterFocusTimeRef = useRef(0);

  useEffect(() => {
    if (!svgRef.current) return;
    // 记录 mousedown 位置，mouseup 时比较位移，拖动超过阈值则不触发 click 退出
    let bgMouseDown = null;
    d3.select(svgRef.current)
      .on('contextmenu', (event) => {
        // 阻止浏览器默认右键菜单，显示自定义ContextMenu
        event.preventDefault();
        const { k, x: tx, y: ty } = zoomRef.current;
        const worldX = (event.clientX - tx) / k;
        const worldY = (event.clientY - ty) / k;
        // hit test：用原生DOM closest向上查找.node，和左键click命中逻辑一致
        // event.target可能是foreignObject内部HTML元素，closest沿DOM树向上找
        const hitEl = event.target.closest('.node');
        const hitNodeId = hitEl ? d3.select(hitEl).datum().id : null;
        const hitEdgeEl = event.target.closest('.edge-hitarea, .edge');
        const hitEdgeId = hitEdgeEl ? d3.select(hitEdgeEl).datum()?.id : null;
        setContextMenu({
          screenPos: { x: event.clientX, y: event.clientY },
          worldPos: { x: worldX, y: worldY },
          target: hitNodeId ? { kind: 'node', id: hitNodeId } : hitEdgeId ? { kind: 'edge', id: hitEdgeId } : { kind: 'canvas' },
        });
      })
      .on('mousedown', (event) => {
        bgMouseDown = { x: event.clientX, y: event.clientY };
      })
      .on('click', (event) => {
        // 连线拖拽的mousedown会阻止背景监听器记录起点，必须用专用标记忽略其后续click。
        if (svgRef.current?._dragJustEnded) return;
        // 拖动超过阈值视为拖动操作，不触发退出。
        if (bgMouseDown) {
          const dx = event.clientX - bgMouseDown.x;
          const dy = event.clientY - bgMouseDown.y;
          if (Math.sqrt(dx * dx + dy * dy) > 4) return;
        }
        // 仅普通左键点击关闭悬浮卡片；拖拽结束后的click不得关闭新打开的QuickCreate。
        dismissTransientOverlays();
        if (event.ctrlKey || event.metaKey) return;
        const { mode, focusNodeId, detailNodeId, exitFocus, exitDetail, refEditNodeId, setRefEditNode } = useStore.getState();
        if (refEditNodeId) {
          if (wasJustDropped()) return;
          setRefEditNode(null);
          return;
        }
        if (detailNodeId) {
          exitDetail();
          return;
        }
        if (mode === 'focus') {
          // 双击进LOD-1：第二次click落在空白时，检查pending窗口
          if (_detailPending) {
            const { enterDetail } = useStore.getState();
            enterDetail(_detailPending.nodeId);
            clearTimeout(_detailPending.timer);
            _detailPending = null;
            return;
          }
          console.log('[FOCUS-PROBE] exitFocus via blank click | focusNodeId:', focusNodeId, '| focusVisibleIdsRef:', focusVisibleIdsRef.current ? `Set(${focusVisibleIdsRef.current.size})` : 'null', '| timeSinceEnter:', (performance.now() - lastEnterFocusTimeRef.current).toFixed(0), 'ms'); // @probe-keep
          exitFocusTargetRef.current = focusNodeId;
          exitFocus();
        }
      }).on('dblclick', (event) => {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) return;
        const { mode, clearSelection } = useStore.getState();
        if (mode !== 'focus') clearSelection();
      });

    const onKeyDown = (e) => {
      // ── 弹窗 undo/redo 隔离（唯一正确位置）──
      // 新增含文本输入的弹窗时，必须在这里加 early return（data attribute 或 store 状态），
      // 否则全局 undo/redo 会穿透到画布。不能在弹窗组件里用 stopPropagation 拦截——
      // 本 handler 先于所有 modal 注册（capture phase），且对 Ctrl+Z/Y 调用
      // stopImmediatePropagation()，弹窗的 listener 根本没有执行机会。
      //
    // 浮层卡片（Quick Create / Edge Edit 等带文本输入者）统一带 data-overlay，
    // 按事件来源退出。新增此类浮层时给根节点加 data-overlay 即可，无需改这里。
    if (e.target instanceof Element && e.target.closest('[data-overlay]')) {
      return;
    }
      // EditModal：按 store 状态退出（全屏 modal，事件来源不一定是 modal 内部）。
      const st = useStore.getState();
      if (st.editNodeId) {
        return;
      }
      // Ctrl+Shift+Z / Ctrl+Y: redo（用code避免Shift影响key的大小写）
      if (e.ctrlKey && !e.shiftKey && e.code === 'KeyY') {
        e.preventDefault();
        e.stopImmediatePropagation();
        dismissTransientOverlays();
        st.redo();
        return;
      }
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyZ') {
        e.preventDefault();
        e.stopImmediatePropagation();
        dismissTransientOverlays();
        st.redo();
        return;
      }
      // Ctrl+Z: undo
      if (e.ctrlKey && !e.shiftKey && e.code === 'KeyZ') {
        e.preventDefault();
        e.stopImmediatePropagation();
        dismissTransientOverlays();
        st.undo();
        return;
      }
      if (e.key === 'Escape') {
        const { mode, focusNodeId, detailNodeId, exitFocus, exitDetail, refEditNodeId, setRefEditNode, selectedNodeIds, clearSelection } = useStore.getState();
        // 优先关闭 ref 编辑层
        if (refEditNodeId) {
          setRefEditNode(null);
          return;
        }
        // 然后关闭详情卡片
        if (detailNodeId) {
          exitDetail();
          return;
        }
        // 然后关闭 sidebar（取消选中）
        if (selectedNodeIds.size > 0) {
          clearSelection();
          return;
        }
        // 最后退出 focus 模式
        if (mode === 'focus') {
          exitFocusTargetRef.current = focusNodeId;
          exitFocus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true); // 捕获阶段

    const svgEl = svgRef.current;
    let edgeAutoPanFrame = null;
    let edgeAutoPanPointer = null;
    let edgeAutoPanLastTime = null;
    let edgeAutoPanVelocity = { x: 0, y: 0 };
    let edgeAutoPanOnStep = null;
    let invalidEdgeAutoPanTransformReported = false;

    const stopEdgeAutoPan = () => {
      if (edgeAutoPanFrame != null) cancelAnimationFrame(edgeAutoPanFrame);
      edgeAutoPanFrame = null;
      edgeAutoPanPointer = null;
      edgeAutoPanLastTime = null;
      edgeAutoPanVelocity = { x: 0, y: 0 };
      edgeAutoPanOnStep = null;
    };

    // 通用屏幕边缘自动滚动：连接拖拽（Shift+drag）与节点拖拽（Alt+drag）共用。
    // onStep 为每帧平移视口后的可选回调（连接拖拽传 connectionDragOnStep 同步拖拽线几何，节点拖拽不传）。
    const ensureEdgeAutoPan = (pointer, onStep) => {
      edgeAutoPanPointer = {
        clientX: pointer.clientX,
        clientY: pointer.clientY,
      };
      edgeAutoPanOnStep = onStep ?? null;
      if (edgeAutoPanFrame != null) return;

      const step = (now) => {
        const pointerState = edgeAutoPanPointer;
        if (!pointerState) {
          stopEdgeAutoPan();
          return;
        }

        const rect = svgEl.getBoundingClientRect();
        const settings = useStore.getState().settings;
        const zone = settings.edgeAutoPanZonePx ?? 72;
        const maxSpeed = settings.edgeAutoPanMaxSpeed ?? 900;
        const curve = settings.edgeAutoPanAcceleration ?? 2;
        const response = settings.edgeAutoPanResponse ?? 7;
        const drag = settings.edgeAutoPanDrag ?? 4.5;
        const left = Math.max(0, Math.min(1, (zone - (pointerState.clientX - rect.left)) / zone));
        const right = Math.max(0, Math.min(1, (zone - (rect.right - pointerState.clientX)) / zone));
        const top = Math.max(0, Math.min(1, (zone - (pointerState.clientY - rect.top)) / zone));
        const bottom = Math.max(0, Math.min(1, (zone - (rect.bottom - pointerState.clientY)) / zone));
        const horizontal = left - right;
        const vertical = top - bottom;
        const elapsedSeconds = Math.min(0.05, Math.max(0, (now - (edgeAutoPanLastTime ?? now)) / 1000));
        edgeAutoPanLastTime = now;
        const targetVelocity = {
          x: Math.sign(horizontal) * maxSpeed * Math.pow(Math.abs(horizontal), curve),
          y: Math.sign(vertical) * maxSpeed * Math.pow(Math.abs(vertical), curve),
        };
        const responseT = 1 - Math.exp(-response * elapsedSeconds);
        const dragT = Math.exp(-drag * elapsedSeconds);
        ['x', 'y'].forEach(axis => {
          edgeAutoPanVelocity[axis] = targetVelocity[axis] === 0
            ? edgeAutoPanVelocity[axis] * dragT
            : edgeAutoPanVelocity[axis] + (targetVelocity[axis] - edgeAutoPanVelocity[axis]) * responseT;
          if (Math.abs(edgeAutoPanVelocity[axis]) < 0.5) edgeAutoPanVelocity[axis] = 0;
        });
        if (edgeAutoPanVelocity.x !== 0 || edgeAutoPanVelocity.y !== 0) {
          const { k, x, y } = zoomRef.current;
          const nextX = x + edgeAutoPanVelocity.x * elapsedSeconds;
          const nextY = y + edgeAutoPanVelocity.y * elapsedSeconds;
          if (!Number.isFinite(k) || !Number.isFinite(nextX) || !Number.isFinite(nextY)) {
            if (!invalidEdgeAutoPanTransformReported) {
              invalidEdgeAutoPanTransformReported = true;
              console.error('[edgeAutoPan] invalid auto-pan transform', {
                pointer: pointerState,
                rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
                elapsedSeconds,
                velocity: { ...edgeAutoPanVelocity },
                currentTransform: { k, x, y },
                nextTransform: { k, x: nextX, y: nextY },
              });
            }
          } else {
            performanceProfiler.span('edgeAutoPan', () => applyViewportTransform(
              svgEl,
              zoomInstanceRef.current,
              d3.zoomIdentity.translate(nextX, nextY).scale(k),
              'edge-auto-pan',
            ));
          }
        }
        if (edgeAutoPanOnStep) edgeAutoPanOnStep(pointerState);
        edgeAutoPanFrame = requestAnimationFrame(step);
      };

      edgeAutoPanFrame = requestAnimationFrame(step);
    };

    // 连接拖拽的每帧回调：平移视口后同步拖拽线几何。dragEdge 已消失则停止自动滚动。
    const connectionDragOnStep = (pointerState) => {
      const dragEdge = dragEdgeRef.current;
      if (!dragEdge) { stopEdgeAutoPan(); return; }
      onConnectionPointerMove({
        pointerId: dragEdge.pointerId,
        buttons: 1,
        clientX: pointerState.clientX,
        clientY: pointerState.clientY,
        _dragGeometrySync: true,
      });
    };

    // 节点拖动（Alt+drag）位置计算：世界位移 = (屏幕位移 - 视口平移位移) / 缩放，
    // 减去 (tx - startTx) 补偿边缘自动滚动造成的视口平移。无自动滚动时该项为 0。
    // 抽成独立函数，供 onMouseMove 与自动滚动 rAF 循环共用。
    const applyNodeDragPosition = (clientX, clientY) => {
      const ds = dragStateRef.current;
      if (!ds?.altDrag || !ds.moved) return;
      const sdx = clientX - ds.startX;
      const sdy = clientY - ds.startY;
      const { k, x: tx, y: ty } = zoomRef.current;
      const wdx = (sdx - (tx - ds.startTx)) / k;
      const wdy = (sdy - (ty - ds.startTy)) / k;
      ds.nodes.forEach((n, i) => {
        const start = ds.startPositions[i];
        n.x = start.x + wdx;
        n.y = start.y + wdy;
        n.fx = n.x;
        n.fy = n.y;
      });
      window.__forceActions?.updateDragNodes(ds.nodes);
    };

    // 节点拖拽的每帧回调：鼠标静止在屏幕边缘时视口持续平移但 mousemove 不触发，
    // 必须在这里每帧重算节点位置，否则节点不跟画布滚动、一动鼠标就"传送"。拖拽已结束则停止自动滚动。
    const nodeDragOnStep = (pointerState) => {
      if (!dragStateRef.current?.altDrag) { stopEdgeAutoPan(); return; }
      applyNodeDragPosition(pointerState.clientX, pointerState.clientY);
    };
    startConnectionAutoPanRef.current = (pointer) => ensureEdgeAutoPan(pointer, connectionDragOnStep);

    const cancelConnectionDrag = () => {
      const dragEdge = dragEdgeRef.current;
      if (!dragEdge) return;
      const dragNodes = useStore.getState().nodes;
      const sourceNode = dragNodes.find(node => node.id === dragEdge.sourceNodeId);
      if (sourceNode) sourceNode._connectionPortTarget = null;
      if (dragEdge.targetNode) dragEdge.targetNode._connectionPortTarget = null;
      stopEdgeAutoPan();
      stopDragFeedback();
      d3.select(svgEl).select('.drag-edge-line')
        .style('display', 'none')
        .style('animation', null);
      ringHoversRef.current[dragEdge.sourceNodeId] = false;
      nodeHoversRef.current[dragEdge.sourceNodeId] = false;
      clearDragTargetHover();
      try {
        if (dragEdge.captureEl?.hasPointerCapture(dragEdge.pointerId)) {
          dragEdge.captureEl.releasePointerCapture(dragEdge.pointerId);
        }
      } catch {
        // The browser may already have released capture after an external interruption.
      }
      dragEdgeRef.current = null;
    };

    // 框选 mousedown：用原生监听器绕过 d3-zoom 的事件拦截
    const onBoxSelectMouseDown = (e) => {
      // 如果框选已在进行中，不响应新的 mousedown（防止松Ctrl时打断）
      if (boxSelectRef.current) return;
      if (e.button === 0 && e.ctrlKey) {
        e.stopPropagation();
        boxSelectRef.current = { startX: e.clientX, startY: e.clientY };
      }
    };
    svgEl.addEventListener('mousedown', onBoxSelectMouseDown, true); // capture phase

    const onMouseMove = (e) => {
      // 环拖拽连边：更新临时线终点位置，悬停在目标节点上时吸附到其环位置
      if (dragEdgeRef.current) {
        return;
      }
      // LOD1端口从鼠标刚离开的唯一一张卡片伸出；进入任意卡片会立即取消旧端口。
      const pointTarget = document.elementFromPoint(e.clientX, e.clientY);
      const pointedGroup = pointTarget?.closest('.node');
      const pointedNode = pointedGroup ? d3.select(pointedGroup).datum() : null;
      const isPointedLod1Card = pointedNode
        && useStore.getState().mode !== 'focus'
        && !useStore.getState().detailNodeId
        && computeNodeLOD(zoomRef.current.k * (0.4 + (pointedNode.weight ?? 1.0) * 0.8)) === 'lod1'
        && (() => {
          const cardBody = pointedGroup.querySelector('.scroll-card-body');
          const cardRect = cardBody?.getBoundingClientRect();
          return cardRect
            && e.clientX >= cardRect.left && e.clientX <= cardRect.right
            && e.clientY >= cardRect.top && e.clientY <= cardRect.bottom;
        })();
      const portState = cardEdgePortRef.current;
      if (isPointedLod1Card) {
        if (portState.insideNodeId !== pointedNode.id) clearCardEdgePort();
        portState.insideNodeId = pointedNode.id;
        pointedNode._edgePortTarget = { mode: 'resting' };
      } else {
        if (portState.insideNodeId) {
          portState.activeNodeId = portState.insideNodeId;
          portState.insideNodeId = null;
        }
        if (portState.activeNodeId) {
          const activeGroup = d3.select(gRef.current).selectAll('.node').filter(function () {
            return d3.select(this).datum().id === portState.activeNodeId;
          });
          const activeNode = activeGroup.empty() ? null : activeGroup.datum();
          const activeCard = activeGroup.select('.scroll-card-body').node();
          const activeRect = activeCard?.getBoundingClientRect();
          if (!activeNode || !activeRect) {
            clearCardEdgePort();
          } else {
            const nearestX = Math.max(activeRect.left, Math.min(e.clientX, activeRect.right));
            const nearestY = Math.max(activeRect.top, Math.min(e.clientY, activeRect.bottom));
            const outsideDistance = Math.hypot(e.clientX - nearestX, e.clientY - nearestY);
            if (outsideDistance <= LAYOUT.CARD_PORT_CAPTURE_DISTANCE_PX) {
              const { k, x: tx, y: ty } = zoomRef.current;
              activeNode._edgePortTarget = {
                x: (e.clientX - tx) / k,
                y: (e.clientY - ty) / k,
                edgeX: (nearestX - tx) / k,
                edgeY: (nearestY - ty) / k,
              };
            } else {
              clearCardEdgePort();
            }
          }
        }
      }
      // 框选：更新矩形（一旦开始，不管Ctrl是否还按着都继续）
      if (boxSelectRef.current) {
        const dx = e.clientX - boxSelectRef.current.startX;
        const dy = e.clientY - boxSelectRef.current.startY;
        if (Math.sqrt(dx * dx + dy * dy) > 4) {
          const x = Math.min(e.clientX, boxSelectRef.current.startX);
          const y = Math.min(e.clientY, boxSelectRef.current.startY);
          const rect = { x, y, w: Math.abs(dx), h: Math.abs(dy) };
          boxSelRectRef.current = rect;
          setBoxSelRect(rect);
        }
        return;
      }
      // ── hierarchy reparent 拖动 ──
      if (dragStateRef.current?.mode === 'hierarchy-reparent') {
        const sdx = e.clientX - dragStateRef.current.startX;
        const sdy = e.clientY - dragStateRef.current.startY;
        if (!dragStateRef.current.moved && Math.sqrt(sdx * sdx + sdy * sdy) > 4) {
          dragStateRef.current.moved = true;
        }
        if (!dragStateRef.current.moved) return;
        const { k } = zoomRef.current;
        const wdx = sdx / k;
        const wdy = sdy / k;
        // 偏移子树所有节点
        dragStateRef.current.subtreeNodes.forEach((n, i) => {
          const start = dragStateRef.current.startPositions[i];
          n.x = start.x + wdx;
          n.y = start.y + wdy;
        });
        // 检测 drop target：光标下的节点（排除子树内节点和卫星节点）
        const subtreeIdSet = new Set(dragStateRef.current.subtreeIds);
        const nodeUnderPointer = document.elementFromPoint(e.clientX, e.clientY)?.closest('.node');
        const pointedNode = nodeUnderPointer ? d3.select(nodeUnderPointer).datum() : null;
        // 卫星节点不能作为 reparent 目标（不能作为主树 parent）
        let dropTarget = null;
        if (pointedNode && !subtreeIdSet.has(pointedNode.id)) {
          const st = useStore.getState();
          const rm = st.resolvedProjectionSettings?.relTypeMapping ?? {};
          const isSat = getSatelliteParentEdge(pointedNode.id, st.edges, rm);
          if (!isSat) dropTarget = pointedNode;
        }
        if (dragStateRef.current.dropTargetId !== (dropTarget?.id ?? null)) {
          // 清除旧 target 的 hover 高亮
          if (dragStateRef.current.dropTargetId) {
            nodeHoversRef.current[dragStateRef.current.dropTargetId] = false;
            ringHoversRef.current[dragStateRef.current.dropTargetId] = false;
          }
          // 设置新 target 的 hover 高亮
          if (dropTarget) {
            nodeHoversRef.current[dropTarget.id] = true;
            ringHoversRef.current[dropTarget.id] = true;
          }
          dragStateRef.current.dropTargetId = dropTarget?.id ?? null;
        }
        return;
      }
      // 节点拖动（manual 位置拖动）
      if (!dragStateRef.current?.altDrag) return;
      const sdx = e.clientX - dragStateRef.current.startX;
      const sdy = e.clientY - dragStateRef.current.startY;
      if (!dragStateRef.current.moved && Math.sqrt(sdx * sdx + sdy * sdy) > 4) {
        dragStateRef.current.moved = true;
        window.__forceActions?.setDragging(dragStateRef.current.nodes.map(n => n.id));
        // 拖动=力学不再收敛，清除当前projection的收敛标记
        const proj = useStore.getState().currentProjectionId;
        const pc = useStore.getState().projectionConverged;
        if (pc[proj]) {
          const newPc = { ...pc, [proj]: false };
          useStore.setState({ projectionConverged: newPc });
          saveProjectionConverged(newPc);
        }
      }
      if (!dragStateRef.current.moved) return;
      applyNodeDragPosition(e.clientX, e.clientY);
      // 屏幕边缘自动滚动：与连接拖拽共用同一 rAF 循环。nodeDragOnStep 每帧重算节点位置，
      // 保证鼠标静止在边缘、视口持续平移时节点也实时跟随，不会"传送"。
      ensureEdgeAutoPan({ clientX: e.clientX, clientY: e.clientY }, nodeDragOnStep);
    };

    const onConnectionPointerMove = (e) => {
      const dragEdge = dragEdgeRef.current;
      if (!dragEdge || e.pointerId !== dragEdge.pointerId) return;
      performanceProfiler.count('connection.pointermove');
      if (!e._dragGeometrySync) {
        ensureEdgeAutoPan(e, connectionDragOnStep);
        return;
      }
      if ((e.buttons & 1) === 0) {
        cancelConnectionDrag();
        return;
      }
      // 拖拽中保持源节点的连接环可见。普通 node hover 会展开 LOD2 摘要，
      // 不能在连接拖拽期间强制保持，否则摘要会覆盖 connection target 区域。
      ringHoversRef.current[dragEdge.sourceNodeId] = true;
      const { k, x: tx, y: ty } = zoomRef.current;
      const worldX = (e.clientX - tx) / k;
      const worldY = (e.clientY - ty) / k;
      const sourceGrp = d3.select(gRef.current).selectAll('.node').filter(function() {
        return d3.select(this).datum().id === dragEdge.sourceNodeId;
      });
      const sourceRing = sourceGrp.select('.drag-ring');
      if (!sourceRing.empty()) {
        sourceRing.style('display', null);
        const rect = sourceRing.node().getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          dragEdge.sourceX = (rect.left + rect.width / 2 - tx) / k;
          dragEdge.sourceY = (rect.top + rect.height / 2 - ty) / k;
          dragEdge.sourceRingR = rect.width / 2 / k;
        }
      }
      dragEdge.curX = worldX;
      dragEdge.curY = worldY;
      const dx = worldX - dragEdge.sourceX;
      const dy = worldY - dragEdge.sourceY;
      if (!dragEdge.moved && Math.sqrt(dx * dx + dy * dy) > 4) {
        dragEdge.moved = true;
      }
      // 检测是否悬停在目标节点上，吸附到目标环的圆周
      performanceProfiler.count('connection.geometryUpdate');
      const allNodes = useStore.getState().nodes;
      const sourceNode = allNodes.find(node => node.id === dragEdge.sourceNodeId);
      const nodeUnderPointer = document.elementFromPoint(e.clientX, e.clientY)?.closest('.node');
      const pointedNode = nodeUnderPointer ? d3.select(nodeUnderPointer).datum() : null;
      dragEdge.overSourceNode = pointedNode?.id === dragEdge.sourceNodeId;
      const targetNode = pointedNode
        ? (pointedNode.id === dragEdge.sourceNodeId ? null : pointedNode)
        : _findNodeAt(worldX, worldY, allNodes, dragEdge.sourceNodeId);
      if (dragTargetHoverRef.current !== targetNode?.id) {
        clearDragTargetHover();
        if (targetNode) {
          nodeHoversRef.current[targetNode.id] = true;
          ringHoversRef.current[targetNode.id] = true;
          dragTargetHoverRef.current = targetNode.id;
        }
      }
      if (dragEdge.targetNode && dragEdge.targetNode.id !== targetNode?.id) {
        dragEdge.targetNode._connectionPortTarget = null;
      }
      if (sourceNode) {
        sourceNode._connectionPortTarget = targetNode
          ? { x: targetNode.computedX ?? targetNode.x, y: targetNode.computedY ?? targetNode.y }
          : { x: worldX, y: worldY };
      }
      if (targetNode) {
        targetNode._connectionPortTarget = {
          x: sourceNode?.computedX ?? sourceNode?.x ?? dragEdge.sourceX,
          y: sourceNode?.computedY ?? sourceNode?.y ?? dragEdge.sourceY,
        };
      }
      dragEdge.targetNode = targetNode;
      let endLogicalX = worldX, endLogicalY = worldY;
      let targetRingR = 0;
      let targetGrp = null;
      if (targetNode) {
        // 取目标节点的环，强制显示后读位置
        targetGrp = d3.select(gRef.current).selectAll('.node').filter(function() {
          return d3.select(this).datum().id === targetNode.id;
        });
        const targetRing = targetGrp.select('.drag-ring');
        if (!targetRing.empty()) {
          targetRing.style('display', null);
          const rect = targetRing.node().getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            const tcx = rect.left + rect.width / 2;
            const tcy = rect.top + rect.height / 2;
            targetRingR = rect.width / 2 / k;
            endLogicalX = (tcx - tx) / k;
            endLogicalY = (tcy - ty) / k;
          }
        }
      }
      // 从源环心到终点的方向，沿圆周偏移做视觉起点
      const sdx = endLogicalX - dragEdge.sourceX;
      const sdy = endLogicalY - dragEdge.sourceY;
      const sdist = Math.sqrt(sdx * sdx + sdy * sdy);
      let vStartX = dragEdge.sourceX, vStartY = dragEdge.sourceY;
      if (sdist > 0.01) {
        vStartX = dragEdge.sourceX + (sdx / sdist) * dragEdge.sourceRingR;
        vStartY = dragEdge.sourceY + (sdy / sdist) * dragEdge.sourceRingR;
      }
      // 目标端同理，沿圆周偏移做视觉终点
      let vEndX = endLogicalX, vEndY = endLogicalY;
      if (targetNode && targetRingR > 0 && sdist > 0.01) {
        vEndX = endLogicalX - (sdx / sdist) * targetRingR;
        vEndY = endLogicalY - (sdy / sdist) * targetRingR;
      }
      d3.select(svgRef.current).select('.drag-edge-line')
        .attr('x1', vStartX).attr('y1', vStartY)
        .attr('x2', vEndX).attr('y2', vEndY);
      updateDragBridgeFeedback(
        targetNode,
        targetGrp,
        { x1: vStartX, y1: vStartY, x2: vEndX, y2: vEndY },
      );
    };

    const onConnectionPointerUp = (e) => {
      if (!dragEdgeRef.current || e.pointerId !== dragEdgeRef.current.pointerId) return;
      onMouseUp(e);
    };

    const onConnectionInterrupted = (e) => {
      const dragEdge = dragEdgeRef.current;
      if (dragEdge && (e.pointerId == null || e.pointerId === dragEdge.pointerId)) {
        cancelConnectionDrag();
      }
    };

    const onWindowBlur = () => {
      clearCardEdgePort();
      cancelConnectionDrag();
    };

    const onSvgMouseLeave = () => clearCardEdgePort();

    const onMouseUp = (e) => {
      // 环拖拽连边结束：松手时检测目标，创建边或进入Quick Create
      if (dragEdgeRef.current) {
        const dragEdge = dragEdgeRef.current;
        const dragNodes = useStore.getState().nodes;
        const sourceNode = dragNodes.find(node => node.id === dragEdge.sourceNodeId);
        if (sourceNode) sourceNode._connectionPortTarget = null;
        if (dragEdge.targetNode) dragEdge.targetNode._connectionPortTarget = null;
        stopEdgeAutoPan();
        stopDragFeedback();
        // 隐藏拖拽线
        d3.select(svgRef.current).select('.drag-edge-line')
          .style('display', 'none')
          .style('animation', null);
        if (dragEdge.moved && e.clientX != null) {
          // 用拖拽过程中吸附到的目标节点（onMouseMove 已缓存），不用再重算
          if (dragEdge.targetNode) {
              createConnectionAction({
                sourceId: dragEdge.sourceNodeId,
                target: { kind: 'existing', nodeId: dragEdge.targetNode.id },
              });
          } else if (!dragEdge.overSourceNode) {
            // 没有吸附到目标节点 → Quick Create
            const { k, x: tx, y: ty } = zoomRef.current;
            const worldX = (e.clientX - tx) / k;
            const worldY = (e.clientY - ty) / k;
            setQuickCreate({
              screenPos: { x: e.clientX, y: e.clientY },
              worldPos: { x: worldX, y: worldY },
              edgeSourceId: dragEdge.sourceNodeId,
            });
          }
        }
        // 清除拖拽中强制保持的环可见状态
        ringHoversRef.current[dragEdge.sourceNodeId] = false;
        nodeHoversRef.current[dragEdge.sourceNodeId] = false;
        clearDragTargetHover();
        // 如果鼠标仍在源节点上，让自然 hover 恢复（用 elementFromPoint 检查）
        if (e.clientX != null) {
          const el = document.elementFromPoint(e.clientX, e.clientY);
          const nodeEl = el?.closest('.node');
          if (nodeEl) {
            const nodeData = d3.select(nodeEl).datum();
            if (nodeData && nodeData.id === dragEdge.sourceNodeId) {
              nodeHoversRef.current[nodeData.id] = true;
            }
          }
        }
        // 连线拖拽结束后的浏览器 click 不能穿透为源节点的 Focus Mode 点击。
        svgEl._dragJustEnded = true;
        setTimeout(() => { svgEl._dragJustEnded = false; }, 0);
        dragEdgeRef.current = null;
        return;
      }
      // 框选结束：计算矩形内的节点并选中
      if (boxSelectRef.current && boxSelRectRef.current) {
        const rect = boxSelRectRef.current;
        const { k, x: tx, y: ty } = zoomRef.current;
        // 视口矩形 → 世界坐标
        const worldX1 = (rect.x - tx) / k;
        const worldY1 = (rect.y - ty) / k;
        const worldX2 = (rect.x + rect.w - tx) / k;
        const worldY2 = (rect.y + rect.h - ty) / k;
        const minX = Math.min(worldX1, worldX2);
        const maxX = Math.max(worldX1, worldX2);
        const minY = Math.min(worldY1, worldY2);
        const maxY = Math.max(worldY1, worldY2);
        // 框内节点切换选中状态（与 Ctrl+单击语义一致：已选中的取消、未选中的加入；
        // 不清空框外选区，从而支持叠加 / 削减选区）
        const { nodes: allNodes, toggleSelectNode } = useStore.getState();
        // [DEBUG] 输出当前所有节点的 ID 和坐标，排查 Trash 框选问题
        allNodes.forEach(n => {
        });
        allNodes.forEach(n => {
          if (n.x >= minX && n.x <= maxX && n.y >= minY && n.y <= maxY) {
            toggleSelectNode(n.id);
          }
        });
        boxSelectRef.current = null;
        boxSelRectRef.current = null;
        setBoxSelRect(null);
        return;
      }
      boxSelectRef.current = null;
      boxSelRectRef.current = null;
      setBoxSelRect(null);

      // ── hierarchy reparent 拖动结束 ──
      if (dragStateRef.current?.mode === 'hierarchy-reparent') {
        const { moved, nodeId, subtreeNodes, startPositions, parentEdge, dropTargetId } = dragStateRef.current;
        // 清除 ghost 标记
        subtreeNodes.forEach(n => { n._schematicDragGhost = false; });
        // 清除卫星节点非法放置目标标记
        useStore.getState().nodes.forEach(n => { n._schematicInvalidDropTarget = false; });
        // 清除 drop target 的 hover 高亮
        if (dropTargetId) {
          nodeHoversRef.current[dropTargetId] = false;
          ringHoversRef.current[dropTargetId] = false;
        }
        if (moved && dropTargetId) {
          // 执行 reparent
          createReparentAction({
            nodeId,
            newParentId: dropTargetId,
            oldEdgeId: parentEdge?.id ?? null,
            projectionId: useStore.getState().currentProjectionId,
          });
        } else if (moved) {
          // 无合法目标：回弹到原位
          subtreeNodes.forEach((n, i) => {
            const start = startPositions[i];
            n.x = start.x;
            n.y = start.y;
          });
          useStore.getState().setNodes([...useStore.getState().nodes]);
        }
        dragStateRef.current = null;
        d3.select(svgEl).style('cursor', null);
        if (moved) {
          svgEl._dragJustEnded = true;
          setTimeout(() => { svgEl._dragJustEnded = false; }, 0);
        }
        return;
      }

      if (!dragStateRef.current) return;
      const { nodes: dragNodes, moved } = dragStateRef.current;
      dragNodes.forEach(n => {
        // mobility:'fixed' = 力学锁位（其他节点绕它排布），但用户拖拽结束后固定新位置。
        if (n.mobility === 'fixed') { n.fx = n.x; n.fy = n.y; }
        else { n.fx = null; n.fy = null; }
      });
      window.__forceActions?.setDragging([]);
      window.__forceActions?.restart(useStore.getState().nodes, 0.3);
      if (moved) {
        const st = useStore.getState();
        const proj = st.currentProjectionId;
        // 标记projection未收敛
        const pc = st.projectionConverged;
        if (pc[proj]) {
          const newPc = { ...pc, [proj]: false };
          useStore.setState({ projectionConverged: newPc });
          saveProjectionConverged(newPc);
        }
        // 立即构造drag操作入队executor：PATCH不等收敛
        const snapshot = st._pendingDragSnapshot;
        const currentCoords = st.nodes.map(n => ({
          id: n.id, x: n.x, y: n.y,
          weight: n.weight, mobility: n.mobility,
          refx: n.refx, refy: n.refy, refStrength: n.refStrength,
        }));
        enqueue({
          id: 'drag',
          execute: () => fetch('/api/nodes/batch/layout', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nodes: currentCoords, projectionId: proj }),
          }),
          onSuccess: () => {
            const st2 = useStore.getState();
            // PATCH成功后入栈（和原来mousedown时pushSnapshot对齐）
            st2.pushSnapshot('drag', {
              draggedNodeIds: snapshot?.draggedNodeIds ?? [],
              startPending: false,
              alpha: snapshot?.alpha ?? 0,
              affected: [],
            });
            // pushSnapshot之后重新获取最新栈，避免用过期st2覆盖
            const st3 = useStore.getState();
            if (st3.undoStack.length > 0) {
              const topAction = st3.undoStack[st3.undoStack.length - 1];
              if (topAction.type === 'drag') {
                const newUndo = [...st3.undoStack];
                newUndo[newUndo.length - 1] = {
                  ...topAction,
                  // pushSnapshot时_captureForceFullState捕获的是拖拽后的坐标，
                  // 需要用snapshot中的拖拽前坐标覆盖forceUndoState，否则undo无效
                  forceUndoState: snapshot?.nodeCoords ?? topAction.forceUndoState,
                  forceRedoState: currentCoords,
                  forceSimUnsettled: true, // 等待收敛覆盖
                };
                useStore.setState({ undoStack: newUndo });
              }
            }
            // 只有当前snapshot仍有效时才清空
            if (st2._pendingDragSnapshot === snapshot) {
              useStore.setState({ _pendingDragSnapshot: null });
            }
          },
          onError: (err) => {
            const st2 = useStore.getState();
            // 回滚坐标到拖拽前快照
            if (snapshot) {
              const coordMap = Object.fromEntries(snapshot.nodeCoords.map(c => [c.id, c]));
              st2.nodes.forEach(n => {
                const c = coordMap[n.id];
                if (c) {
                  n.x = c.x; n.y = c.y;
                  n.fx = null; n.fy = null;
                  n.weight = c.weight;
                  n.mobility = c.mobility;
                  n.refx = c.refx; n.refy = c.refy; n.refStrength = c.refStrength;
                }
              });
              st2.setNodes([...st2.nodes]);
              window.__forceActions?.restart(st2.nodes, snapshot.alpha);
            }
            useStore.setState({ _pendingDragSnapshot: null, _dragInProgress: false });
            console.error('[drag] PATCH failed, rolled back:', err);
          },
        });
      }
      stopEdgeAutoPan();
      dragStateRef.current = null;
      d3.select(svgEl).style('cursor', null);
      if (moved) {
        svgEl._dragJustEnded = true;
        setTimeout(() => { svgEl._dragJustEnded = false; }, 0);
      }

    };

    svgEl.addEventListener('mousemove', onMouseMove);
    const onWindowMouseUp = (e) => {
      if (!dragEdgeRef.current) onMouseUp(e);
    };
    window.addEventListener('mouseup', onWindowMouseUp);
    window.addEventListener('pointermove', onConnectionPointerMove);
    window.addEventListener('pointerup', onConnectionPointerUp);
    window.addEventListener('pointercancel', onConnectionInterrupted);
    svgEl.addEventListener('lostpointercapture', onConnectionInterrupted);
    svgEl.addEventListener('mouseleave', onSvgMouseLeave);
    window.addEventListener('blur', onWindowBlur);

    const cleanupRefEdit = initRefEditLayer(svgEl, zoomRef, simRef);

    return () => {
      stopDragFeedback();
      stopEdgeAutoPan();
      startConnectionAutoPanRef.current = null;
      window.removeEventListener('keydown', onKeyDown);
      svgEl.removeEventListener('mousedown', onBoxSelectMouseDown, true);
      svgEl.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onWindowMouseUp);
      window.removeEventListener('pointermove', onConnectionPointerMove);
      window.removeEventListener('pointerup', onConnectionPointerUp);
      window.removeEventListener('pointercancel', onConnectionInterrupted);
      svgEl.removeEventListener('lostpointercapture', onConnectionInterrupted);
      svgEl.removeEventListener('mouseleave', onSvgMouseLeave);
      window.removeEventListener('blur', onWindowBlur);
      clearCardEdgePort();
      cancelConnectionDrag();
      cleanupRefEdit();
    };
  }, []);

  return (
    <div style={{ position: 'relative', width: ww, height: wh, overflow: 'hidden' }}>
      <svg
        ref={svgRef}
        width={svgWidth}
        height={wh}
        style={{
          background: '#07070f',
          display: 'block',
          transition: 'width 0.28s cubic-bezier(0.22, 1, 0.36, 1)',
          userSelect: 'none',
          WebkitUserSelect: 'none',
        }}
      >
        <g ref={gRef} style={{ opacity: viewportReady ? 1 : 0, transition: 'opacity 0.3s ease-in-out' }}>
          <g ref={edgeLayerRef} />
          {/* 环拖拽连边的临时渲染线，显示在边层之上、节点层之下 */}
          <line className="drag-edge-line" style={{ display: 'none', pointerEvents: 'none' }} stroke="#ffffff" strokeWidth={1.5} strokeDasharray="4,3" />
          <g ref={nodeLayerRef} />
        </g>
        {/* 框选矩形 — 视口坐标，不受zoom/pan影响 */}
        {boxSelRect && (
          <rect
            x={boxSelRect.x}
            y={boxSelRect.y}
            width={boxSelRect.w}
            height={boxSelRect.h}
            fill="none"
            stroke="#e0c040"
            strokeWidth={1.5}
            strokeDasharray="4 2"
            style={{ pointerEvents: 'none' }}
          />
        )}
      </svg>
      <div
        ref={fpsRef}
        style={{
          position: 'absolute',
          top: 12,
          left: 12,
          color: '#7b8cff',
          fontSize: '11px',
          background: '#07070fcc',
          padding: '4px 8px',
          borderRadius: '4px',
          pointerEvents: 'none',
          userSelect: 'none',
        }}
      />
      <PerformanceHUD />

      {contextMenu && (
        <ContextMenu
          position={contextMenu.screenPos}
          worldPos={contextMenu.worldPos}
          target={contextMenu.target}
          selectedNodeIds={selectedNodeIds}
          onClose={() => setContextMenu(null)}
          onAddNode={(worldPos) => {
            // 关闭ContextMenu，打开QuickCreate小卡片
            setContextMenu(null);
            setQuickCreate({ screenPos: contextMenu.screenPos, worldPos });
          }}
          onEditNode={(nodeId) => {
            const { setEditNodeId } = useStore.getState();
            setEditNodeId(nodeId);
          }}
          onDeleteNode={(nodeId) => {
            const { nodes, setNodes, edges, pushSnapshot, clearSelection } = useStore.getState();
            // 判断：如果右键命中的节点在选中集合内，则删除全部选中节点；否则只删右键命中的
            const targetIds = (selectedNodeIds.has(nodeId) && selectedNodeIds.size > 1)
              ? [...selectedNodeIds]
              : [nodeId];
            // 收集所有被删节点的完整信息（含关联边）
            const affected = targetIds.map(id => {
              const n = nodes.find(n => n.id === id);
              if (!n) return null;
              const relatedEdges = edges.filter(e => e.sourceId === id || e.targetId === id);
              return {
                nodeId: n.id,
                oldName: n.name, newName: null,
                oldType: n.type, newType: null,
                oldSummary: n.summary, newSummary: null,
                oldSummaryHtml: n.summaryHtml, newSummaryHtml: null,
                oldConcept: n.concept, newConcept: null,
                oldDetail: n.detail, newDetail: null,
                oldTags: n.tags, newTags: null,
                oldX: n.x, oldY: n.y,
                oldMobility: n.mobility, newMobility: n.mobility,
                oldWeight: n.weight, newWeight: n.weight,
                oldRefx: n.refx, oldRefy: n.refy, oldRefStrength: n.refStrength,
                oldEdges: relatedEdges,
              };
            }).filter(Boolean);
            if (affected.length === 0) return;
            const targetSet = new Set(targetIds);
            const projectionId = useStore.getState().currentProjectionId;
            // 通过执行器串行化：先调后端，确认成功后再入栈+更新前端状态
            enqueue({
              id: 'delete',
              execute: () => fetch('/api/nodes/batch/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ nodeIds: targetIds, projectionId }),
              }),
              onSuccess: () => {
                const action = pushSnapshot('delete', { affected, layoutEffect: 'topology', forceAlpha: 0.3 });
                const remainingNodes = useStore.getState().nodes.filter(n => !targetSet.has(n.id));
                const remainingEdges = useStore.getState().edges.filter(e => !targetSet.has(e.sourceId) && !targetSet.has(e.targetId));
                setNodes(remainingNodes);
                setEdges(remainingEdges);
                targetIds.forEach(id => clearNodeRenderCache(id));
                clearSelection();
                return action;
              },
              onError: (err) => {
                console.error('[delete] failed:', err);
              },
            });
          }}
          onEditEdge={(edgeId) => setEdgeEdit({ edgeId, screenPos: contextMenu.screenPos })}
          onDeleteEdge={(edgeId) => deleteEdgeAction({ edgeId, projectionId: useStore.getState().currentProjectionId })}
        />
      )}
      <Sidebar simRef={simRef} />
      {quickCreate && (
        <QuickCreate
          screenPos={quickCreate.screenPos}
          worldPos={quickCreate.worldPos}
          edgeSourceId={quickCreate.edgeSourceId ?? null}
          onClose={() => setQuickCreate(null)}
        />
      )}
      <EditModal />
      {edgeEdit && <EdgeEditModal edgeId={edgeEdit.edgeId} screenPos={edgeEdit.screenPos} onClose={() => setEdgeEdit(null)} />}
      <FloatingToolbar />
      <TrashView />
      <UndoHistoryIndicator />
    </div>
  );
}

function UndoHistoryIndicator() {
  const undoCount = useStore(s => s.undoStack.length);
  const redoCount = useStore(s => s.redoStack.length);
  const clearUndoStack = useStore(s => s.clearUndoStack);
  const clearRedoStack = useStore(s => s.clearRedoStack);
  const _showConfirmDialog = useStore(s => s._showConfirmDialog);
  const [expanded, setExpanded] = useState(false);

  if (undoCount === 0 && redoCount === 0) return null;

  return (
    <div
      style={{
        position: 'fixed', bottom: 16, left: 16, zIndex: 200,
        fontFamily: 'system-ui, sans-serif',
      }}
      onMouseEnter={() => setExpanded(true)}
      onMouseLeave={() => setExpanded(false)}
    >
      <div style={{
        background: '#13132aee', border: '1px solid #ffffff18', borderRadius: 8,
        padding: expanded ? '10px 14px' : '6px 10px',
        display: 'flex', alignItems: 'center', gap: expanded ? 16 : 8,
        transition: 'all 0.2s', cursor: 'default',
        boxShadow: '0 2px 12px rgba(0,0,0,0.3)',
      }}>
        {/* Undo 栈 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ color: '#7070a0', fontSize: 12 }}>
            ↩ {undoCount}
          </span>
          {expanded && undoCount > 0 && (
            <button
              onClick={async () => {
                const sure = await _showConfirmDialog(
                  'Clear Undo History',
                  `确认清空全部 ${undoCount} 条撤销记录？此操作不可逆，清空后无法撤销。`
                );
                if (sure) clearUndoStack();
              }}
              style={{
                background: 'none', border: '1px solid #f38ba844', borderRadius: 4,
                color: '#f38ba8', fontSize: 11, padding: '2px 6px', cursor: 'pointer',
                transition: 'all 0.15s',
              }}
              onMouseEnter={e => { e.currentTarget.style.background = '#f38ba818'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
            >
              清空
            </button>
          )}
        </div>

        {/* Redo 栈 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ color: '#7070a0', fontSize: 12 }}>
            ↪ {redoCount}
          </span>
          {expanded && redoCount > 0 && (
            <button
              onClick={async () => {
                const sure = await _showConfirmDialog(
                  'Clear Redo History',
                  `确认清空全部 ${redoCount} 条重做记录？此操作不可逆，清空后无法重做。`
                );
                if (sure) clearRedoStack();
              }}
              style={{
                background: 'none', border: '1px solid #f38ba844', borderRadius: 4,
                color: '#f38ba8', fontSize: 11, padding: '2px 6px', cursor: 'pointer',
                transition: 'all 0.15s',
              }}
              onMouseEnter={e => { e.currentTarget.style.background = '#f38ba818'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
            >
              清空
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ── 环拖拽连边辅助函数 ──────────────────────────────────────────────────────

/** 命中检测：在 nodes 中查找离 (worldX, worldY) 最近的节点（排除 excludeId），阈值 25 世界坐标单位 */
function _findNodeAt(worldX, worldY, nodes, excludeId) {
  const threshold = 25;
  let closest = null;
  let closestDist = Infinity;
  for (const node of nodes) {
    if (node.id === excludeId) continue;
    const dx = worldX - node.x;
    const dy = worldY - node.y;
    const dist = dx * dx + dy * dy;
    if (dist < threshold * threshold && dist < closestDist) {
      closest = node;
      closestDist = dist;
    }
  }
  return closest;
}
