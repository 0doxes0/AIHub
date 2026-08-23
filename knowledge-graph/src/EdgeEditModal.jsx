import { useEffect, useRef, useState, useMemo } from 'react';
import { useStore } from './store';
import AutocompleteInput from './AutocompleteInput';
import { updateEdgeAction } from './edgeAction';
import { validateSatelliteConstraints } from './layout/schematic';

const CARD_W = 460;

export default function EdgeEditModal({ edgeId, screenPos, onClose }) {
  const edge = useStore(s => s.edges.find(candidate => candidate.id === edgeId));
  const nodes = useStore(s => s.nodes);
  const projectionId = useStore(s => s.currentProjectionId);
  const relTypeMapping = useStore(s => s.resolvedProjectionSettings.relTypeMapping ?? {});
  const isSchematic = useStore(s => s.projectionSettings.layout_type === 'schematic');
  const cardRef = useRef(null);
  const [type, setType] = useState(edge?.type ?? 'RELATES');
  const [weight, setWeight] = useState(() => {
    // 兜底：edge.weight 理论上已被 GET /edges normalize 成 plain number，但若拿到
    // Neo4j Integer 对象 {low,high} 或其它非有限值，Number() 会是 NaN，range input 报警告。
    const w = Number(edge?.weight ?? 1);
    return Number.isFinite(w) ? w : 1;
  });
  const [tags, setTags] = useState(() => (edge?.tags ?? '').split(',').map(tag => tag.trim()).filter(Boolean));
  const [renderLabel, setRenderLabel] = useState(edge?.renderLabel ?? '');
  const [comment, setComment] = useState(edge?.comment ?? '');
  const [submitting, setSubmitting] = useState(false);

  // 点击外部关闭由 App.jsx 统一负责：中央背景 click / 节点 click 调 dismissTransientOverlays，
  // undo/redo 与拉连接时也在同一处关闭。本组件不自挂关闭监听（避免与 d3-zoom 抢事件）。
  // 注意：不要在这里用 stopPropagation 拦截 Ctrl+Z/Y。
  // App.jsx 全局 keydown handler 先于所有 modal 注册（capture phase），且对 Ctrl+Z/Y
  // 调用 stopImmediatePropagation()，modal 的 listener 根本没有执行机会。
  // 正确做法见 App.jsx onKeyDown 中的 data-overlay early return。
  useEffect(() => {
    const onKeyDown = event => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [onClose]);

  // 卫星约束实时检测：模拟此边使用新 type 后是否产生违规
  // 注意：useMemo 必须在条件 return 之前调用（React hooks 规则）
  const satelliteWarnings = useMemo(() => {
    if (!edge || !isSchematic || !type.trim()) return [];
    const newType = type.trim();
    const semantic = relTypeMapping[newType] ?? 'ignore';
    // 只有涉及布局语义的类型才需要检测
    if (semantic === 'ignore' || semantic === 'render_only') return [];
    // 模拟：用新 type 替换此边的 type，检测全局违规
    const allEdges = useStore.getState().edges;
    const allNodes = useStore.getState().nodes;
    const simulatedEdges = allEdges.map(e => e.id === edgeId ? { ...e, type: newType } : e);
    const nameResolver = (id) => allNodes.find(n => n.id === id)?.name ?? id;
    return validateSatelliteConstraints(simulatedEdges, relTypeMapping, nameResolver);
  }, [type, isSchematic, relTypeMapping, edgeId, edge]);

  if (!edge) return null;
  const sourceName = nodes.find(node => node.id === edge.sourceId)?.name ?? edge.sourceId;
  const targetName = nodes.find(node => node.id === edge.targetId)?.name ?? edge.targetId;
  const inputStyle = { width: '100%', boxSizing: 'border-box', background: '#0e1424', border: '1px solid #1a2340', borderRadius: '6px', color: '#dce4f0', padding: '9px 11px', fontSize: '13px', outline: 'none' };
  const labelStyle = { display: 'block', color: '#a0a0d0', fontSize: '10px', fontWeight: 700, letterSpacing: '1.3px', marginBottom: '6px' };
  const save = async () => {
    if (submitting || !type.trim()) return;
    setSubmitting(true);
    try {
      await updateEdgeAction({ edgeId, projectionId, patch: { type: type.trim(), weight, tags: tags.join(','), renderLabel, comment } });
      onClose();
    } catch (_) {
      setSubmitting(false);
    }
  };

  return (
    <div ref={cardRef} data-overlay style={{ position: 'fixed', left: Math.min(screenPos.x, window.innerWidth - CARD_W - 16), top: Math.min(screenPos.y, window.innerHeight - 510), width: CARD_W, zIndex: 2100, background: '#07070f', border: '1px solid #7b8cff33', borderRadius: '12px', boxShadow: '0 0 60px #7b8cff14, 0 8px 40px rgba(0,0,0,0.55)', animation: 'edgeEditFadeIn 0.2s ease-out' }}>
      <div style={{ padding: '13px 16px', background: 'linear-gradient(35deg, #2a2a52f5, #0d0d21eb)', borderBottom: '1px solid #7b8cff22' }}>
        <div style={{ color: '#c3c3e6', fontSize: '10px', fontWeight: 700, letterSpacing: '1.3px' }}>EDIT EDGE</div>
        <div style={{ color: '#ffffff', fontSize: '13px', marginTop: 5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sourceName} → {targetName}</div>
      </div>
      <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '15px' }}>
        <div><label style={labelStyle}>TYPE</label><AutocompleteInput mode="single" value={type} onChange={setType} fetchCandidates={async () => { const res = await fetch(`/api/edge-types?projectionId=${encodeURIComponent(projectionId)}`); if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json(); }} placeholder="Relation type" accentColor="#7b8cff" />
          {isSchematic && type.trim() && !(type.trim() in relTypeMapping) && (
            <div style={{ marginTop: 6, padding: '6px 9px', borderRadius: 5, background: '#3a2a12', border: '1px solid #6a4a1e', color: '#e8b45a', fontSize: 11, lineHeight: 1.5 }}>
              类型 <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>{type.trim()}</span> 不在关系映射表中，请前往设置 → Rel Type Mapping 指定其布局语义。未指定时默认 <span style={{ fontFamily: 'monospace' }}>ignore</span>（不渲染、不参与布局）。
            </div>
          )}
          {satelliteWarnings.length > 0 && (
            <div style={{ marginTop: 6, padding: '6px 9px', borderRadius: 5, background: '#3a1a1a', border: '1px solid #6a2a2a', color: '#e88a8a', fontSize: 11, lineHeight: 1.5 }}>
              此类型将导致 ambiguous 布局（best-effort 处理）：
              <ul style={{ margin: '4px 0 0', paddingLeft: 16, listStyle: 'disc' }}>
                {satelliteWarnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            </div>
          )}
        </div>
        <div><label style={labelStyle}>WEIGHT <span style={{ color: '#7b8cff' }}>{weight.toFixed(2)}</span></label><input type="range" min="0" max="2" step="0.01" value={weight} onChange={event => setWeight(Number(event.target.value))} style={{ width: '100%', accentColor: '#7b8cff' }} /></div>
        <div><label style={labelStyle}>TAGS</label><AutocompleteInput mode="multi" value={tags} onChange={setTags} fetchCandidates={async () => { const res = await fetch(`/api/edge-tags?projectionId=${encodeURIComponent(projectionId)}`); if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json(); }} placeholder="Add edge tags..." accentColor="#7b8cff" /></div>
        <div><label style={labelStyle}>RENDER LABEL</label><input value={renderLabel} onChange={event => setRenderLabel(event.target.value)} placeholder="Empty: display relation type" style={inputStyle} /></div>
        <div><label style={labelStyle}>COMMENT</label><input value={comment} onChange={event => setComment(event.target.value)} placeholder="Backend index only; not rendered on canvas" style={inputStyle} /></div>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '0 16px 16px' }}>
        <button onClick={onClose} style={{ padding: '8px 18px', border: '1px solid #7b8cff30', borderRadius: 6, background: 'transparent', color: '#8a90b0', cursor: 'pointer' }}>Cancel</button>
        <button onClick={save} disabled={!type.trim() || submitting} style={{ padding: '8px 18px', border: 0, borderRadius: 6, background: '#7b8cff', color: '#07101a', fontWeight: 700, cursor: 'pointer', opacity: !type.trim() || submitting ? 0.55 : 1 }}>{submitting ? 'Saving...' : 'Save'}</button>
      </div>
      <style>{`@keyframes edgeEditFadeIn { from { opacity: 0; transform: scale(.96) translateY(4px); } to { opacity: 1; transform: scale(1) translateY(0); } }`}</style>
    </div>
  );
}
