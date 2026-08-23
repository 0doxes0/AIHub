import { useState, useEffect, useCallback, useRef } from 'react';
import { useStore } from './store';
import { renderMarkdown } from './lib/markdownRenderer';
import { LAYOUT, FONT, LOD_MINUS_ONE } from './config';
import { getTypeColor } from './renderer/lodRenderer';

const ACCENT = '#7b8cff';
const CARD_W = LAYOUT.CARD_W;
const CARD_H = LAYOUT.CARD_H;
const TAB_W = LAYOUT.LEFT_BOOK_TAB_W;
const HEADER_H = LAYOUT.HEADER_H;

function formatTime(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return '—';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function TrashCard({ node, onContextMenu, onClick, selected, onSelect, justDraggedRef, multiDeleteMode }) {
  useStore(s => s.typeColors); // 订阅 type 颜色变化以触发重渲染
  const color = getTypeColor(node.type);
  const summaryHtml = renderMarkdown(node.summaryHtml || (node.summary ?? ''));

  return (
    <div
      data-trash-card={node.id}
      onClick={e => {
        e.stopPropagation();
        if (justDraggedRef?.current) { justDraggedRef.current = false; return; }
        if (multiDeleteMode || e.shiftKey || e.metaKey || e.ctrlKey) { onSelect?.(); } else { onClick?.(node); }
      }}
      onContextMenu={e => { e.preventDefault(); e.stopPropagation(); onContextMenu(e, node); }}
      style={{
        width: CARD_W, height: CARD_H,
        borderRadius: 12,
        background: '#07070f',
        border: `1px solid ${selected ? '#fbbf24' : `${color}33`}`,
        position: 'relative',
        overflow: 'hidden',
        cursor: 'default',
        transition: 'border-color 0.15s, box-shadow 0.15s',
        boxShadow: selected ? '0 0 12px #fbbf2433' : `0 0 0 0 ${color}00`,
        flexShrink: 0,
      }}
      onMouseEnter={e => {
        if (!selected) {
          e.currentTarget.style.borderColor = `${color}66`;
          e.currentTarget.style.boxShadow = `0 0 20px ${color}15`;
        }
      }}
      onMouseLeave={e => {
        if (!selected) {
          e.currentTarget.style.borderColor = `${color}33`;
          e.currentTarget.style.boxShadow = `0 0 0 0 ${color}00`;
        }
      }}
    >
      {/* Left bookmark tab */}
      <div style={{
        position: 'absolute', left: 0, top: 0, bottom: 0,
        width: TAB_W,
        background: color,
      }} />
      <div style={{
        position: 'absolute', left: 0, top: 0,
        width: TAB_W, height: '100%',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <span style={{
          color: '#07070f',
          fontSize: '11px', fontWeight: 900,
          letterSpacing: '0.5px',
          transform: 'rotate(-90deg)',
          whiteSpace: 'nowrap', transformOrigin: 'center',
        }}>
          {(node.type ?? 'NODE').toUpperCase()}
        </span>
      </div>

      {/* Header */}
      <div style={{
        position: 'absolute', left: TAB_W, top: 0,
        right: 0, height: HEADER_H,
        background: 'linear-gradient(35deg, #2a2a52f5, #1a1a3af5)',
        borderBottom: `1px solid ${color}22`,
        display: 'flex', alignItems: 'center',
        padding: '0 14px',
      }}>
        <span style={{
          color: '#ffffff',
          fontSize: FONT.LOD1_HEADER,
          fontWeight: 700,
          fontFamily: "'Georgia', 'Times New Roman', serif",
          letterSpacing: '1px',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}>
          {node.name}
        </span>
      </div>

      {/* Summary */}
      <div
        style={{
          position: 'absolute',
          left: TAB_W + 4, right: 8,
          top: HEADER_H + 4, bottom: 28,
          color: '#bac0db',
          fontSize: FONT.LOD1_SUMMARY,
          lineHeight: '1.55',
          overflow: 'hidden',
        }}
        dangerouslySetInnerHTML={{ __html: summaryHtml }}
      />

      {/* Metadata */}
      <div style={{
        position: 'absolute', left: TAB_W + 8, right: 8, bottom: 4,
        display: 'flex', flexWrap: 'wrap', gap: '1px 8px',
        fontSize: 9, color: '#505070',
      }}>
        {node.lastDeletedProjectionId && (
          <span>from: {node.lastDeletedProjectionId}</span>
        )}
        {node.deletedAt && (
          <span>deleted: {formatTime(node.deletedAt)}</span>
        )}
        {node.firstProjectionId && (
          <span>born: {node.firstProjectionId}</span>
        )}
        {node.createdAt && (
          <span>created: {formatTime(node.createdAt)}</span>
        )}
      </div>
    </div>
  );
}

function TrashContextMenu({ position, node, onClose, onDelete }) {
  const menuRef = useRef(null);

  useEffect(() => {
    function handleDown(e) {
      if (menuRef.current && !menuRef.current.contains(e.target)) onClose();
    }
    document.addEventListener('mousedown', handleDown);
    return () => document.removeEventListener('mousedown', handleDown);
  }, [onClose]);

  useEffect(() => {
    function handleKey(e) { if (e.key === 'Escape') onClose(); }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  const adjustedX = Math.min(position.x, window.innerWidth - 160);
  const adjustedY = Math.min(position.y, window.innerHeight - 80);

  return (
    <div
      ref={menuRef}
      style={{
        position: 'fixed',
        left: adjustedX, top: adjustedY,
        zIndex: 2000,
        minWidth: 140,
        background: '#0a0d17',
        border: '1px solid #f8717133',
        borderRadius: 8,
        boxShadow: '0 4px 24px rgba(0,0,0,0.6)',
        padding: '6px 0',
        animation: 'ctxMenuFadeIn 0.12s ease-out',
      }}
    >
      <div
        onClick={() => { onDelete(node); onClose(); }}
        style={{
          padding: '9px 16px', cursor: 'pointer',
          color: '#f87171', fontSize: 13,
          transition: 'background 0.12s',
        }}
        onMouseEnter={e => e.currentTarget.style.background = '#f8717114'}
        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
      >
        Delete Permanently
      </div>
      <style>{`
        @keyframes ctxMenuFadeIn {
          from { opacity: 0; transform: translateY(4px); }
          to { opacity: 1; transform: translateY(0); }
        }
      `}</style>
    </div>
  );
}

function TrashExpandedCard({ node, onClose }) {
  const L = LOD_MINUS_ONE;
  useStore(s => s.typeColors); // 订阅 type 颜色变化以触发重渲染
  const color = getTypeColor(node.type);
  const summaryHtml = renderMarkdown(node.summaryHtml || (node.summary ?? ''));
  const cardRef = useRef(null);
  const [detailHtml, setDetailHtml] = useState(null);
  const [conceptHtml, setConceptHtml] = useState(() => {
    try { return node.concept ? renderMarkdown(node.concept) : ''; } catch { return node.concept ?? ''; }
  });

  useEffect(() => {
    let cancelled = false;
    useStore.getState().fetchDetail(node.id).then(text => {
      if (!cancelled && text !== null) {
        try { setDetailHtml(renderMarkdown(text)); } catch { setDetailHtml(text); }
      }
    });
    return () => { cancelled = true; };
  }, [node.id]);

  useEffect(() => {
    function handleDown(e) {
      if (cardRef.current && !cardRef.current.contains(e.target)) onClose();
    }
    document.addEventListener('mousedown', handleDown);
    return () => document.removeEventListener('mousedown', handleDown);
  }, [onClose]);

  const maxH = window.innerHeight * L.CARD_MAX_H_RATIO;
  const px = L.CONTENT_PADDING_X;

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 160,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'rgba(0,0,0,0.5)',
    }}>
      <div
        ref={cardRef}
        style={{
          width: L.CARD_W, maxHeight: maxH,
          background: '#07070f',
          border: `1px solid ${color}33`,
          borderRadius: 14,
          overflow: 'hidden',
          boxShadow: `0 0 60px ${color}12`,
          display: 'flex', flexDirection: 'column',
          position: 'relative',
        }}
      >
        {/* Header */}
        <div style={{
          height: 55,
          background: 'linear-gradient(35deg, #2a2a52f5, #1a1a3af5)',
          borderBottom: `1px solid ${color}22`,
          display: 'flex', alignItems: 'center',
          padding: '0 20px',
        }}>
          <span style={{
            color: '#ffffff', fontSize: L.FONT_SIZE_HEADER,
            fontWeight: 700, fontFamily: "'Georgia', 'Times New Roman', serif",
            letterSpacing: '1px', whiteSpace: 'nowrap',
            overflow: 'hidden', textOverflow: 'ellipsis',
          }}>
            {node.name}
          </span>
          <span style={{
            marginLeft: 12, color, fontSize: 11, fontWeight: 600,
            letterSpacing: '0.5px', textTransform: 'uppercase',
          }}>
            {node.type}
          </span>
        </div>

        {/* Scrollable content */}
        <div style={{
          flex: 1, overflowY: 'auto',
          background: 'linear-gradient(to right, transparent 0%, #0a0a14 6px, #0a0a14 calc(100% - 6px), transparent 100%)',
        }}>
          {/* Summary */}
          <div style={{ padding: `0 ${px}px`, margin: '16px 0 0 0' }}>
            <div style={{ color: '#a0a0d0', fontSize: L.FONT_SIZE_SECTION_LABEL, fontWeight: 700, letterSpacing: '1.5px' }}>
              ◆ SUMMARY
            </div>
          </div>
          <div style={{ height: 1, background: '#ffffff1e', margin: `4px ${px}px 0 ${px}px` }} />
          <div
            style={{ color: '#8a90b0', fontSize: L.FONT_SIZE_SUMMARY, lineHeight: '1.6', padding: `14px ${px}px 16px ${px}px` }}
            dangerouslySetInnerHTML={{ __html: summaryHtml }}
          />

          {/* Concept */}
          {node.concept && (
            <>
              <div style={{ padding: `0 ${px}px`, margin: '16px 0 0 0' }}>
                <div style={{ color: '#a0a0d0', fontSize: L.FONT_SIZE_SECTION_LABEL, fontWeight: 700, letterSpacing: '1.5px' }}>
                  ◆ CONCEPT
                </div>
              </div>
              <div style={{ height: 1, background: '#ffffff1e', margin: `4px ${px}px 0 ${px}px` }} />
              <div
                style={{ color: '#8a90b0', fontSize: L.FONT_SIZE_CONCEPT, lineHeight: '1.6', padding: `12px ${px}px 16px ${px}px` }}
                dangerouslySetInnerHTML={{ __html: conceptHtml }}
              />
            </>
          )}

          {/* Detail */}
          <div style={{ padding: `0 ${px}px`, margin: '16px 0 0 0' }}>
            <div style={{ color: '#a0a0d0', fontSize: L.FONT_SIZE_SECTION_LABEL, fontWeight: 700, letterSpacing: '1.5px' }}>
              ◆ DETAIL
            </div>
          </div>
          <div style={{ height: 1, background: '#ffffff1e', margin: `4px ${px}px 0 ${px}px` }} />
          <div
            style={{ color: '#8a90b8', fontSize: L.FONT_SIZE_DETAIL, lineHeight: '1.7', padding: `12px ${px}px 16px ${px}px`, minHeight: L.DETAIL_MIN_H }}
            dangerouslySetInnerHTML={{ __html: detailHtml ?? '<span style="color:#4a4a8a;font-style:italic;">Loading detail...</span>' }}
          />
        </div>

        {/* Metadata */}
        <div style={{
          display: 'flex', flexWrap: 'wrap', gap: '4px 12px',
          fontSize: 10, color: '#505070',
          padding: `8px ${px}px`,
          borderTop: '1px solid #ffffff0a',
        }}>
          {node.lastDeletedProjectionId && <span>from: {node.lastDeletedProjectionId}</span>}
          {node.deletedAt && <span>deleted: {formatTime(node.deletedAt)}</span>}
          {node.firstProjectionId && <span>born: {node.firstProjectionId}</span>}
          {node.createdAt && <span>created: {formatTime(node.createdAt)}</span>}
        </div>
      </div>
    </div>
  );
}

export default function TrashView() {
  const showTrash = useStore(s => s.showTrash);
  const setShowTrash = useStore(s => s.setShowTrash);
  const trashVersion = useStore(s => s.trashVersion);
  const [nodes, setNodes] = useState([]);
  const [loading, setLoading] = useState(false);
  const [ctxMenu, setCtxMenu] = useState(null);
  const [expandedNode, setExpandedNode] = useState(null);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [multiDeleteMode, setMultiDeleteMode] = useState(false);
  const [selBox, setSelBox] = useState(null); // {x1,y1,x2,y2} for rendering only
  const selBoxRef = useRef(null); // actual coords (avoid stale closure)
  const gridRef = useRef(null);
  const dragRef = useRef(null); // {startX, startY, moved}

  const loadNodes = useCallback(() => {
    setLoading(true);
    fetch('/api/nodes?projectionId=trash')
      .then(r => r.json())
      .then(data => { if (Array.isArray(data)) setNodes(data); })
      .catch(err => console.error('[TrashView] load failed:', err))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!showTrash) return;
    loadNodes();
  }, [showTrash, loadNodes, trashVersion]);

  const handleClose = useCallback(() => {
    // 关闭trash时恢复当前projection的viewport
    const st = useStore.getState();
    const targetViewport = st.viewportMap[st.currentProjectionId];
    if (targetViewport && typeof window !== 'undefined' && window.__applySwitchedViewport) {
      window.__applySwitchedViewport(targetViewport);
    }
    setShowTrash(false);
  }, [setShowTrash]);

  useEffect(() => {
    if (!showTrash) return;
    function onKey(e) {
      if (e.key === 'Escape') {
        if (selectedIds.size > 0) { setSelectedIds(new Set()); return; }
        if (multiDeleteMode) { setMultiDeleteMode(false); return; }
        handleClose();
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIds.size > 0) {
        e.preventDefault();
        handleDelete(null);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showTrash, handleClose, selectedIds]);

  // Document-level mouse handlers for box selection (works even when mouse leaves grid)
  useEffect(() => {
    if (!showTrash) return;
    function onMove(e) { handleGridMouseMove(e); }
    function onUp(e) { handleGridMouseUp(e); }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
  }, [showTrash, selectedIds]);

  function handleContextMenu(e, node) {
    e.stopPropagation();
    // If right-clicked node is selected, keep selection; otherwise select only this node
    if (!selectedIds.has(node.id)) {
      setSelectedIds(new Set([node.id]));
    }
    setCtxMenu({ x: e.clientX, y: e.clientY, node });
  }

  async function handleDelete(node) {
    const toDelete = selectedIds.size > 0
      ? nodes.filter(n => selectedIds.has(n.id))
      : [node];
    try {
      await useStore.getState().hardDeleteFromTrash(toDelete);
      const deletedIds = new Set(toDelete.map(n => n.id));
      setNodes(prev => prev.filter(n => !deletedIds.has(n.id)));
      setSelectedIds(new Set());
    } catch (err) {
      console.error('[TrashView] delete failed:', err);
    }
  }

  // ── Box selection ──
  function handleGridMouseDown(e) {
    window.getSelection()?.removeAllRanges();
    if (e.button !== 0) return;
    if (e.target.closest('[data-trash-card]')) return;
    const rect = gridRef.current.getBoundingClientRect();
    dragRef.current = {
      startClientX: e.clientX,
      startClientY: e.clientY,
      gridTop: rect.top,
      gridLeft: rect.left,
      moved: false,
    };
  }

  const _moveCountRef = useRef(0);
  const _justDraggedRef = useRef(false);
  function handleGridMouseMove(e) {
    if (!dragRef.current) return;
    const { startClientX, startClientY } = dragRef.current;
    const cx = e.clientX;
    const cy = e.clientY;
    if (!dragRef.current.moved && Math.abs(cx - startClientX) < 4 && Math.abs(cy - startClientY) < 4) return;
    dragRef.current.moved = true;
    const box = {
      x1: Math.min(startClientX, cx),
      y1: Math.min(startClientY, cy),
      x2: Math.max(startClientX, cx),
      y2: Math.max(startClientY, cy),
    };
    selBoxRef.current = box;
    setSelBox(box);
    _moveCountRef.current++;
    if (_moveCountRef.current % 500 === 0) {
    }
  }

  function handleGridMouseUp() {
    if (!dragRef.current) return;
    const box = selBoxRef.current;
    if (dragRef.current.moved && box) {
      const cardEls = gridRef.current.querySelectorAll('[data-trash-card]');
      const newIds = new Set(selectedIds);
      cardEls.forEach(el => {
        const id = el.getAttribute('data-trash-card');
        const r = el.getBoundingClientRect();
        const hit = r.left < box.x2 && r.right > box.x1 && r.top < box.y2 && r.bottom > box.y1;
        if (hit) newIds.add(id);
      });
      setSelectedIds(newIds);
    }
    dragRef.current = null;
    selBoxRef.current = null;
    setSelBox(null);
    if (box) _justDraggedRef.current = true;
  }

  function handleGridClick(e) {
    window.getSelection()?.removeAllRanges();
    if (!e.target.closest('[data-trash-card]')) {
      setSelectedIds(new Set());
    }
  }

  if (!showTrash) return null;

  return (
    <div
      style={{
        position: 'fixed', inset: 0, zIndex: 150,
        background: '#07070f',
        display: 'flex', flexDirection: 'column',
        animation: 'trashFadeIn 0.2s ease-out',
      }}
    >
      {/* Header */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '16px 24px',
        borderBottom: '1px solid #ffffff0a',
        flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ color: '#c0c0e0', fontSize: 18, fontWeight: 700 }}>Trash</span>
          <span style={{ color: '#505070', fontSize: 12 }}>
            {nodes.length} {nodes.length === 1 ? 'node' : 'nodes'}
          </span>
          <button
            onClick={() => { setMultiDeleteMode(v => !v); setSelectedIds(new Set()); }}
            style={{
              marginLeft: 4, padding: '4px 12px', borderRadius: 6,
              background: multiDeleteMode ? '#f8717128' : '#ffffff08',
              border: `1px solid ${multiDeleteMode ? '#f8717144' : '#ffffff12'}`,
              color: multiDeleteMode ? '#f87171' : '#8080b0',
              fontSize: 12, fontWeight: 600,
              cursor: 'pointer', transition: 'all 0.12s',
            }}
            onMouseEnter={e => { if (!multiDeleteMode) { e.currentTarget.style.borderColor = '#f38ba844'; e.currentTarget.style.color = '#f38ba8'; } }}
            onMouseLeave={e => { if (!multiDeleteMode) { e.currentTarget.style.borderColor = '#ffffff12'; e.currentTarget.style.color = '#8080b0'; } }}
          >
            {multiDeleteMode ? '退出多选' : '删除多个'}
          </button>
        </div>
        <button
          onClick={handleClose}
          style={{
            width: 28, height: 28, borderRadius: 6,
            background: '#ffffff08', border: '1px solid #ffffff12',
            color: '#8080b0', fontSize: 16, cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            transition: 'all 0.12s',
          }}
          onMouseEnter={e => { e.currentTarget.style.borderColor = '#f38ba844'; e.currentTarget.style.color = '#f38ba8'; }}
          onMouseLeave={e => { e.currentTarget.style.borderColor = '#ffffff12'; e.currentTarget.style.color = '#8080b0'; }}
        >
          ×
        </button>
      </div>

      {/* Grid */}
      <div
        ref={gridRef}
        onMouseDown={handleGridMouseDown}
        onClick={handleGridClick}
        style={{ flex: 1, overflowY: 'auto', padding: '20px 24px 20px 80px', position: 'relative', userSelect: 'none' }}
      >
        {loading && (
          <div style={{ color: '#505070', fontSize: 13, padding: 40, textAlign: 'center' }}>Loading...</div>
        )}
        {!loading && nodes.length === 0 && (
          <div style={{ color: '#505070', fontSize: 13, padding: 40, textAlign: 'center' }}>Trash is empty</div>
        )}
        {!loading && nodes.length > 0 && (
          <div style={{
            display: 'grid',
            gridTemplateColumns: `repeat(auto-fill, minmax(${CARD_W}px, 1fr))`,
            gap: 12,
          }}>
            {nodes.map(n => (
              <TrashCard
                key={n.id}
                node={n}
                onContextMenu={handleContextMenu}
                onClick={setExpandedNode}
                selected={selectedIds.has(n.id)}
                onSelect={() => setSelectedIds(prev => {
                  const s = new Set(prev);
                  if (s.has(n.id)) s.delete(n.id); else s.add(n.id);
                  return s;
                })}
                justDraggedRef={_justDraggedRef}
                multiDeleteMode={multiDeleteMode}
              />
            ))}
          </div>
        )}

        {/* Selection rectangle */}
        {selBox && (
          <div style={{
            position: 'fixed',
            left: selBox.x1, top: selBox.y1,
            width: selBox.x2 - selBox.x1,
            height: selBox.y2 - selBox.y1,
            border: '1px solid #fbbf2488',
            background: '#fbbf2412',
            pointerEvents: 'none',
            borderRadius: 2,
            zIndex: 155,
          }} />
        )}
      </div>

      {ctxMenu && (
        <TrashContextMenu
          position={ctxMenu}
          node={ctxMenu.node}
          onClose={() => setCtxMenu(null)}
          onDelete={handleDelete}
        />
      )}

      {expandedNode && (
        <TrashExpandedCard node={expandedNode} onClose={() => setExpandedNode(null)} />
      )}

      <style>{`
        @keyframes trashFadeIn {
          from { opacity: 0; }
          to { opacity: 1; }
        }
      `}</style>
    </div>
  );
}
