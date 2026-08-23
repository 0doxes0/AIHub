// useForceWorker.js
import { useEffect, useRef, useCallback } from 'react';
import { useStore } from './store';
import { FORCE_SIM } from './config';
import { saveProjectionConverged, saveStacks } from './persistence';
import { enqueue } from './executor';
import { performanceProfiler } from './performanceProfiler';

export function useForceWorker() {
  const workerRef = useRef(null);
  const draggingNodeIdsRef = useRef(new Set());
  const pendingDragNodesRef = useRef(null);
  const dragFlushTimerRef = useRef(null);
  const lastDragFlushAtRef = useRef(0);
  const setNodes = useStore(s => s.setNodes);

  useEffect(() => {
    const worker = new Worker(
      new URL('./workers/force.worker.js', import.meta.url),
      { type: 'module' }
    );
    workerRef.current = worker;

    // 立即挂载到window，确保数据加载useEffect能访问
    window.__forceActions = { init, restart, updateNodes, updateDragNodes, updateEdges, setDragging, stop, updateParams };
    window.__forceAlpha = 0;

    // onmessage 轻量化：只存最新 snapshot，不做任何重操作。
    // Worker 高频生产 snapshot，主线程消费慢导致队列积压。
    // 每条消息只更新 pendingSnapshot（O(1)），队列瞬间消化。
    // rAF 回调中取最新 snapshot 做一次完整的坐标合并 + setNodes。
    let pendingSnapshot = null;
    let rafScheduled = false;

    // 已知：Edge 浏览器在拖动期间可能将 Worker 消息调度优先级降低，
    // 导致 onmessage 间隔尖峰达数秒（Chrome 无此问题）。此为浏览器行为差异。
    const applySnapshot = () => {
      rafScheduled = false;
      const snap = pendingSnapshot;
      pendingSnapshot = null;
      if (!snap) {
        return;
      }

      const { type, nodes: workerNodes, alpha, _ts: t1 } = snap;

      performanceProfiler.count('force.messages');
      performanceProfiler.count('force.nodeRecords', workerNodes.length);
      performanceProfiler.gauge('forceLastMessageNodes', workerNodes.length);
      window.__forceAlpha = type === 'converged' ? 0 : alpha;

      const storeNodes = useStore.getState().nodes;
      const mapToken = performanceProfiler.start('force.mainThread.coordMap');
      const coordMap = Object.fromEntries(workerNodes.map(n => [n.id, n]));
      performanceProfiler.end(mapToken);
      const mergeToken = performanceProfiler.start('force.mainThread.mergeCoords');
      storeNodes.forEach(n => {
        const c = coordMap[n.id];
        if (c && !draggingNodeIdsRef.current.has(n.id)) {
          n.x = c.x;
          n.y = c.y;
          n.vx = c.vx;
          n.vy = c.vy;
        }
      });
      performanceProfiler.end(mergeToken);
      const setNodesToken = performanceProfiler.start('force.mainThread.setNodes');
      setNodes([...storeNodes]);
      performanceProfiler.end(setNodesToken);

      if (type === 'converged') {
        const state = useStore.getState();
        // 非 force projection（如 schematic）不应保存力学收敛结果
        if (!state.resolvedProjectionInteraction?.usesForceSimulation) return;
        const newConverged = {
          ...state.projectionConverged,
          [state.currentProjectionId]: true,
        };
        useStore.setState({ projectionConverged: newConverged });
        saveProjectionConverged(newConverged);

        const currentCoords = state.nodes.map(n => ({
          id: n.id, x: n.x, y: n.y,
          weight: n.weight, mobility: n.mobility,
          refx: n.refx, refy: n.refy, refStrength: n.refStrength,
        }));
        // 空 projection 无坐标可保存，跳过 PATCH（避免服务端 400）
        if (currentCoords.length === 0) return;
        const projectionId = state.currentProjectionId;

        enqueue({
          id: 'force-converge',
          execute: () => fetch('/api/nodes/batch/layout', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nodes: currentCoords, projectionId }),
          }),
          onSuccess: () => {
            const st = useStore.getState();
            let idx = st.undoStack.length - 1;
            while (idx >= 0 && !st._FORCE_ACTION_TYPES.includes(st.undoStack[idx].type)) idx--;
            if (idx >= 0) {
              const action = st.undoStack[idx];
              const newUndo = [...st.undoStack];
              newUndo[idx] = {
                ...action,
                forceRedoState: currentCoords,
                forceSimUnsettled: false,
              };
              useStore.setState({ undoStack: newUndo });
              saveStacks(newUndo, st.redoStack);
            }
          },
          onError: () => {},
        });
      }
    };

    // Worker 高频推送 snapshot（~18ms/次），主线程 onmessage 内部只存最新 snapshot
    // 并调度 rAF 消费。坐标合并和 setNodes 移至 rAF 回调，避免 onmessage 积压。
    worker.onmessage = (e) => {
      const { type, nodes: workerNodes, alpha, _ts: t1 } = e.data;
      if (type === 'tick' || type === 'converged') {
        // 只存最新 snapshot，不做任何重操作。rAF 回调中统一消费。
        pendingSnapshot = { type, nodes: workerNodes, alpha, _ts: t1 };
        if (!rafScheduled) {
          rafScheduled = true;
          requestAnimationFrame(applySnapshot);
        }
      }
    };

    return () => {
      if (dragFlushTimerRef.current) clearTimeout(dragFlushTimerRef.current);
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  const init = useCallback((nodes, edges, centerX, centerY) => {
    workerRef.current?.postMessage({
      type: 'init',
      payload: {
        nodes: nodes.map(n => ({
          id: n.id, x: n.x, y: n.y,
          weight: n.weight, mobility: n.mobility,
          refx: n.refx, refy: n.refy, refStrength: n.refStrength,
        })),
        edges: edges.map(e => ({
          source: typeof e.source === 'object' ? e.source.id ?? e.source : e.sourceId ?? e.source,
          target: typeof e.target === 'object' ? e.target.id ?? e.target : e.targetId ?? e.target,
          weight: e.weight,
        })),
        params: {
          chargeStrength: useStore.getState().settings.chargeStrength ?? FORCE_SIM.CHARGE_STRENGTH,
          linkDistance: useStore.getState().settings.linkDistance ?? FORCE_SIM.LINK_DISTANCE,
          centerStrength: useStore.getState().settings.centerStrength ?? FORCE_SIM.CENTER_STRENGTH,
          alphaDecay: useStore.getState().settings.alphaDecay ?? FORCE_SIM.ALPHA_DECAY,
          convergenceAlpha: useStore.getState().settings.convergenceAlpha ?? FORCE_SIM.CONVERGENCE_ALPHA,
          forceTheta: useStore.getState().settings.forceTheta ?? 0.9,
          centerX,
          centerY,
        },
      },
    });
  }, []);

  const restart = useCallback((nodes, alpha = 0.3) => {
    workerRef.current?.postMessage({
      type: 'restart',
      payload: {
        nodes: nodes.map(n => ({
          id: n.id, x: n.x, y: n.y,
          fx: n.fx, fy: n.fy,
          mobility: n.mobility,
          refx: n.refx, refy: n.refy, refStrength: n.refStrength,
        })),
        alpha,
      },
    });
  }, []);

  const updateNodes = useCallback((nodes) => {
    workerRef.current?.postMessage({
      type: 'updateNodes',
      payload: {
        nodes: nodes.map(n => ({
          id: n.id, x: n.x, y: n.y,
          fx: n.fx, fy: n.fy,
        })),
      },
    });
  }, []);

  const flushDragNodes = useCallback(() => {
    dragFlushTimerRef.current = null;
    const nodes = pendingDragNodesRef.current;
    if (!nodes) return;
    pendingDragNodesRef.current = null;
    lastDragFlushAtRef.current = performance.now();
    workerRef.current?.postMessage({
      type: 'updateNodes',
      payload: {
        nodes: nodes.map(n => ({ id: n.id, x: n.x, y: n.y, fx: n.fx, fy: n.fy })),
      },
    });
  }, []);

  const updateDragNodes = useCallback((nodes) => {
    // 鼠标中间位置可被最新位置取代；Worker只需知道当前拖动目标。
    pendingDragNodesRef.current = nodes;
    const remaining = FORCE_SIM.DRAG_INPUT_INTERVAL_MS - (performance.now() - lastDragFlushAtRef.current);
    if (remaining <= 0) {
      if (dragFlushTimerRef.current) clearTimeout(dragFlushTimerRef.current);
      flushDragNodes();
    } else if (!dragFlushTimerRef.current) {
      dragFlushTimerRef.current = setTimeout(flushDragNodes, remaining);
    }
  }, [flushDragNodes]);

  const updateEdges = useCallback((edges) => {
    workerRef.current?.postMessage({
      type: 'updateEdges',
      payload: {
        edges: edges.map(e => ({
          source: typeof e.source === 'object' ? e.source.id ?? e.source : e.sourceId ?? e.source,
          target: typeof e.target === 'object' ? e.target.id ?? e.target : e.targetId ?? e.target,
          weight: e.weight,
        })),
      },
    });
  }, []);

  const setDragging = useCallback((nodeIds) => {
    draggingNodeIdsRef.current = new Set(nodeIds || []);
    workerRef.current?.postMessage({
      type: 'setDragging',
      payload: { nodeIds },
    });
  }, []);

  const stop = useCallback(() => {
    workerRef.current?.postMessage({ type: 'stop' });
  }, []);

  const updateParams = useCallback((customParams) => {
    // Projection force params 只覆盖对应字段；forceTheta 是应用级设置，必须保留当前全局值。
    const s = { ...useStore.getState().settings, ...customParams };
    workerRef.current?.postMessage({
      type: 'updateParams',
      payload: {
        chargeStrength: s.chargeStrength ?? FORCE_SIM.CHARGE_STRENGTH,
        linkDistance: s.linkDistance ?? FORCE_SIM.LINK_DISTANCE,
        centerStrength: s.centerStrength ?? FORCE_SIM.CENTER_STRENGTH,
        alphaDecay: s.alphaDecay ?? FORCE_SIM.ALPHA_DECAY,
        convergenceAlpha: s.convergenceAlpha ?? FORCE_SIM.CONVERGENCE_ALPHA,
        forceTheta: s.forceTheta ?? 0.9,
      },
    });
  }, []);

  useEffect(() => {
    let prev = { chargeStrength: null, linkDistance: null, centerStrength: null, alphaDecay: null, convergenceAlpha: null, forceTheta: null };
    const unsub = useStore.subscribe((state) => {
      const s = state.settings;
      if (s.chargeStrength !== prev.chargeStrength || s.linkDistance !== prev.linkDistance ||
           s.centerStrength !== prev.centerStrength || s.alphaDecay !== prev.alphaDecay ||
           s.convergenceAlpha !== prev.convergenceAlpha || s.forceTheta !== prev.forceTheta) {
        prev = { chargeStrength: s.chargeStrength, linkDistance: s.linkDistance, centerStrength: s.centerStrength, alphaDecay: s.alphaDecay, convergenceAlpha: s.convergenceAlpha, forceTheta: s.forceTheta };
        workerRef.current?.postMessage({ type: 'updateParams', payload: { ...prev } });
      }
    });
    return unsub;
  }, []);

  // ── 响应式生命周期 ──────────────────────────────────────────────────────────
  // usesForceSimulation 从 true→false 时自动停止 worker。
  // 所有 projection 切换路径（switch、delete fallback、undo/redo）都会更新
  // resolvedProjectionInteraction，因此无需在各路径手动调用 stop()。
  useEffect(() => {
    let prevUsesForce = useStore.getState().resolvedProjectionInteraction.usesForceSimulation;
    const unsub = useStore.subscribe((state) => {
      const usesForce = state.resolvedProjectionInteraction.usesForceSimulation;
      if (prevUsesForce && !usesForce) {
        workerRef.current?.postMessage({ type: 'stop' });
      }
      prevUsesForce = usesForce;
    });
    return unsub;
  }, []);

  return { init, restart, updateNodes, updateDragNodes, updateEdges, setDragging, stop, updateParams, workerRef };
}
