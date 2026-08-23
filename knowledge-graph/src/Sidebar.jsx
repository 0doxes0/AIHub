// src/Sidebar.jsx
import { useEffect, useRef, useState, useCallback } from 'react';
import { useStore } from './store';
import { enqueue } from './executor';
import { getTypeColor } from './renderer/lodRenderer';
import { getSiblingGroup } from './layout/schematic';
import AutocompleteInput from './AutocompleteInput';

const SIDEBAR_W = 280;

const MOBILITY_OPTIONS = [
  { value: 'adaptive', label: 'Adaptive', desc: '力学自由布局' },
  { value: 'preference', label: 'Preference', desc: '软参考引力点' },
  { value: 'fixed', label: 'Fixed', desc: '锁定位置' },
];

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function nodeColor(node) { return getTypeColor(node?.type); }
function commonValue(arr, getter) {
  if (!arr.length) return null;
  const first = getter(arr[0]);
  return arr.every(n => getter(n) === first) ? first : null;
}

export default function Sidebar({ simRef }) {
  const mode = useStore(s => s.mode);
  const focusNodeId = useStore(s => s.focusNodeId);
  const selectedNodeIds = useStore(s => s.selectedNodeIds);
  const nodes = useStore(s => s.nodes);
  useStore(s => s.typeColors); // 订阅 type 颜色变化以触发重渲染
  const exitFocus = useStore(s => s.exitFocus);
  const clearSelection = useStore(s => s.clearSelection);
  const canEditManualLayout = useStore(s => s.resolvedProjectionInteraction.canEditManualLayout);
  const canDragToReparent = useStore(s => s.resolvedProjectionInteraction.canDragToReparent);

  const open = selectedNodeIds.size > 0 && mode !== 'focus';
  const [mounted, setMounted] = useState(false);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      requestAnimationFrame(() => requestAnimationFrame(() => setVisible(true)));
    } else {
      setVisible(false);
      const t = setTimeout(() => setMounted(false), 300);
      return () => clearTimeout(t);
    }
  }, [open]);

  // 当前操作的节点集合
  const selectedNodes = (() => {
    if (mode === 'focus' && focusNodeId) {
      const fn = nodes.find(n => n.id === focusNodeId);
      return fn ? [fn] : [];
    }
    return nodes.filter(n => selectedNodeIds.has(n.id));
  })();

  const isMulti = selectedNodes.length > 1;
  const primary = selectedNodes[0] ?? null;

  // 本地编辑状态，切换选区时重置
  const selKey = mode === 'focus' ? focusNodeId : [...selectedNodeIds].sort().join(',');
  const [localWeight, setLocalWeight] = useState(null);
  const [localMobility, setLocalMobility] = useState(null);
  const [localRefStrength, setLocalRefStrength] = useState(null);
  const [saving, setSaving] = useState(false);
  const saveTimer = useRef(null);

  const undoRedoVersion = useStore(s => s.undoRedoVersion);
  useEffect(() => {
    if (!selectedNodes.length) return;
    setLocalWeight(commonValue(selectedNodes, n => n.weight ?? 0.6));
    setLocalMobility(commonValue(selectedNodes, n => n.mobility ?? 'adaptive'));
    setLocalRefStrength(commonValue(selectedNodes, n => n.refStrength ?? 0.3));
  }, [selKey, undoRedoVersion]);

  // setWeight 改造：mousedown 时捕获 oldWeight 到临时变量（不入栈），
  // mouseup 时通过 executor 先 PATCH 后端，确认成功后再 pushSnapshot。
  const weightSnapshotRef = useRef(null);
  // setRefStrength 同理
  const refStrengthSnapshotRef = useRef(null);

  if (!mounted || !primary) return null;

  const accent = isMulti ? '#7b8cff' : nodeColor(primary);
  const displayWeight = localWeight ?? 0.6;
  const displayMobility = localMobility ?? 'adaptive';
  const displayRefStrength = localRefStrength ?? 0.3;

  function patch(nodeId, body) {
    return fetch(`/api/nodes/${nodeId}/layout`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, projectionId: useStore.getState().currentProjectionId }),
    });
  }

  function saveAll(body) {
    setSaving(true);
    Promise.all(selectedNodes.map(n => patch(n.id, body))).finally(() => setSaving(false));
  }

  function handleWeightChange(raw) {
    const v = clamp(parseFloat(raw), 0, 2.0);
    setLocalWeight(v);
    selectedNodes.forEach(n => { n.weight = v; });
  }
  function handleWeightCommit(raw) {
    const v = clamp(parseFloat(raw), 0, 2.0);
    selectedNodes.forEach(n => { n.weight = v; });
    const snapshot = weightSnapshotRef.current;
    if (!snapshot) return;
    weightSnapshotRef.current = null;
    const affected = snapshot.oldWeights.map(({ nodeId, oldWeight }) => ({
      nodeId, oldWeight, newWeight: v,
    }));
    const projectionId = useStore.getState().currentProjectionId;
    enqueue({
      id: 'setWeight',
      execute: () => fetch('/api/nodes/batch/layout', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ affected, projectionId }),
      }),
      onSuccess: () => {
        useStore.getState().pushSnapshot('setWeight', { affected, startPending: false });
      },
      onError: (err) => {
        console.error('[setWeight] PATCH failed:', err);
        // 回滚 weight 到操作前的值
        snapshot.oldWeights.forEach(({ nodeId, oldWeight }) => {
          const n = useStore.getState().nodes.find(n => n.id === nodeId);
          if (n) n.weight = oldWeight;
        });
        setLocalWeight(snapshot.oldWeights[0]?.oldWeight ?? 0.6);
      },
    });
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => saveAll({ weight: v }), 400);
  }

  function handleMobilityChange(val) {
    if (!useStore.getState().resolvedProjectionInteraction.canEditManualLayout) return;
    // 如果 mobility 改为非 preference，清除选中节点的 ref 编辑状态
    if (val !== 'preference') {
      const st = useStore.getState();
      if (st.refEditNodeId && selectedNodes.some(n => n.id === st.refEditNodeId)) {
        st.setRefEditNode(null);
      }
    }
    const defaultRefStrength = useStore.getState().resolvedProjectionSettings?.defaultRefStrength ?? 0.3;
    // 捕获操作前状态作为 undo 基准（不入栈）
    const oldMobilities = selectedNodes.map(n => ({
      nodeId: n.id, oldMobility: n.mobility ?? 'adaptive',
    }));
    const affected = selectedNodes.map(n => {
      const entry = {
        nodeId: n.id, oldMobility: n.mobility ?? 'adaptive', newMobility: val,
      };
      // preference：ref 自动设为当前位置（出生点即引力 home）
      if (val === 'preference') {
        entry.oldRefx = n.refx ?? null;
        entry.oldRefy = n.refy ?? null;
        entry.newRefx = n.x;
        entry.newRefy = n.y;
        if (n.refStrength == null) {
          entry.oldRefStrength = null;
          entry.newRefStrength = defaultRefStrength;
        }
      }
      return entry;
    });
    const projectionId = useStore.getState().currentProjectionId;
    // 先乐观更新前端状态（用户立即看到变化）
    setLocalMobility(val);
    selectedNodes.forEach(n => {
      n.mobility = val;
      if (val === 'fixed') { n.fx = n.x; n.fy = n.y; }
      else { n.fx = null; n.fy = null; }
      // preference：ref 自动设为当前位置
      if (val === 'preference') {
        n.refx = n.x;
        n.refy = n.y;
        if (n.refStrength == null) n.refStrength = defaultRefStrength;
      }
    });
    if (val === 'preference') {
      setLocalRefStrength(commonValue(selectedNodes, n => n.refStrength ?? defaultRefStrength));
    }
    window.__forceActions?.restart(useStore.getState().nodes, 0.3);
    // 通过执行器串行化：先调后端，确认成功后再入栈
    enqueue({
      id: 'setMobility',
      execute: () => fetch('/api/nodes/batch/layout', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          affected: affected.map(a => {
            const patch = { nodeId: a.nodeId, mobility: a.newMobility };
            if ('newRefx' in a) { patch.refx = a.newRefx; patch.refy = a.newRefy; }
            if ('newRefStrength' in a) patch.refStrength = a.newRefStrength;
            return patch;
          }),
          projectionId,
        }),
      }),
      onSuccess: () => {
        const action = useStore.getState().pushSnapshot('setMobility', { affected, alpha: window.__forceAlpha ?? 0, layoutEffect: 'manual-geometry', forceAlpha: 0.3 });
        saveAll({ mobility: val });
        return action;
      },
      onError: (err) => {
        console.error('[setMobility] PATCH failed:', err);
        // 回滚 mobility 和 ref 到操作前的值
        affected.forEach(a => {
          const n = useStore.getState().nodes.find(n => n.id === a.nodeId);
          if (!n) return;
          n.mobility = a.oldMobility;
          if (a.oldMobility === 'fixed') { n.fx = n.x; n.fy = n.y; }
          else { n.fx = null; n.fy = null; }
          if ('oldRefx' in a) {
            n.refx = a.oldRefx;
            n.refy = a.oldRefy;
          }
          if ('oldRefStrength' in a) n.refStrength = a.oldRefStrength;
        });
        setLocalMobility(oldMobilities[0]?.oldMobility ?? 'adaptive');
        window.__forceActions?.restart(useStore.getState().nodes, 0.3);
      },
    });
  }

  function handleRefStrengthChange(raw) {
    if (!useStore.getState().resolvedProjectionInteraction.canEditManualLayout) return;
    const v = clamp(parseFloat(raw), 0.01, 1.0);
    setLocalRefStrength(v);
    selectedNodes.forEach(n => { n.refStrength = v; });
    window.__forceActions?.restart(useStore.getState().nodes, 0.15);
  }
  function handleRefStrengthCommit(raw) {
    if (!useStore.getState().resolvedProjectionInteraction.canEditManualLayout) return;
    const v = clamp(parseFloat(raw), 0.01, 1.0);
    selectedNodes.forEach(n => { n.refStrength = v; });
    const snapshot = refStrengthSnapshotRef.current;
    if (!snapshot) return;
    refStrengthSnapshotRef.current = null;
    const affected = snapshot.oldValues.map(({ nodeId, oldRefStrength }) => ({
      nodeId, oldRefStrength, newRefStrength: v,
    }));
    const projectionId = useStore.getState().currentProjectionId;
    enqueue({
      id: 'setRefStrength',
      execute: () => fetch('/api/nodes/batch/layout', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ affected, projectionId }),
      }),
      onSuccess: () => {
        const action = useStore.getState().pushSnapshot('setRefStrength', { affected, layoutEffect: 'manual-geometry', forceAlpha: 0.15 });
        return action;
      },
      onError: (err) => {
        console.error('[setRefStrength] PATCH failed:', err);
        snapshot.oldValues.forEach(({ nodeId, oldRefStrength }) => {
          const n = useStore.getState().nodes.find(n => n.id === nodeId);
          if (n) n.refStrength = oldRefStrength;
        });
        setLocalRefStrength(snapshot.oldValues[0]?.oldRefStrength ?? 0.3);
        window.__forceActions?.restart(useStore.getState().nodes, 0.3);
      },
    });
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => saveAll({ refStrength: v }), 400);
    window.__forceActions?.restart(useStore.getState().nodes, 0.3);
  }

  function handleClose() {
    if (mode === 'focus') exitFocus();
    else clearSelection();
  }

  return (
    <div style={{
      position: 'fixed', top: 0, right: 0,
      width: SIDEBAR_W, height: '100vh', zIndex: 100,
      pointerEvents: 'auto',
      transform: visible ? 'translateX(0)' : `translateX(${SIDEBAR_W + 20}px)`,
      transition: 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)',
      display: 'flex', flexDirection: 'column',
      background: 'linear-gradient(160deg, var(--sidebar-bg-start, #13132a), var(--sidebar-bg-end, #0a0a1a))',
      borderLeft: `1px solid ${accent}30`,
      boxShadow: `-8px 0 48px ${accent}20`,
    }}>
      <div style={{ height: 2, background: `linear-gradient(90deg, transparent, ${accent}cc, transparent)` }} />

      {/* Header */}
      <div style={{ padding: '14px 14px 12px', display: 'flex', alignItems: 'flex-start', gap: 8, borderBottom: '1px solid #ffffff12' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          {isMulti ? (
            <div style={{ color: '#e0e0ff', fontSize: 14, fontWeight: 700, marginBottom: 4 }}>
              {selectedNodes.length} 个节点已选中
            </div>
          ) : (
            <>
              <div style={{ color: '#e8e8ff', fontSize: 15, fontWeight: 700, marginBottom: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {primary.name}
              </div>
              <span style={{ color: accent, fontSize: 12, fontWeight: 700, background: `${accent}18`, border: `1px solid ${accent}40`, borderRadius: 3, padding: '2px 7px', letterSpacing: '0.6px' }}>
                {(primary.type ?? 'NODE').toUpperCase()}
              </span>
            </>
          )}
        </div>
        <button onClick={handleClose} style={{ background: 'none', border: 'none', color: '#5a5a7a', cursor: 'pointer', fontSize: 16, padding: '2px 4px', flexShrink: 0, transition: 'color 0.15s' }}
          onMouseEnter={e => { e.currentTarget.style.color = '#e0e0ff'; }}
          onMouseLeave={e => { e.currentTarget.style.color = '#5a5a7a'; }}>✕</button>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '18px 14px', display: 'flex', flexDirection: 'column', gap: 22 }}>

        <BatchEditSection selectedNodes={selectedNodes} accent={accent} selKey={selKey} isMulti={isMulti} />

        <Section label="渲染权重" accent={accent}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
            <input type="range" min={0} max={2.0} step={0.01} value={displayWeight}
              onMouseDown={() => {
                weightSnapshotRef.current = {
                  oldWeights: selectedNodes.map(n => ({
                    nodeId: n.id, oldWeight: n.weight ?? 0.6,
                  })),
                };
              }}
              onChange={e => handleWeightChange(e.target.value)}
              onMouseUp={e => handleWeightCommit(e.target.value)}
              onTouchEnd={e => handleWeightCommit(e.target.value)}
              style={{ flex: 1, accentColor: accent, cursor: 'pointer' }} />
            <span style={{ color: accent, fontSize: 14, fontWeight: 700, width: 36, textAlign: 'right' }}>
              {displayWeight.toFixed(2)}
            </span>
          </div>
          {localWeight === null && isMulti && <Hint>各节点不一致</Hint>}
          <Hint>影响 LOD 切换阈值与 clip 优先级</Hint>
          {saving && <Hint color={accent}>saving…</Hint>}
        </Section>

        {canEditManualLayout && <Section label="移动特性" accent={accent}>
          {localMobility === null && isMulti && <Hint style={{ marginBottom: 8 }}>各节点不一致</Hint>}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {MOBILITY_OPTIONS.map(opt => {
              const active = displayMobility === opt.value;
              return (
                <button key={opt.value} onClick={() => handleMobilityChange(opt.value)} style={{
                  background: active ? `${accent}1a` : 'transparent',
                  border: `1px solid ${active ? accent + '55' : '#ffffff12'}`,
                  borderRadius: 5, padding: '9px 12px', cursor: 'pointer',
                  display: 'flex', alignItems: 'center', gap: 10,
                  transition: 'all 0.15s', textAlign: 'left',
                }}
                  onMouseEnter={e => { if (!active) e.currentTarget.style.borderColor = `${accent}33`; }}
                  onMouseLeave={e => { if (!active) e.currentTarget.style.borderColor = '#ffffff12'; }}>
                  <div style={{
                    width: 8, height: 8, borderRadius: '50%', flexShrink: 0,
                    background: active ? accent : '#1e1e38',
                    border: `1px solid ${active ? accent : '#3a3a60'}`,
                    boxShadow: active ? `0 0 7px ${accent}` : 'none',
                    transition: 'all 0.15s',
                  }} />
                  <div>
                    <div style={{ color: active ? '#e8e8ff' : '#9090c0', fontSize: 14, fontWeight: active ? 700 : 400 }}>{opt.label}</div>
                    <div style={{ color: '#44446a', fontSize: 12, marginTop: 2 }}>{opt.desc}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </Section>}

        {canEditManualLayout && displayMobility === 'preference' && !isMulti && (
          <Section label="参考引力点" accent={accent}>
            <RefEditButton nodeId={primary?.id} accent={accent} />
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4, marginTop: 10 }}>
              <span style={{ color: '#6868a0', fontSize: 13, flexShrink: 0 }}>引力强度</span>
              <input type="range" min={0.01} max={1.0} step={0.01} value={displayRefStrength}
                onMouseDown={() => {
                  refStrengthSnapshotRef.current = {
                    oldValues: selectedNodes.map(n => ({
                      nodeId: n.id, oldRefStrength: n.refStrength ?? 0.3,
                    })),
                  };
                }}
                onChange={e => handleRefStrengthChange(e.target.value)}
                onMouseUp={e => handleRefStrengthCommit(e.target.value)}
                onTouchEnd={e => handleRefStrengthCommit(e.target.value)}
                style={{ flex: 1, accentColor: accent, cursor: 'pointer' }} />
              <span style={{ color: accent, fontSize: 12, fontWeight: 700, width: 30, textAlign: 'right' }}>
                {displayRefStrength.toFixed(2)}
              </span>
            </div>
            <Hint>失去焦点或回车保存坐标</Hint>
          </Section>
        )}

        {!isMulti && (
          <Section label="当前位置" accent="#2a2a50">
            <div style={{ display: 'flex', gap: 8 }}>
              <CoordField label="X" value={primary.x != null ? Math.round(primary.x) : '—'} color="#7070a0" />
              <CoordField label="Y" value={primary.y != null ? Math.round(primary.y) : '—'} color="#7070a0" />
            </div>
          </Section>
        )}

        {!isMulti && canDragToReparent && primary && (
          <SiblingOrderSection nodeId={primary.id} accent={accent} />
        )}

      </div>

      <div style={{ padding: '10px 14px', borderTop: '1px solid #ffffff08', display: 'flex', alignItems: 'center', gap: 7 }}>
        <div style={{ width: 6, height: 6, borderRadius: '50%', background: mode === 'focus' ? '#a78bfa' : accent, boxShadow: `0 0 7px ${mode === 'focus' ? '#a78bfa' : accent}` }} />
        <span style={{ color: '#7070a0', fontSize: 13 }}>
          {mode === 'focus' ? 'FOCUS MODE' : isMulti ? `${selectedNodes.length} SELECTED` : 'SELECTED'}
        </span>
      </div>
    </div>
  );
}

function Section({ label, accent, children }) {
  return (
    <div>
      <div style={{ color: accent, fontSize: 12, fontWeight: 700, letterSpacing: '1.2px', textTransform: 'uppercase', marginBottom: 10, display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ flex: 1, height: 1, background: `${accent}25` }} />
        {label}
      </div>
      {children}
    </div>
  );
}

function Hint({ children, color }) {
  return <div style={{ color: color ?? '#6060a0', fontSize: 14, marginTop: 2 }}>{children}</div>;
}

function CoordField({ label, value, color }) {
  return (
    <div style={{ flex: 1, background: '#08081a', border: '1px solid #ffffff0a', borderRadius: 4, padding: '7px 10px' }}>
      <div style={{ color: '#44446a', fontSize: 12, marginBottom: 3 }}>{label}</div>
      <div style={{ color, fontSize: 14, fontWeight: 600 }}>{value}</div>
    </div>
  );
}

function RefEditButton({ nodeId, accent }) {
  const refEditNodeId = useStore(s => s.refEditNodeId);
  const setRefEditNode = useStore(s => s.setRefEditNode);
  const active = refEditNodeId === nodeId;
  return (
    <button
      onClick={() => setRefEditNode(active ? null : nodeId)}
      style={{
        width: '100%',
        background: active ? `${accent}25` : 'transparent',
        border: `1px solid ${active ? accent + '66' : '#ffffff18'}`,
        borderRadius: 5, padding: '8px 12px',
        cursor: 'pointer', fontSize: 12,
        color: active ? '#e8e8ff' : '#7070a0',
        transition: 'all 0.15s', textAlign: 'left',
        display: 'flex', alignItems: 'center', gap: 8,
      }}
      onMouseEnter={e => { if (!active) e.currentTarget.style.borderColor = `${accent}40`; }}
      onMouseLeave={e => { if (!active) e.currentTarget.style.borderColor = '#ffffff18'; }}
    >
      <span style={{ fontSize: 14 }}>{active ? '◎' : '○'}</span>
      {active ? '退出引力点编辑 (ESC)' : '编辑引力点位置'}
    </button>
  );
}

// ─── 快速 / 批量编辑区 ──────────────────────────────────────────────────────
// 节点内容级编辑的独立区域：单选=快速编辑，多选=批量编辑，与下方的 layout
// 编辑（权重/移动特性）分开。当前仅支持 Type；未来更多内容选项（如 tags）应加入此区域。
// data-overlay：使 App.jsx 全局 undo/redo handler 对本区域内的键盘事件 early return，
// 避免聚焦输入框时 Ctrl+Z 穿透到画布（约定见 App.jsx onKeyDown 注释）。
function BatchEditSection({ selectedNodes, accent, selKey, isMulti }) {
  const undoRedoVersion = useStore(s => s.undoRedoVersion);
  const [localType, setLocalType] = useState(null); // null = 各节点类型不一致
  const [applying, setApplying] = useState(false);

  // 切换选区或 undo/redo 后，从选区重新推导本地 type
  useEffect(() => {
    setLocalType(commonValue(selectedNodes, n => n.type ?? ''));
  }, [selKey, undoRedoVersion]);

  function handleTypeChange(newType) {
    const trimmed = (newType ?? '').trim();
    // 捕获操作前状态（不入栈），供失败回滚与 undo affected 使用
    const affected = selectedNodes.map(n => ({
      nodeId: n.id,
      oldType: n.type ?? null,
      newType: trimmed,
    }));
    // 所有节点已是该 type：无需操作（避免产生空 undo 记录）
    if (affected.every(a => a.oldType === trimmed)) return;

    // 乐观更新前端，用户立即看到卡片颜色变化
    setLocalType(trimmed);
    setApplying(true);
    selectedNodes.forEach(n => { n.type = trimmed; });
    useStore.getState().setNodes([...useStore.getState().nodes]);

    enqueue({
      id: 'set-type',
      // executor 要求 execute 归约为单个 Response：并发 PATCH 每个节点，
      // 任一响应非 ok 即抛错走 onError 回滚。
      // （PATCH /nodes/:id 自身已在事务内同步重建 [:OF_TYPE] 关系，无需新后端端点。）
      execute: () => Promise.all(
        affected.map(a => fetch(`/api/nodes/${a.nodeId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: a.newType }),
        }))
      ).then(responses => {
        const failed = responses.find(r => !r.ok);
        if (failed) throw new Error(`HTTP ${failed.status}`);
        return responses[responses.length - 1];
      }),
      onSuccess: () => {
        useStore.getState().pushSnapshot('set-type', { affected, startPending: false });
        affected.forEach(a => window.__invalidateCardCache?.(a.nodeId));
        setApplying(false);
      },
      onError: (err) => {
        console.error('[set-type] PATCH failed:', err);
        // 回滚 type 到操作前的值
        const currentNodes = useStore.getState().nodes;
        affected.forEach(a => {
          const n = currentNodes.find(nd => nd.id === a.nodeId);
          if (n) n.type = a.oldType;
        });
        useStore.getState().setNodes([...currentNodes]);
        affected.forEach(a => window.__invalidateCardCache?.(a.nodeId));
        setLocalType(affected.length ? (affected[0].oldType ?? '') : '');
        setApplying(false);
      },
    });
  }

  return (
    <div data-overlay style={{
      background: 'linear-gradient(160deg, #0d0d24, #0a0a1c)',
      border: `1px solid ${accent}30`,
      borderRadius: 8,
      padding: '13px 12px 12px',
      display: 'flex', flexDirection: 'column', gap: 11,
      boxShadow: `inset 0 0 28px ${accent}0a, 0 2px 12px rgba(0,0,0,0.25)`,
    }}>
      {/* 区域标题 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {isMulti ? (
          <svg width="13" height="13" viewBox="0 0 14 14" fill="none" style={{ flexShrink: 0, filter: `drop-shadow(0 0 4px ${accent}66)` }}>
            <rect x="1" y="1" width="5" height="5" rx="1.2" stroke={accent} strokeWidth="1.3" />
            <rect x="8" y="1" width="5" height="5" rx="1.2" stroke={accent} strokeWidth="1.3" />
            <rect x="1" y="8" width="5" height="5" rx="1.2" stroke={accent} strokeWidth="1.3" />
            <path d="M10.5 8.2v4.6M8.2 10.5h4.6" stroke={accent} strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        ) : (
          <svg width="13" height="13" viewBox="0 0 14 14" fill="none" style={{ flexShrink: 0, filter: `drop-shadow(0 0 4px ${accent}66)` }}>
            <rect x="3" y="3" width="8" height="8" rx="2" stroke={accent} strokeWidth="1.3" />
            <circle cx="7" cy="7" r="1.2" fill={accent} />
          </svg>
        )}
        <span style={{ color: accent, fontSize: 12, fontWeight: 700, letterSpacing: '1.4px', textTransform: 'uppercase' }}>
          {isMulti ? '批量编辑' : '快速编辑'}
        </span>
        <div style={{ flex: 1, height: 1, background: `linear-gradient(90deg, ${accent}30, transparent)` }} />
      </div>

      {/* Type 批量设置 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <span style={{ color: '#8080b0', fontSize: 11, fontWeight: 600, letterSpacing: '0.8px', textTransform: 'uppercase' }}>Type</span>
        <AutocompleteInput
          mode="single"
          value={localType ?? ''}
          onChange={handleTypeChange}
          fetchCandidates={async () => {
            const res = await fetch('/api/node-types');
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
          }}
          placeholder={localType === null ? '各节点不一致 — 选择以统一' : '选择或输入类型...'}
          accentColor={accent}
          createEndpoint="/api/node-types"
          renderDropdownInPortal
        />
        {applying && <Hint color={accent}>应用中…</Hint>}
      </div>
    </div>
  );
}

// ─── 同级排序 Section（schematic hierarchy 专属）────────────────────────────

const ITEM_H = 32; // 每行高度（item 30px + gap 2px），用于拖拽 hit-test

function SiblingOrderSection({ nodeId, accent }) {
  const nodes = useStore(s => s.nodes);
  const edges = useStore(s => s.edges);
  const resolvedProjectionSettings = useStore(s => s.resolvedProjectionSettings);
  const reorderSiblings = useStore(s => s.reorderSiblings);

  const relTypeMapping = resolvedProjectionSettings?.relTypeMapping ?? {};
  const { parentId, kind, siblings } = getSiblingGroup(nodeId, edges, relTypeMapping, nodes);

  // 不足 2 个同级时无需排序
  if (siblings.length < 2) return null;

  // 附加 type 信息供颜色点使用
  const enriched = siblings.map(s => {
    const node = nodes.find(n => n.id === s.id);
    return { ...s, type: node?.type ?? null };
  });

  return (
    <Section label="同级排序" accent={accent}>
      <SiblingDragList
        siblings={enriched}
        selectedId={nodeId}
        accent={accent}
        onReorder={reorderSiblings}
      />
      <Hint>{kind === 'satellite' ? '卫星排列顺序' : kind === 'root' ? '根节点排列顺序' : '子节点排列顺序'}</Hint>
    </Section>
  );
}

function SiblingDragList({ siblings, selectedId, accent, onReorder }) {
  const [dragIdx, setDragIdx] = useState(null);
  const [overIdx, setOverIdx] = useState(null);
  const listRef = useRef(null);
  const dragIdxRef = useRef(null);

  const handlePointerDown = useCallback((e, idx) => {
    e.preventDefault();
    e.stopPropagation();
    dragIdxRef.current = idx;
    setDragIdx(idx);
    setOverIdx(idx);

    const listEl = listRef.current;
    if (!listEl) return;

    const onMove = (ev) => {
      const rect = listEl.getBoundingClientRect();
      const relY = ev.clientY - rect.top;
      const idx = Math.max(0, Math.min(siblings.length - 1, Math.floor(relY / ITEM_H)));
      setOverIdx(idx);
    };

    const onUp = (ev) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      const from = dragIdxRef.current;
      const to = overIdxRef.current;
      dragIdxRef.current = null;
      setDragIdx(null);
      setOverIdx(null);
      if (from === null || from === to) return;
      // 构造新顺序
      const reordered = [...siblings];
      const [moved] = reordered.splice(from, 1);
      reordered.splice(to, 0, moved);
      onReorder(reordered);
    };

    // 用 ref 跟踪 overIdx 以便 onUp 读取最新值
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [siblings, onReorder]);

  // overIdx ref 同步（onUp 闭包需要最新值）
  const overIdxRef = useRef(null);
  overIdxRef.current = overIdx;

  return (
    <div ref={listRef} style={{ display: 'flex', flexDirection: 'column', gap: 2, position: 'relative' }}>
      {siblings.map((s, i) => {
        const isSelected = s.id === selectedId;
        const isDragging = i === dragIdx;
        const showInsertBefore = overIdx === i && dragIdx !== null && dragIdx !== i;
        return (
          <div key={s.id} style={{ position: 'relative' }}>
            {/* 插入指示线 */}
            {showInsertBefore && (
              <div style={{
                position: 'absolute', top: -2, left: 4, right: 4, height: 2,
                background: accent, borderRadius: 1, zIndex: 2,
                boxShadow: `0 0 6px ${accent}`,
              }} />
            )}
            <div
              onPointerDown={(e) => handlePointerDown(e, i)}
              style={{
                display: 'flex', alignItems: 'center', gap: 8,
                height: ITEM_H - 4, padding: '0 8px',
                borderRadius: 4, cursor: 'grab',
                background: isDragging ? `${accent}18` : isSelected ? `${accent}10` : 'transparent',
                border: `1px solid ${isSelected ? accent + '40' : 'transparent'}`,
                opacity: isDragging ? 0.5 : 1,
                transition: 'background 0.12s, opacity 0.12s, border-color 0.12s',
                userSelect: 'none', touchAction: 'none',
              }}
            >
              {/* 拖拽手柄 (SVG 三横线) */}
              <svg width="10" height="14" viewBox="0 0 10 14" style={{ flexShrink: 0, opacity: 0.4 }}>
                <rect x="1" y="2" width="8" height="1.5" rx="0.75" fill="#9090c0" />
                <rect x="1" y="6.25" width="8" height="1.5" rx="0.75" fill="#9090c0" />
                <rect x="1" y="10.5" width="8" height="1.5" rx="0.75" fill="#9090c0" />
              </svg>
              {/* Type 颜色点 */}
              <div style={{
                width: 7, height: 7, borderRadius: '50%', flexShrink: 0,
                background: getTypeColor(s.type) ?? '#7b8cff',
              }} />
              {/* 节点名 */}
              <span style={{
                flex: 1, fontSize: 13, overflow: 'hidden',
                textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                color: isSelected ? '#e8e8ff' : '#a0a0d0',
                fontWeight: isSelected ? 600 : 400,
              }}>
                {s.name || '(unnamed)'}
              </span>
              {/* 序号 */}
              <span style={{ fontSize: 11, color: '#4a4a70', flexShrink: 0 }}>{i}</span>
            </div>
          </div>
        );
      })}
      {/* 末尾插入指示线 */}
      {overIdx === siblings.length - 1 && dragIdx !== null && dragIdx !== siblings.length - 1 && (
        <div style={{
          height: 2, margin: '0 4px',
          background: accent, borderRadius: 1,
          boxShadow: `0 0 6px ${accent}`,
        }} />
      )}
    </div>
  );
}
