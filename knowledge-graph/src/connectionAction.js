import { useStore } from './store';
import { enqueue } from './executor';
import { validateSatelliteConstraints } from './layout/schematic';

function linkEdge(edge, nodes) {
  return {
    ...edge,
    source: nodes.find(node => node.id === edge.sourceId),
    target: nodes.find(node => node.id === edge.targetId),
  };
}

function presentNode(node) {
  return {
    ...node,
    phase: Math.random() * Math.PI * 2,
  };
}

/**
 * Commits one user connection gesture as one graph action. A gesture may only
 * create an edge, or may atomically create/summon its target instance and edge.
 * After transaction confirmation, this action owns its force convergence lifecycle.
 */
export async function createConnectionAction({ sourceId, target, projectionId }) {
  console.log('[PROBE-1] createConnectionAction called', { sourceId, kind: target?.kind });
  const state = useStore.getState();
  const actionProjectionId = projectionId ?? state.currentProjectionId;
  if (!sourceId || !target?.kind || !actionProjectionId) return Promise.resolve(false);

  // ── 卫星约束预检：新边是否会导致 ambiguous 布局 ──
  const relTypeMapping = state.resolvedProjectionSettings?.relTypeMapping ?? {};
  const defaultType = state.resolvedProjectionSettings?.defaultConnectionType ?? 'RELATES';
  const semantic = relTypeMapping[defaultType] ?? 'ignore';
  if (semantic === 'satellite' || semantic === 'satellite-reverse' || semantic === 'parent-child' || semantic === 'reverse') {
    // 模拟新边加入后的映射状态，检测违规
    const targetNodeId = target.kind === 'existing' ? target.nodeId : null;
    if (targetNodeId) {
      const simulatedEdges = [...state.edges, { sourceId, targetId: targetNodeId, type: defaultType }];
      const nameResolver = (id) => state.nodes.find(n => n.id === id)?.name ?? id;
      const warnings = validateSatelliteConstraints(simulatedEdges, relTypeMapping, nameResolver);
      if (warnings.length > 0) {
        const confirmed = await state._showConfirmDialog(
          '布局约束警告',
          `此连接（类型 ${defaultType}）将导致 ambiguous 布局结果：\n\n${warnings.join('\n')}\n\n布局引擎将 best-effort 处理。仍要创建？`
        );
        if (!confirmed) return false;
      }
    }
  }

  // Capture before the server-confirmed graph mutation. For create/summon this
  // deliberately excludes the target instance, which is what connection undo restores.
  const forceUndoState = state._captureForceFullState();
  const alpha = window.__forceAlpha ?? 0;

  return new Promise((resolve, reject) => {
    enqueue({
      id: 'connection',
      execute: () => fetch('/api/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId, target, projectionId: actionProjectionId }),
      }),
      onSuccess: (result) => {
        console.log('[PROBE-3] connection onSuccess entry, created=', result?.created);
        if (!result?.created || !result.edge) {
          resolve(false);
          return;
        }

        const current = useStore.getState();
        let nextNodes = current.nodes;
        if (result.targetNode && !nextNodes.some(node => node.id === result.targetNode.id)) {
          nextNodes = [...nextNodes, presentNode(result.targetNode)];
          current.setNodes(nextNodes);
        }

        const linkedEdge = linkEdge(result.edge, nextNodes);
        const nextEdges = current.edges.some(edge => edge.id === linkedEdge.id)
          ? current.edges
          : [...current.edges, linkedEdge];
        if (nextEdges !== current.edges) current.setEdges(nextEdges);

        // ── 卫星默认 weight：节点第一次被声明为卫星时应用 satelliteWeight ──
        // state.edges 是连接创建前的边集，据此判断该节点此前是否已是卫星。
        // 新建节点（create）的 weight 已由服务端按 satelliteWeight 设置，此处 oldWeight==newWeight 自动跳过。
        let satelliteWeightChange = null;
        const edgeSemantic = relTypeMapping[result.edge.type] ?? 'ignore';
        if (edgeSemantic === 'satellite' || edgeSemantic === 'satellite-reverse') {
          const satelliteNodeId = edgeSemantic === 'satellite-reverse'
            ? result.edge.sourceId
            : result.edge.targetId;
          const wasSatellite = state.edges.some(e => {
            const s = relTypeMapping[e.type] ?? 'ignore';
            if (s !== 'satellite' && s !== 'satellite-reverse') return false;
            const childId = s === 'satellite-reverse' ? e.sourceId : e.targetId;
            return childId === satelliteNodeId;
          });
          if (!wasSatellite) {
            const satelliteWeight = state.resolvedProjectionSettings?.satelliteWeight ?? 0.3;
            const satNode = nextNodes.find(n => n.id === satelliteNodeId);
            const oldWeight = satNode?.weight ?? 0.6;
            if (satNode && Math.abs(oldWeight - satelliteWeight) > 1e-6) {
              satNode.weight = satelliteWeight;
              satelliteWeightChange = { nodeId: satelliteNodeId, oldWeight, newWeight: satelliteWeight };
              current.setNodes([...nextNodes]);
              fetch(`/api/nodes/${satelliteNodeId}/layout`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ weight: satelliteWeight, projectionId: actionProjectionId }),
              });
            }
          }
        }

        const action = current.pushSnapshot('connection', {
          forceUndoState,
          alpha,
          layoutEffect: 'topology',
          forceAlpha: 0.3,
          connection: {
            edge: result.edge,
            target: result.target,
            ...(satelliteWeightChange ? { satelliteWeightChange } : {}),
          },
        });
        console.log('[PROBE-4] connection onSuccess returning action, layoutEffect=', action?.layoutEffect);
        resolve(true);
        return action;
      },
      onError: (error) => {
        console.error('[connection] create failed:', error);
        reject(error);
      },
    });
  });
}
