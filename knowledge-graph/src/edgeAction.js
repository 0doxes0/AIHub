import { useStore } from './store';
import { enqueue } from './executor';

function refreshTopology() {
  const state = useStore.getState();
  const interaction = state.resolvedProjectionInteraction;
  if (interaction.usesForceSimulation) {
    window.__forceActions?.init(state.nodes, state.edges, window.innerWidth / 2, window.innerHeight / 2);
    window.__forceActions?.restart(state.nodes, 0.3);
  } else if (interaction.recomputesLayoutAfterTopologyChange) {
    state.recomputeSchematicLayout();
  }
}

export function updateEdgeAction({ edgeId, patch, projectionId }) {
  const state = useStore.getState();
  const previousEdge = state.edges.find(edge => edge.id === edgeId);
  if (!previousEdge || !projectionId) return Promise.resolve(false);

  return new Promise((resolve, reject) => {
    enqueue({
      id: 'edge-edit',
      execute: () => fetch(`/api/edges/${encodeURIComponent(edgeId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...patch, projectionId }),
      }),
      onSuccess: (updatedEdge) => {
        const current = useStore.getState();
        current.setEdges(current.edges.map(edge => edge.id === edgeId ? { ...edge, ...updatedEdge } : edge));

        // ── 卫星默认 weight：边类型变更为 satellite 时应用 satelliteWeight ──
        // 与 connectionAction.js 同源逻辑：节点首次成为卫星时赋予 satelliteWeight。
        let satelliteWeightChange = null;
        if ('type' in patch && patch.type !== previousEdge.type) {
          const relTypeMapping = current.resolvedProjectionSettings?.relTypeMapping ?? {};
          const oldSemantic = relTypeMapping[previousEdge.type] ?? 'ignore';
          const newSemantic = relTypeMapping[patch.type] ?? 'ignore';
          const oldIsSatellite = oldSemantic === 'satellite' || oldSemantic === 'satellite-reverse';
          const newIsSatellite = newSemantic === 'satellite' || newSemantic === 'satellite-reverse';

          if (!oldIsSatellite && newIsSatellite) {
            const satelliteNodeId = newSemantic === 'satellite-reverse'
              ? previousEdge.sourceId
              : previousEdge.targetId;
            // 排除当前边后，检查该节点是否已通过其他边成为卫星
            const wasSatellite = state.edges.some(e => {
              if (e.id === edgeId) return false;
              const s = relTypeMapping[e.type] ?? 'ignore';
              if (s !== 'satellite' && s !== 'satellite-reverse') return false;
              const childId = s === 'satellite-reverse' ? e.sourceId : e.targetId;
              return childId === satelliteNodeId;
            });
            if (!wasSatellite) {
              const satelliteWeight = current.resolvedProjectionSettings?.satelliteWeight ?? 0.3;
              const satNode = current.nodes.find(n => n.id === satelliteNodeId);
              const oldWeight = satNode?.weight ?? 0.6;
              if (satNode && Math.abs(oldWeight - satelliteWeight) > 1e-6) {
                satNode.weight = satelliteWeight;
                satelliteWeightChange = { nodeId: satelliteNodeId, oldWeight, newWeight: satelliteWeight };
                current.setNodes([...current.nodes]);
                fetch(`/api/nodes/${satelliteNodeId}/layout`, {
                  method: 'PATCH',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ weight: satelliteWeight, projectionId }),
                });
              }
            }
          }
        }

        current.pushSnapshot('edge-edit', {
          affected: [{ previousEdge: { ...previousEdge }, nextEdge: { ...previousEdge, ...updatedEdge } }],
          startPending: false,
          ...(satelliteWeightChange ? { satelliteWeightChange } : {}),
        });
        if ('weight' in patch || 'type' in patch) refreshTopology();
        resolve(true);
      },
      onError: (error) => {
        console.error('[edge-edit] failed:', error);
        reject(error);
      },
    });
  });
}

export function deleteEdgeAction({ edgeId, projectionId }) {
  const state = useStore.getState();
  const edge = state.edges.find(candidate => candidate.id === edgeId);
  if (!edge || !projectionId) return Promise.resolve(false);

  return new Promise((resolve, reject) => {
    enqueue({
      id: 'edge-delete',
      execute: () => fetch(`/api/edges/${encodeURIComponent(edgeId)}?projectionId=${encodeURIComponent(projectionId)}`, { method: 'DELETE' }),
      onSuccess: () => {
        const current = useStore.getState();
        current.setEdges(current.edges.filter(candidate => candidate.id !== edgeId));
        current.pushSnapshot('edge-delete', { affected: [{ edge: { ...edge } }], startPending: false });
        refreshTopology();
        resolve(true);
      },
      onError: (error) => {
        console.error('[edge-delete] failed:', error);
        reject(error);
      },
    });
  });
}
