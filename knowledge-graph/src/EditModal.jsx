import { useState, useEffect, useRef, useCallback, memo } from 'react';
import { useStore } from './store';
import { renderMarkdown } from './lib/markdownRenderer';
import AutocompleteInput from './AutocompleteInput';
import TypeEditor from './TypeEditor';
import { getTypeColor } from './renderer/lodRenderer';

const AUTOSAVE_INTERVAL = 10000; // 10秒自动保存

function EditModal() {
  const editNodeId = useStore(s => s.editNodeId);
  const clearEditNodeId = useStore(s => s.clearEditNodeId);
  useStore(s => s.typeColors); // 订阅 type 颜色变化以触发重渲染

  // 精确 selector：只在 accentColor 实际变化时重渲染。
  // 避免自动保存 setNodes([...nodes]) 触发 EditModal 完整重渲染导致 textarea 失焦。
  const accentColor = useStore(s => {
    const n = s.nodes.find(nd => nd.id === s.editNodeId);
    return getTypeColor(n?.type);
  });

  // 本地表单状态
  const [name, setName] = useState('');
  const [summary, setSummary] = useState('');
  const [summaryHtml, setSummaryHtml] = useState('');
  const [concept, setConcept] = useState('');
  const [details, setDetails] = useState('');
  const [type, setType] = useState('');
  const [typeEditorOpen, setTypeEditorOpen] = useState(false);
  const [tags, setTags] = useState([]);
  const [editMode, setEditMode] = useState('split'); // 'edit' | 'preview' | 'split'

  const detailsRef = useRef(null);
  const autoSaveTimerRef = useRef(null);
  const autoSaveStatusElRef = useRef(null); // 状态文字直接 DOM 操作，不走 React state

  // dirty 用 ref：auto-save 读写不触发重渲染，不偷焦点
  const dirtyRef = useRef(false);

  // latest-ref：每次 render 同步更新，interval / handleClose 读到的永远是最新表单值
  const formRef = useRef(null);
  formRef.current = { editNodeId, name, summary, summaryHtml, concept, details, type, tags };

  // 每次editNodeId变化时从后端fetch最新节点数据，填入表单
  useEffect(() => {
    if (!editNodeId) return;
    fetch(`/api/nodes/${editNodeId}`)
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(data => {
        setName(data.name ?? '');
        setSummary(data.summary ?? '');
        setSummaryHtml(data.summaryHtml ?? '');
        setConcept(data.concept ?? '');
        setDetails(data.detail ?? '');
        setType(data.type ?? '');
        setTags(data.tags ? data.tags.split(',').map(t => t.trim()).filter(Boolean) : []);
        dirtyRef.current = false;
      })
      .catch(err => console.error('[EditModal] fetch node failed:', err));
  }, [editNodeId]);

  // 标记dirty（写 ref，不触发重渲染）
  const markDirty = useCallback(() => {
    dirtyRef.current = true;
  }, []);

  // 自动保存：每10秒PATCH后端，走executor保证串行。
  // interval 只创建一次（空依赖），回调从 formRef / dirtyRef 读最新值——
  // 用户持续打字时计时器不会被重置，每 10 秒固定触发。
  // 状态文字走直接 DOM 操作，dirty 走 ref——整个流程零 React 重渲染，不偷焦点。
  useEffect(() => {
    const setStatusText = (text) => {
      if (autoSaveStatusElRef.current) autoSaveStatusElRef.current.textContent = text;
    };
    autoSaveTimerRef.current = setInterval(() => {
      const f = formRef.current;
      if (!f || !f.editNodeId || !dirtyRef.current) return;
      const nodeId = f.editNodeId;
      setStatusText('Auto-saving...');
      const body = {
        name: f.name,
        summary: f.summary,
        summaryHtml: f.summaryHtml,
        concept: f.concept,
        detail: f.details,
        type: f.type,
        tags: f.tags.join(','),
      };
      const formData = { name: f.name, type: f.type, summary: f.summary, summaryHtml: f.summaryHtml, concept: f.concept, detail: f.details, tags: f.tags.join(',') };
      window.__executor.enqueue({
        id: 'edit-autosave',
        execute: () => fetch(`/api/nodes/${nodeId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        onSuccess: () => {
          // 更新store中的节点数据：直接mutate原对象，避免D3 data join绑定旧引用
          const currentNodes = useStore.getState().nodes;
          const targetNode = currentNodes.find(n => n.id === nodeId);
          if (targetNode) {
            targetNode.name = f.name;
            targetNode.summary = f.summary;
            targetNode.summaryHtml = f.summaryHtml;
            targetNode.concept = f.concept;
            targetNode.detail = f.details;
            targetNode.type = f.type;
            targetNode.tags = f.tags.join(',');
          }
          useStore.getState().setNodes([...currentNodes]);
          window.__invalidateCardCache?.(nodeId);
          // 入栈或更新栈顶：保证一个编辑会话一条action
          useStore.getState().upsertEditAction(nodeId, formData);
          dirtyRef.current = false;
          setStatusText('Saved');
          setTimeout(() => setStatusText(''), 2000);
        },
        onError: (err) => {
          console.error('[EditModal] autosave failed:', err);
          setStatusText('');
          // toast提示用户自动保存失败
          const toast = document.createElement('div');
          toast.textContent = '自动保存失败，请检查网络连接';
          toast.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:9999;background:#f38ba8;color:#1e1e2e;padding:8px 16px;border-radius:6px;font-size:13px;font-family:system-ui,sans-serif;opacity:0;transition:opacity 0.3s;pointer-events:none;';
          document.body.appendChild(toast);
          requestAnimationFrame(() => { toast.style.opacity = '1'; });
          setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 300); }, 3000);
        },
      });
    }, AUTOSAVE_INTERVAL);
    return () => clearInterval(autoSaveTimerRef.current);
  }, []);

  // 退出（保存并关闭），走executor保证串行。
  // 从 formRef / dirtyRef 读最新值，不依赖表单 state，不因按键重建。
  const handleClose = useCallback(() => {
    const f = formRef.current;
    const nodeId = f.editNodeId;
    const formData = { name: f.name, type: f.type, summary: f.summary, summaryHtml: f.summaryHtml, concept: f.concept, detail: f.details, tags: f.tags.join(',') };
    if (dirtyRef.current) {
      const body = {
        name: f.name,
        summary: f.summary,
        summaryHtml: f.summaryHtml,
        concept: f.concept,
        detail: f.details,
        type: f.type,
        tags: f.tags.join(','),
      };
      window.__executor.enqueue({
        id: 'edit-close',
        execute: () => fetch(`/api/nodes/${nodeId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        onSuccess: () => {
          // 更新store中的节点数据
          const currentNodes = useStore.getState().nodes;
          const targetNode = currentNodes.find(n => n.id === nodeId);
          if (targetNode) {
            targetNode.name = f.name;
            targetNode.summary = f.summary;
            targetNode.summaryHtml = f.summaryHtml;
            targetNode.concept = f.concept;
            targetNode.detail = f.details;
            targetNode.type = f.type;
            targetNode.tags = f.tags.join(',');
          }
          useStore.getState().setNodes([...currentNodes]);
          window.__invalidateCardCache?.(nodeId);
          // 入栈或更新栈顶
          useStore.getState().upsertEditAction(nodeId, formData);
          clearEditNodeId();
        },
        onError: (err) => {
          console.error('[EditModal] final save failed:', err);
          // PATCH失败：编辑框保持打开，用户可重试
        },
      });
    } else {
      // 无修改，直接关闭
      clearEditNodeId();
    }
  }, [clearEditNodeId]);

  // Esc关闭。Ctrl+Z/Y 由 App.jsx 全局 handler 通过 editNodeId early return 跳过。
  // 注意：不要在这里用 stopPropagation 拦截——全局 handler 先注册且调用
  // stopImmediatePropagation()，这里的 listener 不会执行。
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleClose]);

  if (!editNodeId) return null;

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 1000,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'rgba(3, 5, 12, 0.82)',
      backdropFilter: 'blur(6px)',
      animation: 'editModalFadeIn 0.25s ease-out',
    }}>
      {/* 模态窗口 */}
      <div style={{
        width: '92vw', height: '94vh',
        display: 'flex',
        background: '#0a0d17',
        border: `1px solid ${accentColor}22`,
        borderRadius: '14px',
        boxShadow: `0 0 60px ${accentColor}0f, 0 8px 40px rgba(0,0,0,0.5)`,
        overflow: 'hidden',
        animation: 'editModalSlideIn 0.3s cubic-bezier(0.22, 1, 0.36, 1)',
      }}>
        {/* ===== 左侧：元数据面板 ===== */}
        <aside style={{
          width: '280px', minWidth: '280px',
          background: '#0b101d',
          borderRight: `1px solid ${accentColor}15`,
          padding: '28px 22px',
          display: 'flex', flexDirection: 'column', gap: '16px',
          overflowY: 'auto',
        }}>
          {/* Name */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
            <label style={{ fontSize: '10px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '1.4px', color: '#3d4f66' }}>Name</label>
            <input
              value={name}
              onChange={e => { setName(e.target.value); markDirty(); }}
              style={{
                width: '100%', background: '#0e1424', border: `1px solid #1a2340`, color: '#dce4f0',
                padding: '10px 13px', borderRadius: '6px', fontSize: '14px', outline: 'none',
                transition: 'border-color 180ms ease, box-shadow 180ms ease',
              }}
              onFocus={e => { e.target.style.borderColor = accentColor; e.target.style.boxShadow = `0 0 0 3px ${accentColor}18`; }}
              onBlur={e => { e.target.style.borderColor = '#1a2340'; e.target.style.boxShadow = 'none'; }}
            />
          </div>

          {/* Summary */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', flex: '0 0 auto' }}>
            <label style={{ fontSize: '10px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '1.4px', color: '#3d4f66' }}>Summary</label>
            <textarea
              value={summary}
              onChange={e => { setSummary(e.target.value); markDirty(); }}
              rows={4}
              placeholder="一到两句话摘要..."
              style={{
                width: '100%', background: '#0e1424', border: `1px solid #1a2340`, color: '#dce4f0',
                padding: '10px 13px', borderRadius: '6px', fontSize: '13px', lineHeight: 1.55,
                resize: 'vertical', outline: 'none', fontFamily: 'Inter, sans-serif',
                transition: 'border-color 180ms ease, box-shadow 180ms ease',
              }}
              onFocus={e => { e.target.style.borderColor = accentColor; e.target.style.boxShadow = `0 0 0 3px ${accentColor}18`; }}
              onBlur={e => { e.target.style.borderColor = '#1a2340'; e.target.style.boxShadow = 'none'; }}
            />
          </div>

          {/* Summary HTML */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', flex: '0 0 auto' }}>
            <label style={{ fontSize: '10px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '1.4px', color: '#3d4f66' }}>Summary HTML</label>
            <textarea
              value={summaryHtml}
              onChange={e => { setSummaryHtml(e.target.value); markDirty(); }}
              rows={5}
              placeholder="可选：HTML 格式的可视化摘要，渲染在画布卡片上..."
              style={{
                width: '100%', background: '#0e1424', border: `1px solid #1a2340`, color: '#dce4f0',
                padding: '10px 13px', borderRadius: '6px', fontSize: '13px', lineHeight: 1.55,
                resize: 'vertical', outline: 'none', fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
                transition: 'border-color 180ms ease, box-shadow 180ms ease',
              }}
              onFocus={e => { e.target.style.borderColor = accentColor; e.target.style.boxShadow = `0 0 0 3px ${accentColor}18`; }}
              onBlur={e => { e.target.style.borderColor = '#1a2340'; e.target.style.boxShadow = 'none'; }}
            />
          </div>

          {/* Concept */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', flex: '1' }}>
            <label style={{ fontSize: '10px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '1.4px', color: '#3d4f66' }}>Concept</label>
            <textarea
              value={concept}
              onChange={e => { setConcept(e.target.value); markDirty(); }}
              rows={6}
              placeholder="核心概念阐述..."
              style={{
                width: '100%', flex: '1', minHeight: '120px',
                background: '#0e1424', border: `1px solid #1a2340`, color: '#dce4f0',
                padding: '10px 13px', borderRadius: '6px', fontSize: '13px', lineHeight: 1.55,
                resize: 'vertical', outline: 'none', fontFamily: 'Inter, sans-serif',
                transition: 'border-color 180ms ease, box-shadow 180ms ease',
              }}
              onFocus={e => { e.target.style.borderColor = accentColor; e.target.style.boxShadow = `0 0 0 3px ${accentColor}18`; }}
              onBlur={e => { e.target.style.borderColor = '#1a2340'; e.target.style.boxShadow = 'none'; }}
            />
          </div>

          {/* Type */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
            <label style={{ fontSize: '10px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '1.4px', color: '#3d4f66' }}>Type</label>
            <div style={{ display: 'flex', gap: '6px', alignItems: 'flex-start' }}>
              <div style={{ flex: 1 }}>
                <AutocompleteInput
                  mode="single"
                  value={type}
                  onChange={v => { setType(v); markDirty(); }}
                  fetchCandidates={async () => {
                    const pid = useStore.getState().currentProjectionId;
                    const res = await fetch(`/api/node-types?projectionId=${encodeURIComponent(pid)}`);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    return res.json();
                  }}
                  placeholder="选择或输入类型..."
                  accentColor={accentColor}
                  createEndpoint="/api/node-types"
                />
              </div>
              <button
                onClick={() => setTypeEditorOpen(true)}
                disabled={!type}
                title={type ? 'Edit type color' : '请先在左侧输入类型'}
                style={{
                  width: '38px', height: '38px', flexShrink: 0,
                  background: '#0e1424', border: '1px solid #1a2340', borderRadius: '6px',
                  color: '#6b7d99', fontSize: '16px',
                  cursor: type ? 'pointer' : 'not-allowed',
                  opacity: type ? 1 : 0.35,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  transition: 'all 180ms ease',
                }}
                onMouseEnter={e => { if (!type) return; e.target.style.borderColor = accentColor; e.target.style.color = accentColor; }}
                onMouseLeave={e => { if (!type) return; e.target.style.borderColor = '#1a2340'; e.target.style.color = '#6b7d99'; }}
              >
                <svg width="14" height="14" viewBox="0 0 18 18" fill="none">
                  <circle cx="9" cy="9" r="2.5" stroke="currentColor" strokeWidth="1.5"/>
                  <path d="M9 2v2M9 14v2M2 9h2M14 9h2M4.2 4.2l1.4 1.4M12.4 12.4l1.4 1.4M13.8 4.2l-1.4 1.4M5.6 12.4l-1.4 1.4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/>
                </svg>
              </button>
            </div>
          </div>

          {/* Tags */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
            <label style={{ fontSize: '10px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '1.4px', color: '#3d4f66' }}>Tags</label>
            <AutocompleteInput
              mode="multi"
              value={tags}
              onChange={v => { setTags(v); markDirty(); }}
              fetchCandidates={async () => {
                const res = await fetch('/api/tags');
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.json();
              }}
              placeholder="添加标签..."
              accentColor={accentColor}
              createEndpoint="/api/tags"
            />
          </div>

          {/* Cancel 按钮：放弃本次编辑，PATCH后端恢复原始值，恢复到打开编辑框前的状态 */}
          <button
            onClick={async () => {
              // 没有修改 → 直接关闭，不弹对话框
              if (!dirtyRef.current) { clearEditNodeId(); return; }
              const st = useStore.getState();
              const original = st._editOriginalNode;
              if (!original) { clearEditNodeId(); return; }
              const confirmed = await st._showConfirmDialog(
                '放弃编辑',
                '所有修改都会丢失，确认退出吗？'
              );
              if (!confirmed) return;
              const body = {
                name: original.oldName,
                summary: original.oldSummary,
                summaryHtml: original.oldSummaryHtml,
                concept: original.oldConcept,
                detail: original.oldDetail,
                type: original.oldType,
                tags: original.oldTags,
              };
              window.__executor.enqueue({
                id: 'edit-cancel',
                execute: () => fetch(`/api/nodes/${editNodeId}`, {
                  method: 'PATCH',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(body),
                }),
                onSuccess: () => {
                  const currentNodes = useStore.getState().nodes;
                  const targetNode = currentNodes.find(n => n.id === editNodeId);
                  if (targetNode) {
                    targetNode.name = original.oldName;
                    targetNode.type = original.oldType;
                    targetNode.summary = original.oldSummary;
                    targetNode.summaryHtml = original.oldSummaryHtml;
                    targetNode.concept = original.oldConcept;
                    targetNode.detail = original.oldDetail;
                    targetNode.tags = original.oldTags;
                    st.setNodes([...currentNodes]);
                    window.__invalidateCardCache?.(editNodeId);
                  }
                  clearEditNodeId();
                },
                onError: (err) => {
                  console.error('[EditModal] cancel restore failed:', err);
                  // PATCH失败：编辑框保持打开，用户可重试
                },
              });
            }}
            style={{
              width: '100%', padding: '10px 0', border: `1px solid ${accentColor}30`, borderRadius: '6px',
              fontSize: '13px', fontWeight: 500, cursor: 'pointer', color: '#6b7d99',
              background: 'transparent',
              transition: 'all 180ms ease',
            }}
            onMouseEnter={e => { e.target.style.borderColor = accentColor; e.target.style.color = '#a0a0d0'; }}
            onMouseLeave={e => { e.target.style.borderColor = `${accentColor}30`; e.target.style.color = '#6b7d99'; }}
          >
            Cancel
          </button>

          {/* 关闭按钮 */}
          <button
            onClick={handleClose}
            style={{
              width: '100%', padding: '11px 0', border: 'none', borderRadius: '6px',
              fontSize: '14px', fontWeight: 600, cursor: 'pointer', color: '#0a1410',
              background: `linear-gradient(135deg, ${accentColor}dd 0%, ${accentColor}99 100%)`,
              boxShadow: `0 2px 12px ${accentColor}30`,
              transition: 'all 280ms cubic-bezier(0.4,0,0.2,1)',
              letterSpacing: '0.4px',
            }}
            onMouseEnter={e => { e.target.style.boxShadow = `0 4px 22px ${accentColor}50`; e.target.style.transform = 'translateY(-1px)'; }}
            onMouseLeave={e => { e.target.style.boxShadow = `0 2px 12px ${accentColor}30`; e.target.style.transform = 'none'; }}
          >
            Save &amp; Close
          </button>

          {/* 自动保存状态：直接 DOM 操作，不走 React state，不触发重渲染 */}
          <div ref={autoSaveStatusElRef} style={{ fontSize: '10px', color: '#3d4f66', textAlign: 'center', minHeight: '14px' }} />
        </aside>

        {/* ===== 右侧：Markdown编辑器 ===== */}
        <main style={{ flex: 1, display: 'flex', flexDirection: 'column', background: '#070b14', minWidth: 0 }}>
          {/* 工具栏 */}
          <div style={{
            display: 'flex', gap: '6px', padding: '14px 24px',
            borderBottom: `1px solid ${accentColor}12`,
            alignItems: 'center', background: 'rgba(11,16,29,0.6)',
          }}>
            <button
              onClick={() => setEditMode('edit')}
              style={{
                background: editMode === 'edit' ? '#131d33' : 'transparent',
                border: editMode === 'edit' ? `1px solid ${accentColor}30` : '1px solid transparent',
                color: editMode === 'edit' ? accentColor : '#6b7d99',
                padding: '7px 15px', borderRadius: '6px', fontSize: '12.5px', cursor: 'pointer',
                transition: 'all 180ms ease',
              }}
            >Edit</button>
            <button
              onClick={() => setEditMode('preview')}
              style={{
                background: editMode === 'preview' ? '#131d33' : 'transparent',
                border: editMode === 'preview' ? `1px solid ${accentColor}30` : '1px solid transparent',
                color: editMode === 'preview' ? accentColor : '#6b7d99',
                padding: '7px 15px', borderRadius: '6px', fontSize: '12.5px', cursor: 'pointer',
                transition: 'all 180ms ease',
              }}
            >Preview</button>
            <button
              onClick={() => setEditMode('split')}
              style={{
                background: editMode === 'split' ? '#131d33' : 'transparent',
                border: editMode === 'split' ? `1px solid ${accentColor}30` : '1px solid transparent',
                color: editMode === 'split' ? accentColor : '#6b7d99',
                padding: '7px 15px', borderRadius: '6px', fontSize: '12.5px', cursor: 'pointer',
                transition: 'all 180ms ease',
              }}
            >Split</button>
            <span style={{ flex: 1 }} />
            <span style={{ fontSize: '11px', color: '#3d4f66' }}>Markdown</span>
          </div>

          {/* 编辑/预览区 */}
          <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
            {/* 编辑面板 */}
            {(editMode === 'edit' || editMode === 'split') && (
              <div style={{
                flex: editMode === 'split' ? 1 : undefined,
                width: editMode === 'edit' ? '100%' : undefined,
                padding: '28px 32px', overflowY: 'auto', minWidth: 0,
              }}>
                <textarea
                  ref={detailsRef}
                  value={details}
                  onChange={e => { setDetails(e.target.value); markDirty(); }}
                  placeholder="# Details\n\n在这里写详细内容..."
                  style={{
                    width: '100%', height: '100%', background: 'transparent', border: 'none',
                    color: '#dce4f0', fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
                    fontSize: '13.5px', lineHeight: 1.75, resize: 'none', outline: 'none',
                    whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
                    caretColor: accentColor,
                  }}
                />
              </div>
            )}

            {/* 预览面板 */}
            {(editMode === 'preview' || editMode === 'split') && (
              <div style={{
                flex: editMode === 'split' ? 1 : undefined,
                width: editMode === 'preview' ? '100%' : undefined,
                padding: '28px 32px',
                borderLeft: editMode === 'split' ? `1px solid ${accentColor}10` : 'none',
                overflowY: 'auto', minWidth: 0,
                color: '#dce4f0', fontSize: '14px', lineHeight: 1.7,
                background: 'rgba(11,16,29,0.3)',
              }}>
                <div
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(details) }}
                />
              </div>
            )}
          </div>
        </main>
      </div>

      {/* TypeEditor弹窗 */}
      {typeEditorOpen && (
        <TypeEditor
          typeName={type || null}
          accentColor={accentColor}
          onClose={() => setTypeEditorOpen(false)}
          onTypeChanged={() => {
            // Type列表可能变了，下次打开AutocompleteInput时会重新fetch
          }}
        />
      )}

      {/* 注入动画keyframes */}
      <style>{`
        @keyframes editModalFadeIn {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        @keyframes editModalSlideIn {
          from { opacity: 0; transform: scale(0.96) translateY(12px); }
          to { opacity: 1; transform: scale(1) translateY(0); }
        }
      `}</style>
    </div>
  );
}

export default memo(EditModal);
