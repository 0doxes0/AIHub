import { useState, useEffect, useRef, useCallback } from 'react';
import { useStore } from './store';
import AutocompleteInput from './AutocompleteInput';
import { createConnectionAction } from './connectionAction';
import { getTypeColor } from './renderer/lodRenderer';

const CARD_W = 520;
const HEADER_H = 44;
const LEFT_TAB_W = 16;

export default function QuickCreate({ screenPos, worldPos, edgeSourceId, onClose }) {
  const nodes = useStore(s => s.nodes);
  const setNodes = useStore(s => s.setNodes);
  const pushSnapshot = useStore(s => s.pushSnapshot);
  const currentProjectionId = useStore(s => s.currentProjectionId);

  const [name, setName] = useState('');
  const [summary, setSummary] = useState('');
  const [concept, setConcept] = useState('');
  const [type, setType] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // 搜索相关状态
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [showResults, setShowResults] = useState(false);

  const nameRef = useRef(null);
  const cardRef = useRef(null);
  const searchTimerRef = useRef(null);

  useStore(s => s.typeColors); // 订阅 type 颜色变化以触发重渲染
  const accentColor = getTypeColor(type);

  // 自动聚焦Name输入框
  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  // 搜索全局节点：输入变化时debounce搜索
  useEffect(() => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);

    if (!name.trim() || name.trim().length < 2) {
      setSearchResults([]);
      setShowResults(false);
      return;
    }

    searchTimerRef.current = setTimeout(async () => {
      setSearching(true);
      try {
        // 搜索全局节点（不带projectionId）
        const res = await fetch(`/api/nodes/search?q=${encodeURIComponent(name.trim())}`);
        if (res.ok) {
          const results = await res.json();
          // 排除当前已加载的节点（已在本projection中）
          const currentIds = new Set(nodes.map(n => n.id));
          const filtered = results.filter(n => !currentIds.has(n.id));
          setSearchResults(filtered.slice(0, 5));
          setShowResults(filtered.length > 0);
        }
      } catch (err) {
        console.error('[QuickCreate] search failed:', err);
      } finally {
        setSearching(false);
      }
    }, 300);

    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, [name, nodes]);

  // 召唤已有节点到当前projection
  const handleSummon = useCallback(async (existingNode) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      if (edgeSourceId) {
        await createConnectionAction({
          sourceId: edgeSourceId,
          projectionId: currentProjectionId,
          target: { kind: 'summon', nodeId: existingNode.id, x: worldPos.x, y: worldPos.y },
        });
      } else {
        const res = await fetch('/api/nodes/summon', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nodeId: existingNode.id, projectionId: currentProjectionId, x: worldPos.x, y: worldPos.y }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const newNodeLayout = await res.json();
        setNodes([...nodes, {
          ...existingNode, x: worldPos.x, y: worldPos.y, layoutId: newNodeLayout.layoutId,
          weight: newNodeLayout.weight ?? 0.6, mobility: newNodeLayout.mobility ?? 'adaptive',
          refx: null, refy: null, refStrength: null,
        }]);
        pushSnapshot('create', {
          affected: [{ nodeId: existingNode.id, oldName: null, newName: existingNode.name, oldType: null, newType: existingNode.type,
            oldSummary: null, newSummary: existingNode.summary, oldConcept: null, newConcept: existingNode.concept,
            oldDetail: null, newDetail: '', oldTags: null, newTags: '', newX: worldPos.x, newY: worldPos.y }], startPending: false,
          layoutEffect: 'topology', forceAlpha: 0,
        });
      }
      onClose();
    } catch (err) {
      console.error('[QuickCreate] summon failed:', err);
      setSubmitting(false);
    }
  }, [nodes, setNodes, pushSnapshot, onClose, submitting, currentProjectionId, worldPos, edgeSourceId]);

  // 点击外部关闭由 App.jsx 中央背景 click / 节点 click 统一负责（dismissTransientOverlays）。

  // Esc关闭。Ctrl+Z/Y 由 App.jsx 全局 handler 通过 data-overlay early return 跳过。
  // 注意：不要在这里用 stopPropagation 拦截——全局 handler 先注册且调用
  // stopImmediatePropagation()，这里的 listener 不会执行。
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose]);

  const handleSubmit = useCallback(async () => {
    if (!name.trim() || submitting) return;
    setSubmitting(true);
    try {
      if (edgeSourceId) {
        await createConnectionAction({
          sourceId: edgeSourceId,
          projectionId: currentProjectionId,
          target: { kind: 'create', name: name.trim(), summary, concept, type, x: worldPos.x, y: worldPos.y },
        });
      } else {
        const res = await fetch('/api/nodes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name.trim(), summary, concept, type, detail: '', tags: '', x: worldPos.x, y: worldPos.y, projectionId: currentProjectionId }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const newNode = await res.json();
        setNodes([...nodes, newNode]);
        pushSnapshot('create', {
          affected: [{ nodeId: newNode.id, oldName: null, newName: name.trim(), oldType: null, newType: type,
            oldSummary: null, newSummary: summary, oldConcept: null, newConcept: concept,
            oldDetail: null, newDetail: '', oldTags: null, newTags: '', newX: worldPos.x, newY: worldPos.y }], startPending: false,
          layoutEffect: 'topology', forceAlpha: 0,
        });
      }
      onClose();
    } catch (err) {
      console.error('[QuickCreate] create node failed:', err);
      setSubmitting(false);
    }
  }, [name, summary, concept, type, worldPos, nodes, setNodes, pushSnapshot, onClose, submitting, edgeSourceId, currentProjectionId]);

  // Enter提交（Name非空时）
  const handleKeyDown = useCallback((e) => {
    if (e.key === 'Enter' && !e.shiftKey && name.trim()) {
      e.preventDefault();
      handleSubmit();
    }
  }, [name, handleSubmit]);

  // 卡片位置：在右键点击位置附近弹出，避免溢出屏幕
  const cardStyle = {
    position: 'fixed',
    left: Math.min(screenPos.x, window.innerWidth - CARD_W - 16),
    top: Math.min(screenPos.y, window.innerHeight - 380),
    width: CARD_W,
    zIndex: 2000,
    background: '#07070f',
    borderRadius: '12px',
    boxShadow: `0 0 60px ${accentColor}0f, 0 8px 40px rgba(0,0,0,0.5)`,
    border: `1px solid ${accentColor}22`,
    animation: 'quickCreateFadeIn 0.2s ease-out',
  };

  const inputStyle = {
    width: '100%',
    background: 'transparent',
    border: 'none',
    outline: 'none',
    color: '#ffffff',
    fontFamily: "'Georgia', 'Times New Roman', serif",
    fontSize: '16px',
    fontWeight: 700,
    letterSpacing: '2px',
  };

  const textareaStyle = {
    width: '100%',
    background: 'transparent',
    border: 'none',
    outline: 'none',
    color: '#bac0db',
    fontSize: '12px',
    lineHeight: 1.55,
    fontFamily: 'Inter, sans-serif',
    resize: 'none',
    padding: 0,
  };

  const sectionLabel = {
    color: '#a0a0d0',
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '1.5px',
    padding: '0 10px 0 14px',
    marginTop: '16px',
  };

  const divider = {
    height: '1px',
    background: '#ffffff1e',
    margin: '4px 10px 0 14px',
  };

  return (
    <>
      {/* 卡片 */}
      <div ref={cardRef} data-overlay style={cardStyle} onKeyDown={handleKeyDown}>
        {/* Header区 */}
        <div style={{
          height: HEADER_H,
          display: 'flex',
          alignItems: 'center',
          background: `linear-gradient(35deg, #2a2a52f5 0%, #171736f5 30%, #0d0d21eb 70%, #070712eb 100%)`,
          padding: '0 14px',
          position: 'relative',
        }}>
          {/* 左侧颜色条 */}
          <div style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: LEFT_TAB_W,
            background: accentColor,
          }} />

          {/* 节点类型文字 */}
          <div style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: LEFT_TAB_W,
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}>
            <span style={{
              color: '#07070f',
              fontSize: '11px',
              fontWeight: 900,
              letterSpacing: '0.5px',
              transform: 'rotate(-90deg)',
              whiteSpace: 'nowrap',
              transformOrigin: 'center',
            }}>
              {(type || 'NODE').toUpperCase()}
            </span>
          </div>

          {/* Name输入框 */}
          <input
            ref={nameRef}
            value={name}
            onChange={e => {
              setName(e.target.value);
              setShowResults(true);
            }}
            onFocus={() => { if (searchResults.length > 0) setShowResults(true); }}
            placeholder="Node Name"
            style={{
              ...inputStyle,
              marginLeft: LEFT_TAB_W + 8,
              width: `calc(60% - ${LEFT_TAB_W + 8}px)`,
            }}
          />

          {/* Type选择器 */}
          <div style={{
            width: '40%',
            display: 'flex',
            justifyContent: 'flex-end',
          }}>
            <AutocompleteInput
              mode="single"
              value={type}
              onChange={setType}
              fetchCandidates={async () => {
                const pid = useStore.getState().currentProjectionId;
                const res = await fetch(`/api/node-types?projectionId=${encodeURIComponent(pid)}`);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.json();
              }}
              placeholder="Type"
              accentColor={accentColor}
              createEndpoint="/api/node-types"
            />
          </div>
        </div>

        {/* 搜索结果下拉 */}
        {showResults && searchResults.length > 0 && (
          <div style={{
            position: 'absolute',
            top: HEADER_H,
            left: 0,
            right: 0,
            background: '#0d0d21',
            borderBottom: '1px solid #ffffff12',
            zIndex: 10,
            maxHeight: '200px',
            overflowY: 'auto',
          }}>
            <div style={{
              padding: '6px 14px',
              color: '#6060a0',
              fontSize: '10px',
              fontWeight: 700,
              letterSpacing: '1px',
            }}>
              FOUND EXISTING NODES
            </div>
            {searchResults.map(node => (
              <div
                key={node.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '8px 14px',
                  cursor: 'pointer',
                  transition: 'background 0.12s',
                }}
                onMouseEnter={e => e.currentTarget.style.background = '#ffffff08'}
                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{
                    width: 6, height: 6, borderRadius: '50%',
                    background: getTypeColor(node.type),
                  }} />
                  <span style={{ color: '#c0c0e0', fontSize: 12, fontWeight: 600 }}>
                    {node.name}
                  </span>
                  <span style={{ color: '#505080', fontSize: 10 }}>
                    {node.type}
                  </span>
                </div>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSummon(node);
                  }}
                  style={{
                    padding: '4px 10px',
                    fontSize: 10,
                    fontWeight: 600,
                    background: `${accentColor}18`,
                    border: `1px solid ${accentColor}44`,
                    borderRadius: 4,
                    color: accentColor,
                    cursor: 'pointer',
                  }}
                >
                  Summon
                </button>
              </div>
            ))}
          </div>
        )}

        {/* 内容区 */}
        <div style={{ padding: '14px 14px 0 14px' }}>
          {/* Summary */}
          <div style={sectionLabel}>SUMMARY</div>
          <div style={divider} />
          <div style={{ padding: '12px 16px 0 16px' }}>
            <textarea
              value={summary}
              onChange={e => setSummary(e.target.value)}
              placeholder="一到两句话摘要..."
              rows={3}
              style={textareaStyle}
            />
          </div>

          {/* Concept */}
          <div style={sectionLabel}>CONCEPT</div>
          <div style={divider} />
          <div style={{ padding: '12px 16px 16px 16px' }}>
            <textarea
              value={concept}
              onChange={e => setConcept(e.target.value)}
              placeholder="核心概念阐述..."
              rows={4}
              style={textareaStyle}
            />
          </div>
        </div>

        {/* 底部按钮 */}
        <div style={{
          display: 'flex',
          gap: '8px',
          padding: '0 14px 14px 14px',
          justifyContent: 'flex-end',
        }}>
          <button
            onClick={onClose}
            style={{
              padding: '8px 20px',
              border: `1px solid ${accentColor}30`,
              borderRadius: '6px',
              background: 'transparent',
              color: '#6b7d99',
              fontSize: '13px',
              fontWeight: 500,
              cursor: 'pointer',
              transition: 'all 180ms ease',
            }}
            onMouseEnter={e => { e.target.style.borderColor = accentColor; e.target.style.color = '#a0a0d0'; }}
            onMouseLeave={e => { e.target.style.borderColor = `${accentColor}30`; e.target.style.color = '#6b7d99'; }}
          >
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={!name.trim() || submitting}
            style={{
              padding: '8px 20px',
              border: 'none',
              borderRadius: '6px',
              background: name.trim()
                ? `linear-gradient(135deg, ${accentColor}dd 0%, ${accentColor}99 100%)`
                : '#1a2340',
              color: name.trim() ? '#0a1410' : '#4a4a7a',
              fontSize: '13px',
              fontWeight: 600,
              cursor: name.trim() ? 'pointer' : 'default',
              boxShadow: name.trim() ? `0 2px 12px ${accentColor}30` : 'none',
              transition: 'all 280ms cubic-bezier(0.4,0,0.2,1)',
              letterSpacing: '0.4px',
            }}
            onMouseEnter={e => {
              if (name.trim()) {
                e.target.style.boxShadow = `0 4px 22px ${accentColor}50`;
                e.target.style.transform = 'translateY(-1px)';
              }
            }}
            onMouseLeave={e => {
              e.target.style.boxShadow = name.trim() ? `0 2px 12px ${accentColor}30` : 'none';
              e.target.style.transform = 'none';
            }}
          >
            {submitting ? 'Creating...' : 'Create'}
          </button>
        </div>

        <style>{`
          @keyframes quickCreateFadeIn {
            from { opacity: 0; transform: scale(0.95) translateY(4px); }
            to { opacity: 1; transform: scale(1) translateY(0); }
          }
        `}</style>
      </div>
    </>
  );
}
