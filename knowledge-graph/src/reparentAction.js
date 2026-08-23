import { useStore } from './store';
import { enqueue } from './executor';

/**
 * Hierarchy reparent：将被拖节点的 parent 边从旧 parent 转移到新 parent。
 * 原子操作：后端在一个事务中删旧边、建新边。
 * 成功后入栈 reparent action（layoutEffect: 'topology'），
 * executor 自动触发 recomputeSchematicLayout。
 *
 * @param {{ nodeId: string, newParentId: string, oldEdgeId: string|null, projectionId: string }} params
 */
export function createReparentAction({ nodeId, newParentId, oldEdgeId, projectionId }) {
  const state = useStore.getState();
  const actionProjectionId = projectionId ?? state.currentProjectionId;
  if (!nodeId || !newParentId || !actionProjectionId) return Promise.resolve(false);

  return new Promise((resolve, reject) => {
    enqueue({
      id: 'reparent',
      execute: () => fetch('/api/edges/reparent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId, newParentId, oldEdgeId, projectionId: actionProjectionId }),
      }),
      onSuccess: (result) => {
        if (!result?.newEdge) {
          resolve(false);
          return;
        }

        const current = useStore.getState();

        // 更新前端边列表：移除旧边，加入新边
        let nextEdges = current.edges.filter(e => e.id !== (result.oldEdge?.id ?? '__none__'));
        const linkedNewEdge = {
          ...result.newEdge,
          source: current.nodes.find(n => n.id === result.newEdge.sourceId),
          target: current.nodes.find(n => n.id === result.newEdge.targetId),
        };
        if (!nextEdges.some(e => e.id === result.newEdge.id)) {
          nextEdges = [...nextEdges, linkedNewEdge];
        }
        current.setEdges(nextEdges);

        const action = current.pushSnapshot('reparent', {
          layoutEffect: 'topology',
          affected: [{
            nodeId,
            oldParentId: result.oldParentId ?? null,
            newParentId: result.newParentId,
            oldEdge: result.oldEdge ?? null,
            newEdge: result.newEdge,
          }],
          startPending: false,
        });

        resolve(true);
        return action;
      },
      onError: (error) => {
        console.error('[reparent] failed:', error);
        reject(error);
      },
    });
  });
}