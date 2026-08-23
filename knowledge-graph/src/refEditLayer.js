import * as d3 from 'd3';
import { useStore } from './store';
import { enqueue } from './executor';

const LAYER_ID = 'ref-edit-layer';

let _dragging = false;
let _justDropped = false;
let _dragOffset = { dx: 0, dy: 0 };
let _pendingRefPoint = null; // { nodeId, oldRefx, oldRefy } — PATCH 成功前暂存 undo 基准

export function wasJustDropped() { return _justDropped; }

export function initRefEditLayer(svgEl, zoomRef, simRef) {
  const onMouseMove = (e) => {
    if (!_dragging) return;
    const { refEditNodeId, nodes, resolvedProjectionInteraction } = useStore.getState();
    if (!resolvedProjectionInteraction.canEditManualLayout) return;
    if (!refEditNodeId) return;
    const node = nodes.find(n => n.id === refEditNodeId);
    if (!node) return;
    const { k, x, y } = zoomRef.current ?? { k: 1, x: 0, y: 0 };
    const sx = e.clientX - _dragOffset.dx;
    const sy = e.clientY - _dragOffset.dy;
    node.refx = (sx - x) / k;
    node.refy = (sy - y) / k;
    window.__forceActions?.restart(useStore.getState().nodes, 0.15);
  };

  const onMouseUp = () => {
    if (!_dragging) return;
    _dragging = false;
    _justDropped = true;
    setTimeout(() => { _justDropped = false; }, 0);
    const { refEditNodeId, nodes, resolvedProjectionInteraction } = useStore.getState();
    if (!resolvedProjectionInteraction.canEditManualLayout) return;
    if (!refEditNodeId) return;
    const node = nodes.find(n => n.id === refEditNodeId);
    if (!node) return;
    const snapshot = _pendingRefPoint;
    _pendingRefPoint = null;
    if (!snapshot) return;
    const newRefx = node.refx;
    const newRefy = node.refy;
    const projectionId = useStore.getState().currentProjectionId;
    const affected = [{
      nodeId: snapshot.nodeId,
      oldRefx: snapshot.oldRefx, newRefx,
      oldRefy: snapshot.oldRefy, newRefy,
    }];
    enqueue({
      id: 'setRefPoint',
      execute: () => fetch(`/api/nodes/${node.id}/layout`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refx: newRefx, refy: newRefy, projectionId }),
      }),
      onSuccess: () => {
        const action = useStore.getState().pushSnapshot('setRefPoint', { affected, alpha: window.__forceAlpha ?? 0, layoutEffect: 'manual-geometry', forceAlpha: 0.15 });
        return action;
      },
      onError: (err) => {
        console.error('[setRefPoint] PATCH failed:', err);
        // 回滚 ref 点到操作前的值
        const n = useStore.getState().nodes.find(n => n.id === snapshot.nodeId);
        if (n) {
          n.refx = snapshot.oldRefx;
          n.refy = snapshot.oldRefy;
        }
        window.__forceActions?.restart(useStore.getState().nodes, 0.15);
      },
    });
    useStore.setState({});
  };

  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);

  return () => {
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
  };
}

export function tickRefEditLayer(g, zoomRef) {
  const { refEditNodeId, nodes, resolvedProjectionInteraction } = useStore.getState();

  let layer = g.select(`#${LAYER_ID}`);

  if (!resolvedProjectionInteraction.canEditManualLayout || !refEditNodeId) {
    if (!resolvedProjectionInteraction.canEditManualLayout && refEditNodeId) {
      useStore.getState().setRefEditNode(null);
    }
    layer.style('display', 'none');
    return;
  }

  const node = nodes.find(n => n.id === refEditNodeId);
  if (!node) {
    layer.style('display', 'none');
    return;
  }

  if (layer.empty()) {
    layer = g.append('g').attr('id', LAYER_ID);
    layer.append('line').attr('class', 'refedit-line');
    layer.append('circle').attr('class', 'refedit-node-dot');
    layer.append('circle').attr('class', 'refedit-target-outer');
    layer.append('circle').attr('class', 'refedit-target-mid');
    layer.append('circle').attr('class', 'refedit-target-inner');
    layer.append('circle').attr('class', 'refedit-target-center');
    layer.append('circle').attr('class', 'refedit-target-hit')
      .attr('fill', 'transparent')
      .attr('stroke', 'none')
      .attr('r', 20)
      .style('cursor', 'grab')
      .on('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        // 捕获拖拽前 ref 点坐标作为 undo 基准（不入栈），PATCH 成功后再 pushSnapshot
        const { refEditNodeId, nodes, resolvedProjectionInteraction } = useStore.getState();
        if (!resolvedProjectionInteraction.canEditManualLayout) return;
        const currentNode = nodes.find(n => n.id === refEditNodeId);
        if (!currentNode) return;
        _pendingRefPoint = {
          nodeId: refEditNodeId,
          oldRefx: currentNode.refx ?? currentNode.x + 150,
          oldRefy: currentNode.refy ?? currentNode.y,
        };
        _dragging = true;
        const { k, x, y } = zoomRef.current ?? { k: 1, x: 0, y: 0 };
        const refsx = (currentNode.refx ?? currentNode.x + 150) * k + x;
        const refsy = (currentNode.refy ?? currentNode.y) * k + y;
        _dragOffset = { dx: e.clientX - refsx, dy: e.clientY - refsy };
      });
    layer.append('text').attr('class', 'refedit-dist-label');
  }

  layer.style('display', null);

  const nx = node.x;
  const ny = node.y;
  const rx = node.refx ?? node.x + 150;
  const ry = node.refy ?? node.y;

  const dx = rx - nx;
  const dy = ry - ny;
  const len = Math.sqrt(dx * dx + dy * dy);

  layer.select('.refedit-line')
    .attr('x1', nx).attr('y1', ny)
    .attr('x2', rx).attr('y2', ry)
    .attr('stroke', '#ffffff')
    .attr('stroke-width', 1.5 / (zoomRef.current?.k ?? 1))
    .attr('stroke-dasharray', `${6 / (zoomRef.current?.k ?? 1)} ${4 / (zoomRef.current?.k ?? 1)}`)
    .attr('opacity', 0.7);

  layer.select('.refedit-node-dot')
    .attr('cx', nx).attr('cy', ny)
    .attr('r', 5 / (zoomRef.current?.k ?? 1))
    .attr('fill', 'none')
    .attr('stroke', '#a78bfa')
    .attr('stroke-width', 1.5 / (zoomRef.current?.k ?? 1))
    .attr('opacity', 0.8);

  const rs = 8 / (zoomRef.current?.k ?? 1);
  layer.select('.refedit-target-outer')
    .attr('cx', rx).attr('cy', ry).attr('r', rs * 1.8)
    .attr('fill', 'none').attr('stroke', '#fbbf24')
    .attr('stroke-width', 1 / (zoomRef.current?.k ?? 1)).attr('opacity', 0.4);
  layer.select('.refedit-target-mid')
    .attr('cx', rx).attr('cy', ry).attr('r', rs)
    .attr('fill', 'none').attr('stroke', '#fbbf24')
    .attr('stroke-width', 1.2 / (zoomRef.current?.k ?? 1)).attr('opacity', 0.7);
  layer.select('.refedit-target-inner')
    .attr('cx', rx).attr('cy', ry).attr('r', rs * 0.5)
    .attr('fill', 'none').attr('stroke', '#fbbf24')
    .attr('stroke-width', 1.5 / (zoomRef.current?.k ?? 1)).attr('opacity', 0.9);
  layer.select('.refedit-target-center')
    .attr('cx', rx).attr('cy', ry).attr('r', 2 / (zoomRef.current?.k ?? 1))
    .attr('fill', '#fbbf24');
  layer.select('.refedit-target-hit')
    .attr('cx', rx).attr('cy', ry)
    .attr('r', 20 / (zoomRef.current?.k ?? 1));

  if (len > 40) {
    layer.select('.refedit-dist-label')
      .style('display', null)
      .attr('x', (nx + rx) / 2)
      .attr('y', (ny + ry) / 2 - 8 / (zoomRef.current?.k ?? 1))
      .attr('fill', '#ffffff88')
      .attr('font-size', 10 / (zoomRef.current?.k ?? 1))
      .attr('font-family', 'monospace')
      .attr('text-anchor', 'middle')
      .text(`${Math.round(len)} u`);
  } else {
    layer.select('.refedit-dist-label').style('display', 'none');
  }
}
