// src/FloatingToolbar.jsx
// 左侧浮动工具栏：垂直排列的小按钮，点击后弹出对应窗口
//
// ── 设置面板设计规则（重要） ──────────────────────────────────────────────
// 1. 任何新设置字段必须同时加入 Global 面板（SettingsContent），
//    全局值是唯一默认来源，所有字段在 Global 面板必须始终可见（无前置条件）。
// 2. Per-projection 面板（ProjectionContent）可以有前置条件，
//    但必须用 InheritedField 包裹控件（提供 Reset 按钮 + 来源链渲染）。
// 3. 这条规则不限于 rendering 设置，适用于所有通过 settings 继承链管理的字段。
// ────────────────────────────────────────────────────────────────────────
import { useState, useEffect, useCallback, useRef } from 'react';
import { useStore } from './store';
import { saveViewportMap } from './persistence';
import AutocompleteInput from './AutocompleteInput';
import CreateProjectionModal from './CreateProjectionModal';
import { validateSatelliteConstraints } from './layout/schematic';

const ACCENT = '#7b8cff';
const BTN_SIZE = 44;
const GAP = 6;

// ── 单色SVG图标 ────────────────────────────────────────────────────────────
const ICONS = {
  projection: (color) => (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
      <circle cx="9" cy="9" r="6" stroke={color} strokeWidth="1.5"/>
      <circle cx="9" cy="9" r="2" fill={color}/>
    </svg>
  ),
  search: (color) => (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
      <circle cx="7.5" cy="7.5" r="4.5" stroke={color} strokeWidth="1.5"/>
      <line x1="11" y1="11" x2="15" y2="15" stroke={color} strokeWidth="1.5" strokeLinecap="round"/>
    </svg>
  ),
  settings: (color) => (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
      <circle cx="9" cy="9" r="2.5" stroke={color} strokeWidth="1.5"/>
      <path d="M9 2v2M9 14v2M2 9h2M14 9h2M4.2 4.2l1.4 1.4M12.4 12.4l1.4 1.4M13.8 4.2l-1.4 1.4M5.6 12.4l-1.4 1.4" stroke={color} strokeWidth="1.2" strokeLinecap="round"/>
    </svg>
  ),
  backup: (color) => (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
      <rect x="3" y="3" width="12" height="12" rx="2" stroke={color} strokeWidth="1.5"/>
      <rect x="5" y="10" width="8" height="3" rx="1" stroke={color} strokeWidth="1.2"/>
      <line x1="6" y1="6" x2="12" y2="6" stroke={color} strokeWidth="1.2" strokeLinecap="round"/>
      <line x1="6" y1="8" x2="10" y2="8" stroke={color} strokeWidth="1.2" strokeLinecap="round"/>
    </svg>
  ),
};

// ── 工具栏按钮 ─────────────────────────────────────────────────────────────
function ToolbarButton({ iconId, label, active, onClick }) {
  const color = active ? ACCENT : '#8080b0';
  return (
    <button
      onClick={onClick}
      title={label}
      style={{
        width: BTN_SIZE, height: BTN_SIZE,
        borderRadius: 10, border: 'none',
        background: active ? `${ACCENT}22` : '#1a1a3a',
        border: `1px solid ${active ? `${ACCENT}55` : '#ffffff12'}`,
        color, fontSize: 18, cursor: 'pointer',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        transition: 'all 0.15s',
        boxShadow: active ? `0 0 12px ${ACCENT}20` : 'none',
      }}
      onMouseEnter={e => {
        if (!active) {
          e.currentTarget.style.background = '#ffffff0a';
          e.currentTarget.style.borderColor = '#ffffff22';
          e.currentTarget.style.color = '#c0c0e0';
          e.currentTarget.querySelector('svg').style.color = '#c0c0e0';
        }
      }}
      onMouseLeave={e => {
        if (!active) {
          e.currentTarget.style.background = '#1a1a3a';
          e.currentTarget.style.borderColor = '#ffffff12';
          e.currentTarget.style.color = '#8080b0';
          e.currentTarget.querySelector('svg').style.color = '#8080b0';
        }
      }}
    >
      {ICONS[iconId] ? ICONS[iconId](color) : iconId}
    </button>
  );
}

// ── 浮动窗口容器 ───────────────────────────────────────────────────────────
function FloatingPanel({ title, children, onClose, position, keepOpen }) {
  const panelRef = useRef(null);

  // 点击外部关闭（但keepOpen模式下不自动关闭）
  useEffect(() => {
    if (keepOpen) return;
    function handleClickOutside(e) {
      if (panelRef.current && !panelRef.current.contains(e.target)) {
        // 检查是否点击了工具栏按钮（按钮的onClick会处理）
        if (e.target.closest('[data-toolbar-btn]')) return;
        // 从面板内启动的 portal 弹层（如 CreateProjectionModal）挂在 body 上，
        // DOM 上不在 panelRef 内，须视为面板内部交互
        if (e.target.closest('[data-kg-portal]')) return;
        onClose();
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [onClose, keepOpen]);

  return (
    <div
      ref={panelRef}
      style={{
        position: 'fixed',
        left: position.x,
        top: position.y,
        width: 300,
        maxHeight: 500,
        zIndex: 300,
        background: 'linear-gradient(160deg, var(--panel-bg-start, #16162eF8), var(--panel-bg-end, #0e0e1eF8))',
        border: `1px solid ${ACCENT}30`,
        borderRadius: 10,
        boxShadow: `0 8px 40px rgba(0,0,0,0.5), 0 0 0 1px ${ACCENT}10`,
        backdropFilter: 'blur(12px)',
        display: 'flex', flexDirection: 'column',
        overflow: 'hidden',
        animation: 'panelFadeIn 0.15s ease-out',
      }}
    >
      {/* 标题栏 */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '10px 12px',
        borderBottom: '1px solid #ffffff0a',
      }}>
        <span style={{ color: '#c0c0e0', fontSize: 12, fontWeight: 700, letterSpacing: '0.5px' }}>
          {title}
        </span>
        <button
          onClick={onClose}
          style={{
            width: 20, height: 20, borderRadius: 4,
            background: 'transparent', border: 'none',
            color: '#6060a0', fontSize: 14, cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
          onMouseEnter={e => e.currentTarget.style.color = '#f38ba8'}
          onMouseLeave={e => e.currentTarget.style.color = '#6060a0'}
        >
          ×
        </button>
      </div>

      {/* 内容 */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '12px' }}>
        {children}
      </div>

      <style>{`
        @keyframes panelFadeIn {
          from { opacity: 0; transform: translateX(-8px); }
          to { opacity: 1; transform: translateX(0); }
        }
      `}</style>
    </div>
  );
}

// ── Projection 窗口内容 ────────────────────────────────────────────────────
function ProjectionContent({ onClose }) {
  const currentProjectionId = useStore(s => s.currentProjectionId);
  const switchProjection = useStore(s => s.switchProjection);
  const setShowTrash = useStore(s => s.setShowTrash);
  const projectionSettings = useStore(s => s.projectionSettings);
  const resolvedProjectionSettings = useStore(s => s.resolvedProjectionSettings);
  const projectionSettingsConfig = useStore(s => s.projectionSettingsConfig);
  const projectionSettingsChain = useStore(s => s.projectionSettingsChain);
  const projectionSettingsProvenance = useStore(s => s.projectionSettingsProvenance);
  const beginProjectionSettings = useStore(s => s.beginProjectionSettings);
  const updateProjectionSettings = useStore(s => s.updateProjectionSettings);
  const commitProjectionSettingOverride = useStore(s => s.commitProjectionSettingOverride);
  const clearProjectionSettingOverride = useStore(s => s.clearProjectionSettingOverride);
  const commitProjectionSettingsParent = useStore(s => s.commitProjectionSettingsParent);
  const _pendingOpenSettings = useStore(s => s._pendingOpenSettings);
  const setPendingOpenSettings = useStore(s => s.setPendingOpenSettings);
  const edges = useStore(s => s.edges);
  const undoRedoVersion = useStore(s => s.undoRedoVersion);
  const projectionMRU = useStore(s => s.projectionMRU);
  const [projections, setProjections] = useState([
    { id: 'default', name: 'Default' },
  ]);
  const [showCreate, setShowCreate] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [pendingParentId, setPendingParentId] = useState(null);
  const settingsSnapshotRef = useRef({}); // 打开设置面板时的 resolvedProjectionSettings 快照，用于失败回滚
  const [hoveredId, setHoveredId] = useState(null);       // 当前悬停的 projection 行（控制删除按钮显隐）
  const [actionError, setActionError] = useState(null);   // projection 操作失败反馈（如删除失败）
  const [renameValue, setRenameValue] = useState('');     // 重命名输入框的本地值
  const [renameSaving, setRenameSaving] = useState(false);
  const [descValue, setDescValue] = useState('');         // description textarea 的本地值
  const [descSaving, setDescSaving] = useState(false);
  // Refs 始终持有最新值，供卸载时的 cleanup 提交使用（闭包捕获的是初始渲染值，不可靠）
  const renameValueRef = useRef('');
  const descValueRef = useRef('');
  renameValueRef.current = renameValue;
  descValueRef.current = descValue;
  // 打开设置时记录的原始值，cleanup 据此判断是否真的有未保存的改动
  const originalNameRef = useRef('');
  const originalDescRef = useRef('');
  // 正在编辑的 projection ID：cleanup 必须用它而非 currentProjectionId，
  // 否则"编辑 A → 切换到 B → 关面板"会把 A 的改动错写到 B。
  const editProjectionIdRef = useRef(null);

  // 初次加载 + 每次 undo/redo 后刷新列表（projection-create 的 undo/redo 会增删 projection）
  useEffect(() => {
    fetch('/api/projections')
      .then(r => r.json())
      .then(data => { if (Array.isArray(data) && data.length > 0) setProjections(data); })
      .catch(() => {});
  }, [undoRedoVersion]);

  // undo/redo projection-settings 后自动弹出设置面板
  useEffect(() => {
    if (_pendingOpenSettings) {
      beginProjectionSettings();
      setShowSettings(true);
      setPendingOpenSettings(false);
    }
  }, [_pendingOpenSettings]);

  // 卸载时兜底提交：面板被外部关闭（点工具栏按钮/点面板外）时 onBlur 不触发，
  // 用 ref 中的最新值与原始值比较，有差异则 fire-and-forget PATCH。
  // 必须用 editProjectionIdRef（打开设置时的 projection），而非 currentProjectionId，
  // 避免"编辑 A → 切换到 B → 关面板"把 A 的改动错写到 B。
  useEffect(() => {
    return () => {
      const projId = editProjectionIdRef.current;
      if (!projId) return;
      const name = renameValueRef.current.trim();
      const desc = descValueRef.current.trim();
      const body = {};
      if (name && name !== originalNameRef.current) body.name = name;
      if (desc !== originalDescRef.current) body.description = desc;
      if (Object.keys(body).length > 0) {
        fetch(`/api/projections/${encodeURIComponent(projId)}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }).catch(() => {});
      }
    };
  }, []);

  function openSettings() {
    beginProjectionSettings();
    settingsSnapshotRef.current = { ...useStore.getState().resolvedProjectionSettings };
    const current = projections.find(p => p.id === currentProjectionId);
    setRenameValue(current?.name ?? '');
    setDescValue(current?.description ?? '');
    originalNameRef.current = current?.name ?? '';
    originalDescRef.current = current?.description ?? '';
    editProjectionIdRef.current = currentProjectionId;
    setShowSettings(true);
  }

  function closeSettings() {
    // 显式提交：点 Back 时 textarea 可能已失焦（blur 已触发），也可能没有（如直接点按钮）。
    // commitRename/commitDescription 内部有"值未变则跳过"的守卫，重复调用安全。
    commitRename();
    commitDescription();
    setShowSettings(false);
  }

  function previewSetting(key, value) {
    useStore.setState(state => ({
      resolvedProjectionSettings: { ...state.resolvedProjectionSettings, [key]: value },
    }));
  }

  function commitSetting(key) {
    const current = useStore.getState().resolvedProjectionSettings[key];
    const previousValue = settingsSnapshotRef.current[key];
    // 更新快照中的值，防止同一次设置会话中重复拖动同一滑块时用过期旧值
    settingsSnapshotRef.current[key] = current;
    commitProjectionSettingOverride(key, current, previousValue);
  }

  async function handleMappingChange(type, semantic) {
    const current = useStore.getState().resolvedProjectionSettings.relTypeMapping ?? {};
    const newMapping = { ...current, [type]: semantic };

    // 卫星违规检测：映射变更引入 satellite 语义时，检查当前边是否违反约束
    const hasSatellite = Object.values(newMapping).some(v => v === 'satellite' || v === 'satellite-reverse');
    if (hasSatellite) {
      const currentEdges = useStore.getState().edges;
      const currentNodes = useStore.getState().nodes;
      const nameResolver = (id) => currentNodes.find(n => n.id === id)?.name ?? id;
      const warnings = validateSatelliteConstraints(currentEdges, newMapping, nameResolver);
      if (warnings.length > 0) {
        const confirmed = await useStore.getState()._showConfirmDialog(
          '布局约束警告',
          `以下卫星布局违规将被 best-effort 处理：\n\n${warnings.join('\n')}\n\n继续应用此映射？`
        );
        if (!confirmed) return;
      }
    }

    const oldMapping = settingsSnapshotRef.current.relTypeMapping;
    settingsSnapshotRef.current.relTypeMapping = newMapping;
    useStore.setState(state => ({
      resolvedProjectionSettings: { ...state.resolvedProjectionSettings, relTypeMapping: newMapping },
    }));
    commitProjectionSettingOverride('relTypeMapping', newMapping, oldMapping);
  }

  function handleMappingResetType(type) {
    const current = useStore.getState().resolvedProjectionSettings.relTypeMapping ?? {};
    const newMapping = { ...current };
    delete newMapping[type];
    const oldMapping = settingsSnapshotRef.current.relTypeMapping;
    settingsSnapshotRef.current.relTypeMapping = newMapping;
    useStore.setState(state => ({
      resolvedProjectionSettings: { ...state.resolvedProjectionSettings, relTypeMapping: newMapping },
    }));
    if (Object.keys(newMapping).length === 0) {
      clearProjectionSettingOverride('relTypeMapping');
    } else {
      commitProjectionSettingOverride('relTypeMapping', newMapping, oldMapping);
    }
  }

  function settingState(key) {
    const isLocal = Object.prototype.hasOwnProperty.call(projectionSettingsConfig.localOverrides ?? {}, key);
    const source = projectionSettingsProvenance[key];
    return {
      isLocal,
      title: isLocal
        ? `Local override in this projection. Reset restores the inherited value.`
        : `Inherited from ${source?.name ?? 'Global'}. Editing creates a local override.`,
      onReset: isLocal ? () => clearProjectionSettingOverride(key) : null,
    };
  }

  const showTrash = useStore(s => s.showTrash);

  function handleProjectionClick(id) {
    const fromTrash = showTrash;
    if (fromTrash) setShowTrash(false);
    switchProjection(id, { skipSaveViewport: fromTrash });
  }

  // 永久删除 projection：不可撤销。先确认，再自动备份（安全网），备份成功后才删除；备份失败则中止。
  // 删除本身不入 undo 栈；列表通过本地 setProjections 更新（删除不走 undoRedoVersion）。
  async function handleDelete(p) {
    setActionError(null);
    const sure = await useStore.getState()._showConfirmDialog(
      '永久删除投影',
      `确定要永久删除「${p.name}」吗？此操作不可撤销。删除前会自动创建一次完整备份（可从备份恢复）。`
    );
    if (!sure) return;
    try {
      const backupRes = await fetch('/api/backup', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auto: true }),
      });
      if (!backupRes.ok) throw new Error(`备份失败（HTTP ${backupRes.status}），已中止删除`);
      const delRes = await fetch(`/api/projections/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
      if (!delRes.ok) {
        const errBody = await delRes.json().catch(() => ({}));
        throw new Error(errBody.error || `删除失败（HTTP ${delRes.status}）`);
      }
      setProjections(prev => prev.filter(x => x.id !== p.id));
      // 被删投影可能是当前投影的 settings parent：服务端已把继承链重接到上一层，
      // 主动重拉当前投影设置以同步前端（否则要等手动刷新才看到继承链变化）。
      useStore.getState().loadProjectionSettings();
    } catch (err) {
      console.error('[FloatingToolbar] delete projection failed:', err);
      setActionError(err.message || '删除失败');
    }
  }

  // 归档/恢复 projection：仅切换 archived 标志，无其他副作用；可逆，故不入 undo 栈、无需确认。
  async function handleToggleArchive(p, archive) {
    setActionError(null);
    try {
      const res = await fetch(`/api/projections/${encodeURIComponent(p.id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: archive }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `操作失败（HTTP ${res.status}）`);
      }
      // 入栈（归档/恢复可撤销）：记录旧/新 archived，undo/redo 据此 PATCH 回去；列表由 undoRedoVersion refetch 刷新
      useStore.getState().pushSnapshot('projection-archive', {
        startPending: false,
        affected: [{ projectionId: p.id, name: p.name, oldArchived: !archive, newArchived: archive }],
      });
      setProjections(prev => prev.map(x => x.id === p.id ? { ...x, archived: archive } : x));
    } catch (err) {
      console.error('[FloatingToolbar] toggle archive failed:', err);
      setActionError(err.message || '操作失败');
    }
  }

  // 重命名 projection：PATCH name 字段，成功后更新本地列表。
  async function commitRename() {
    const trimmed = renameValue.trim();
    const current = projections.find(p => p.id === currentProjectionId);
    if (!trimmed || trimmed === current?.name) return;
    setRenameSaving(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/projections/${encodeURIComponent(currentProjectionId)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `重命名失败（HTTP ${res.status}）`);
      }
      setProjections(prev => prev.map(p => p.id === currentProjectionId ? { ...p, name: trimmed } : p));
      originalNameRef.current = trimmed;  // 已保存，cleanup 不再重复提交
    } catch (err) {
      console.error('[FloatingToolbar] rename projection failed:', err);
      setActionError(err.message || '重命名失败');
      setRenameValue(current?.name ?? '');
    } finally {
      setRenameSaving(false);
    }
  }

  // 更新 projection description：PATCH description 字段，成功后更新本地列表。
  async function commitDescription() {
    const current = projections.find(p => p.id === currentProjectionId);
    const trimmed = descValue.trim();
    if (trimmed === (current?.description ?? '')) return;
    setDescSaving(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/projections/${encodeURIComponent(currentProjectionId)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: trimmed }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `保存失败（HTTP ${res.status}）`);
      }
      setProjections(prev => prev.map(p => p.id === currentProjectionId ? { ...p, description: trimmed } : p));
      originalDescRef.current = trimmed;  // 已保存，cleanup 不再重复提交
    } catch (err) {
      console.error('[FloatingToolbar] update description failed:', err);
      setActionError(err.message || '保存失败');
      setDescValue(current?.description ?? '');
    } finally {
      setDescSaving(false);
    }
  }

  // ── Settings 子视图 ──
  if (showSettings) {
    const isManual = projectionSettings.layout_type === 'manual';
    const lp = resolvedProjectionSettings ?? {};
    const parentOptions = projections.filter(candidate => {
      if (candidate.id === currentProjectionId) return false;
      // A descendant cannot become the direct source without creating a cycle.
      // The server repeats this validation as the authoritative guardrail.
      const seen = new Set();
      let cursor = candidate;
      while (cursor?.settings_parent_id && cursor.settings_parent_id !== 'global') {
        if (cursor.settings_parent_id === currentProjectionId) return false;
        if (seen.has(cursor.id)) return false;
        seen.add(cursor.id);
        cursor = projections.find(p => p.id === cursor.settings_parent_id);
      }
      return true;
    });
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <button onClick={closeSettings} style={{
          display: 'flex', alignItems: 'center', gap: 6,
          background: 'none', border: 'none', color: '#6060a0', cursor: 'pointer',
          fontSize: 12, padding: 0, textAlign: 'left',
        }}
          onMouseEnter={e => e.currentTarget.style.color = '#c0c0e0'}
          onMouseLeave={e => e.currentTarget.style.color = '#6060a0'}
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path d="M9 3L5 7l4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
          Back
        </button>

        {/* Name：可编辑的 projection 名称 */}
        <div>
          <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>
            Name
          </div>
          <input
            value={renameValue}
            onChange={e => setRenameValue(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.currentTarget.blur(); } }}
            onBlur={e => { e.currentTarget.style.borderColor = '#ffffff15'; commitRename(); }}
            disabled={renameSaving}
            placeholder="投影名称…"
            style={{
              width: '100%', padding: '7px 10px', fontSize: 12,
              background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 5,
              color: '#e0e0f0', outline: 'none', transition: 'border-color 0.13s',
            }}
            onFocus={e => e.currentTarget.style.borderColor = `${ACCENT}55`}
          />
          {renameSaving && (
            <div style={{ color: ACCENT, fontSize: 9, marginTop: 4 }}>saving…</div>
          )}
        </div>

        {/* Description：projection 的概述/上下文，供 retrieval 使用 */}
        <div>
          <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>
            Description
          </div>
          <textarea
            value={descValue}
            onChange={e => setDescValue(e.target.value)}
            onBlur={e => { e.currentTarget.style.borderColor = '#ffffff15'; commitDescription(); }}
            disabled={descSaving}
            placeholder="这个 Projection 的概述和上下文…"
            rows={3}
            style={{
              width: '100%', padding: '7px 10px', fontSize: 11, lineHeight: 1.5,
              background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 5,
              color: '#e0e0f0', outline: 'none', resize: 'vertical',
              transition: 'border-color 0.13s', fontFamily: 'inherit',
            }}
            onFocus={e => e.currentTarget.style.borderColor = `${ACCENT}55`}
          />
          {descSaving && (
            <div style={{ color: ACCENT, fontSize: 9, marginTop: 4 }}>saving…</div>
          )}
          <div style={{ color: '#505080', fontSize: 9, marginTop: 4, lineHeight: 1.4 }}>
            Overview and context for this projection. Used for retrieval.
          </div>
        </div>

        {/* Projection type is immutable after creation. Manual and derived projections use
            different layout data models. A derived projection may later be imported into a
            new manual projection, but an existing projection must never switch tracks in place. */}
        <div>
          <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>
            Type
          </div>
          <div style={{
            display: 'inline-block', padding: '3px 10px', borderRadius: 4, fontSize: 11,
            background: isManual ? '#7b8cff22' : '#a78bfa22',
            border: `1px solid ${isManual ? '#7b8cff55' : '#a78bfa55'}`,
            color: isManual ? '#7b8cff' : '#a78bfa', fontWeight: 600,
          }}>
           {isManual ? 'Manual' : 'Schematic'}
          </div>
          <div style={{ color: '#505080', fontSize: 10, marginTop: 5, lineHeight: 1.4 }}>
            Fixed when this projection is created.
          </div>
        </div>

        <div>
          <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>Inheritance</div>
          <select value={projectionSettingsConfig.parentId ?? 'global'} onChange={e => setPendingParentId(e.target.value)}
            style={{ width: '100%', padding: '6px 8px', fontSize: 11, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 4, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
            <option value="global">Global</option>
            {parentOptions.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <div style={{ color: '#505080', fontSize: 10, marginTop: 5, lineHeight: 1.4 }}>
            {projectionSettingsChain.map(item => item.name).join(' → ')}
          </div>
          {pendingParentId && pendingParentId !== projectionSettingsConfig.parentId && (
            <div style={{ marginTop: 7, padding: '7px', border: '1px solid #ffffff12', borderRadius: 4, background: '#ffffff05', color: '#8080b0', fontSize: 10, lineHeight: 1.4 }}>
              Local overrides stay unchanged. Other values will inherit from the new source.
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 5, marginTop: 6 }}>
                <button onClick={() => setPendingParentId(null)} style={smallButtonStyle}>Cancel</button>
                <button onClick={() => { commitProjectionSettingsParent(pendingParentId); setPendingParentId(null); }} style={{ ...smallButtonStyle, color: ACCENT, borderColor: `${ACCENT}55` }}>Change</button>
              </div>
            </div>
          )}
        </div>

        <div>
          <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>Connections</div>
          <InheritedField {...settingState('defaultConnectionType')} emphasize>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
              <span style={{ color: '#8080b0', fontSize: 11 }}>Default Type</span>
              <div style={{ width: 120 }}>
                <AutocompleteInput
                  mode="single"
                  value={lp.defaultConnectionType ?? 'RELATES'}
                  onChange={value => {
                    previewSetting('defaultConnectionType', value);
                    commitProjectionSettingOverride('defaultConnectionType', value, settingsSnapshotRef.current.defaultConnectionType);
                    settingsSnapshotRef.current.defaultConnectionType = value;
                  }}
                  fetchCandidates={async () => {
                    const res = await fetch(`/api/edge-types?projectionId=${encodeURIComponent(currentProjectionId)}`);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    return res.json();
                  }}
                  placeholder="Select type"
                  accentColor={ACCENT}
                  renderDropdownInPortal
                />
              </div>
            </div>
          </InheritedField>
        </div>

        {/* Node Defaults：新建节点的默认属性（仅 manual 轨，schematic 无 mobility 概念） */}
        {isManual && (
          <div>
            <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>
              Node Defaults
            </div>
            <div style={{
              background: '#0c0c1a', border: '1px solid #ffffff0a', borderRadius: 4,
              padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6,
            }}>
              <InheritedField {...settingState('defaultMobility')}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
                  <span style={{ color: '#8080b0', fontSize: 11 }}>Default Mobility</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    {(lp.defaultMobility ?? 'adaptive') === 'preference' && (
                      <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                        <path d="M7 1.5L13 12H1L7 1.5Z" stroke="#e8a838" strokeWidth="1.2" strokeLinejoin="round" />
                        <line x1="7" y1="5.5" x2="7" y2="8" stroke="#e8a838" strokeWidth="1.2" strokeLinecap="round" />
                        <circle cx="7" cy="10" r="0.7" fill="#e8a838" />
                      </svg>
                    )}
                    <select value={lp.defaultMobility ?? 'adaptive'}
                      onChange={e => {
                        commitProjectionSettingOverride('defaultMobility', e.target.value, lp.defaultMobility ?? 'adaptive');
                      }}
                      style={{ width: 110, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
                      <option value="adaptive">Adaptive</option>
                      <option value="fixed">Fixed</option>
                      <option value="preference">Preference</option>
                    </select>
                  </div>
                </div>
              </InheritedField>
              {(lp.defaultMobility ?? 'adaptive') === 'preference' && (
                <>
                  <div style={{ color: '#e8a838', fontSize: 9, lineHeight: 1.4, padding: '3px 6px', borderRadius: 3, background: '#e8a83810', border: '1px solid #e8a83825' }}>
                    Preference nodes are pulled toward their birth position. Experimental.
                  </div>
                  <ForceParamSlider label="Default Ref Strength"
                    value={lp.defaultRefStrength ?? 0.3}
                    min={0.01} max={1.0} step={0.01}
                    onChange={v => previewSetting('defaultRefStrength', parseFloat(v))} onCommit={() => commitSetting('defaultRefStrength')} {...settingState('defaultRefStrength')} />
                </>
              )}
            </div>
          </div>
        )}

        {/* Manual：force params 可编辑（per-projection） */}
        {isManual && (
          <div>
            <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>
              Force Layout Params
            </div>
            <div style={{
              background: '#0c0c1a', border: '1px solid #ffffff0a', borderRadius: 4,
              padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6,
            }}>
              <ForceParamSlider label="Repulsion"
                value={lp.chargeStrength ?? -3000}
                min={-8000} max={-200} step={100}
                onChange={v => previewSetting('chargeStrength', parseFloat(v))} onCommit={() => commitSetting('chargeStrength')} {...settingState('chargeStrength')} />
              <ForceParamSlider label="Link Length"
                value={lp.linkDistance ?? 350}
                min={80} max={800} step={10}
                onChange={v => previewSetting('linkDistance', parseFloat(v))} onCommit={() => commitSetting('linkDistance')} {...settingState('linkDistance')} />
              <ForceParamSlider label="Centering"
                value={lp.centerStrength ?? 0.01}
                min={0.001} max={0.1} step={0.001}
                onChange={v => previewSetting('centerStrength', parseFloat(v))} onCommit={() => commitSetting('centerStrength')} {...settingState('centerStrength')} />
              <ForceParamSlider label="Decay Rate"
                value={lp.alphaDecay ?? 0.008}
                min={0.001} max={0.05} step={0.001}
                onChange={v => previewSetting('alphaDecay', parseFloat(v))} onCommit={() => commitSetting('alphaDecay')} {...settingState('alphaDecay')} />
              <ForceParamSlider label="Converge At"
                value={lp.convergenceAlpha ?? 0.01}
                min={0.001} max={0.05} step={0.001}
                onChange={v => previewSetting('convergenceAlpha', parseFloat(v))} onCommit={() => commitSetting('convergenceAlpha')} {...settingState('convergenceAlpha')} />
            </div>
          </div>
        )}

        {/* Schematic：布局参数 + 重算按钮 */}
        {!isManual && (
          <div>
            <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>
              Layout
            </div>
            <div style={{
              background: '#0c0c1a', border: '1px solid #ffffff0a', borderRadius: 4,
              padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6,
            }}>
              {/* layout_family 是 projection 的不可变身份（与 layout_type 同级），创建时指定，不参与继承链 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
                <span style={{ color: '#8080b0', fontSize: 11 }}>Layout Family</span>
                <span style={{
                  padding: '3px 10px', borderRadius: 4, fontSize: 10, fontWeight: 600,
                  background: '#a78bfa22', border: '1px solid #a78bfa55', color: '#a78bfa',
                }}>
                  {projectionSettings.layout_family === 'hierarchy' ? 'Hierarchy' : (projectionSettings.layout_family ?? '—')}
                </span>
              </div>
              <div style={{ color: '#505080', fontSize: 10, lineHeight: 1.4 }}>
                Fixed when this projection is created.
              </div>

              {projectionSettings.layout_family === 'hierarchy' && (
                <>
              <InheritedField {...settingState('direction')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
                <span style={{ color: '#8080b0', fontSize: 11 }}>Direction</span>
                <select value={resolvedProjectionSettings.direction ?? 'LR'}
                  onChange={e => {
                    commitProjectionSettingOverride('direction', e.target.value, resolvedProjectionSettings.direction ?? 'LR');
                  }}
                  style={{ width: 100, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
                  <option value="LR">Left → Right</option>
                  <option value="RL">Right → Left</option>
                  <option value="TB">Top → Bottom</option>
                  <option value="BT">Bottom → Top</option>
                  <option value="radial">Radial</option>
                </select>
              </div>
            </InheritedField>
            <InheritedField {...settingState('algo')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
                <span style={{ color: '#8080b0', fontSize: 11 }}>Algorithm</span>
                <select value={resolvedProjectionSettings.algo ?? 'tree'}
                  onChange={e => {
                    commitProjectionSettingOverride('algo', e.target.value, resolvedProjectionSettings.algo ?? 'tree');
                  }}
                  style={{ width: 100, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
                  <option value="tree">Tree</option>
                  <option value="cluster">Cluster</option>
                </select>
              </div>
            </InheritedField>
            <InheritedField {...settingState('spacing')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
                <span style={{ color: '#8080b0', fontSize: 11 }}>Spacing</span>
                <input type="range" min="30" max="200" value={resolvedProjectionSettings.spacing ?? 80}
                  onChange={e => {
                    const spacing = parseInt(e.target.value);
                    useStore.setState({ resolvedProjectionSettings: { ...resolvedProjectionSettings, spacing } });
                  }}
                  onMouseUp={e => {
                    const spacing = parseInt(e.target.value);
                    commitProjectionSettingOverride('spacing', spacing, resolvedProjectionSettings.spacing ?? 80);
                  }}
                  style={{ width: 100, height: 3, appearance: 'none', background: '#1a1a3a', borderRadius: 2, outline: 'none', cursor: 'pointer' }} />
                <span style={{ color: '#9090c0', fontSize: 10, fontFamily: 'monospace', minWidth: 24, textAlign: 'right' }}>
                  {resolvedProjectionSettings.spacing ?? 80}
                </span>
              </div>
            </InheritedField>

            {/* Satellite 布局参数：仅当映射表中存在 satellite 语义时显示 */}
            {Object.values(resolvedProjectionSettings.relTypeMapping ?? {}).some(v => v === 'satellite' || v === 'satellite-reverse') && (
              <div style={{ marginTop: 6, padding: '6px 8px', borderRadius: 4, background: '#e8a83808', border: '1px solid #e8a83820' }}>
                <div style={{ color: '#e8a838', fontSize: 9, fontWeight: 700, letterSpacing: '0.5px', marginBottom: 6, textTransform: 'uppercase' }}>
                  Satellite
                </div>
                <InheritedField {...settingState('satelliteDirection')}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
                    <span style={{ color: '#8080b0', fontSize: 11 }}>Sat Direction</span>
                    <select value={resolvedProjectionSettings.satelliteDirection ?? 'radial'}
                      onChange={e => {
                        commitProjectionSettingOverride('satelliteDirection', e.target.value, resolvedProjectionSettings.satelliteDirection ?? 'radial');
                      }}
                      style={{ width: 100, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
                      <option value="radial">Radial</option>
                      <option value="LR">Left → Right</option>
                      <option value="RL">Right → Left</option>
                      <option value="TB">Top → Bottom</option>
                      <option value="BT">Bottom → Top</option>
                    </select>
                  </div>
                </InheritedField>
                <InheritedField {...settingState('satelliteSpacing')}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', marginTop: 4 }}>
                    <span style={{ color: '#8080b0', fontSize: 11 }}>Sat Spacing</span>
                    <input type="range" min="40" max="400" value={resolvedProjectionSettings.satelliteSpacing ?? 120}
                      onChange={e => {
                        const satelliteSpacing = parseInt(e.target.value);
                        useStore.setState({ resolvedProjectionSettings: { ...resolvedProjectionSettings, satelliteSpacing } });
                      }}
                      onMouseUp={e => {
                        const satelliteSpacing = parseInt(e.target.value);
                        commitProjectionSettingOverride('satelliteSpacing', satelliteSpacing, resolvedProjectionSettings.satelliteSpacing ?? 120);
                      }}
                      style={{ width: 100, height: 3, appearance: 'none', background: '#1a1a3a', borderRadius: 2, outline: 'none', cursor: 'pointer' }} />
                    <span style={{ color: '#9090c0', fontSize: 10, fontFamily: 'monospace', minWidth: 24, textAlign: 'right' }}>
                      {resolvedProjectionSettings.satelliteSpacing ?? 120}
                    </span>
                  </div>
                </InheritedField>
                <InheritedField {...settingState('satelliteWeight')}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', marginTop: 4 }}>
                    <span style={{ color: '#8080b0', fontSize: 11 }}>Sat Weight</span>
                    <input type="range" min="0.05" max="1" step="0.05" value={resolvedProjectionSettings.satelliteWeight ?? 0.3}
                      onChange={e => {
                        const satelliteWeight = parseFloat(e.target.value);
                        useStore.setState({ resolvedProjectionSettings: { ...resolvedProjectionSettings, satelliteWeight } });
                      }}
                      onMouseUp={e => {
                        const satelliteWeight = parseFloat(e.target.value);
                        commitProjectionSettingOverride('satelliteWeight', satelliteWeight, resolvedProjectionSettings.satelliteWeight ?? 0.3);
                      }}
                      style={{ width: 100, height: 3, appearance: 'none', background: '#1a1a3a', borderRadius: 2, outline: 'none', cursor: 'pointer' }} />
                    <span style={{ color: '#9090c0', fontSize: 10, fontFamily: 'monospace', minWidth: 24, textAlign: 'right' }}>
                      {(resolvedProjectionSettings.satelliteWeight ?? 0.3).toFixed(2)}
                    </span>
                  </div>
                </InheritedField>
              </div>
            )}

            {edges.length > 0 && (
              <div style={{ marginTop: 4 }}>
                <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 4 }}>
                  Rel Type Mapping
                </div>
                  <RelTypeMappingEditor
                    mapping={resolvedProjectionSettings.relTypeMapping ?? {}}
                    edges={edges}
                    onChange={handleMappingChange}
                    onResetType={handleMappingResetType}
                  />
              </div>
            )}
                </>
              )}
            {projectionSettings.layout_family === 'hierarchy' && (
              <button onClick={() => useStore.getState().recomputeSchematicLayout()}
                    style={{
                      padding: '5px 0', fontSize: 10, fontWeight: 600,
                      background: '#a78bfa22', border: '1px solid #a78bfa55', borderRadius: 4,
                      color: '#a78bfa', cursor: 'pointer', width: '100%',
                    }}>
                    Recompute Layout
                  </button>
            )}
            </div>
          </div>
        )}

        {/* ───────────────────────────────────────────────────────────────────
            Per-projection 设置面板的前置条件规则（见文件顶部完整规则）：
            - 带条件的控件只在满足条件时显示（如 Chevron Density 仅当 edgeStyle 为 >>>）
            - 所有控件都必须有 InheritedField 包裹（Reset 按钮 + 来源链渲染）
            ─────────────────────────────────────────────────────────────────── */}
        {/* Rendering：节点与边的渲染控制，所有 layout 通用 */}
        <div>
          <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>
            Rendering
          </div>
          <div style={{
            background: '#0c0c1a', border: '1px solid #ffffff0a', borderRadius: 4,
            padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6,
          }}>
<ForceParamSlider label="LOD Threshold Multiplier"
              value={lp.nodeLodZoom ?? 1.0}
              min={0.2} max={100} step={0.1}
              onChange={v => previewSetting('nodeLodZoom', parseFloat(v))} onCommit={() => commitSetting('nodeLodZoom')} {...settingState('nodeLodZoom')} />

            <InheritedField {...settingState('constantLod2Summary')}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
              <span style={{ color: '#8080b0', fontSize: 11 }}>Constant LOD2 Summary</span>
              <label style={{ position: 'relative', display: 'inline-block', width: 32, height: 18 }}>
                <input type="checkbox" checked={lp.constantLod2Summary ?? false}
                  onChange={e => {
                    previewSetting('constantLod2Summary', e.target.checked);
                    commitProjectionSettingOverride('constantLod2Summary', e.target.checked);
                  }}
                  style={{ opacity: 0, width: 0, height: 0 }} />
                <span style={{
                  position: 'absolute', cursor: 'pointer', inset: 0,
                  background: (lp.constantLod2Summary ?? false) ? '#7b8cff66' : '#1a1a3a',
                  borderRadius: 18, transition: 'all 0.2s',
                }}>
                  <span style={{
                    position: 'absolute', content: '', height: 14, width: 14, left: 2, bottom: 2,
                    background: '#c0c0e0', borderRadius: '50%', transition: 'all 0.2s',
                    transform: (lp.constantLod2Summary ?? false) ? 'translateX(14px)' : 'translateX(0)',
                  }} />
                </span>
              </label>
            </div>
            </InheritedField>

            <ForceParamSlider label="Bias (baseline)"
              value={lp.bias ?? 0.3}
              min={-100.0} max={100.0} step={0.05}
              onChange={v => previewSetting('bias', parseFloat(v))} onCommit={() => commitSetting('bias')} {...settingState('bias')} />
            <ForceParamSlider label="Multiplier (weight influence)"
              value={lp.multiplier ?? 0.7}
              min={0} max={100} step={0.05}
              onChange={v => previewSetting('multiplier', parseFloat(v))} onCommit={() => commitSetting('multiplier')} {...settingState('multiplier')} />

            <div style={{ height: 1, background: '#ffffff0a', margin: '4px 0' }} />

            <ForceParamSlider label="Arrow Size"
              value={lp.arrowSize ?? 1.0}
              min={0.5} max={5} step={0.1}
              onChange={v => previewSetting('arrowSize', parseFloat(v))} onCommit={() => commitSetting('arrowSize')} {...settingState('arrowSize')} />
            <ForceParamSlider label="Edge Weight"
              value={lp.edgeWeight ?? 1.2}
              min={0.2} max={5} step={0.1}
              onChange={v => previewSetting('edgeWeight', parseFloat(v))} onCommit={() => commitSetting('edgeWeight')} {...settingState('edgeWeight')} />
            {lp.edgeStyle === '>>>' && (
              <ForceParamSlider label="Chevron Density"
                value={lp.chevronDensity ?? 1.0}
                min={0.5} max={3} step={0.1}
                onChange={v => previewSetting('chevronDensity', parseFloat(v))} onCommit={() => commitSetting('chevronDensity')} {...settingState('chevronDensity')} />
            )}
            <ForceParamSlider label="Edge Opacity"
              value={lp.edgeAlpha ?? 0.055}
              min={0.01} max={0.5} step={0.005}
              onChange={v => previewSetting('edgeAlpha', parseFloat(v))} onCommit={() => commitSetting('edgeAlpha')} {...settingState('edgeAlpha')} />
            <ForceParamSlider label="Edge Label Opacity"
              value={lp.edgeLabelOpacity ?? 1}
              min={0.05} max={1} step={0.05}
              onChange={v => previewSetting('edgeLabelOpacity', parseFloat(v))} onCommit={() => commitSetting('edgeLabelOpacity')} {...settingState('edgeLabelOpacity')} />
            <InheritedField {...settingState('edgeAnimate')}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
              <span style={{ color: '#8080b0', fontSize: 11 }}>Animate Dashes</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {lp.edgeAnimate && (lp.edgeStyle === 'dashed' || lp.edgeStyle === 'dotted' || lp.edgeStyle === '>>>') &&
                  <span style={{ color: '#a78bfa', fontSize: 11 }}>▶</span>}
                <input type="checkbox" checked={!!lp.edgeAnimate}
                  onChange={e => {
                    previewSetting('edgeAnimate', e.target.checked);
                    commitProjectionSettingOverride('edgeAnimate', e.target.checked);
                  }}
                  style={{ accentColor: '#a78bfa', cursor: 'pointer', margin: 0 }} />
              </div>
            </div>
            </InheritedField>
            {lp.edgeAnimate && (
              <ForceParamSlider label="Anim Speed"
                value={lp.edgeAnimSpeed ?? 0.4}
                min={0.1} max={3.0} step={0.1}
                onChange={v => previewSetting('edgeAnimSpeed', parseFloat(v))} onCommit={() => commitSetting('edgeAnimSpeed')} {...settingState('edgeAnimSpeed')} />
            )}
            <InheritedField {...settingState('edgeStyle')}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
              <span style={{ color: '#8080b0', fontSize: 11 }}>Line Style</span>
              <select value={lp.edgeStyle ?? 'solid'}
                onChange={e => {
                  previewSetting('edgeStyle', e.target.value);
                  commitProjectionSettingOverride('edgeStyle', e.target.value);
                }}
                style={{ width: 110, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
                <option value="solid">Solid</option>
                <option value="dashed">Dashed</option>
                <option value="dotted">Dotted</option>
                <option value=">>>">&gt;&gt;&gt;</option>
              </select>
            </div>
            </InheritedField>
            <InheritedField {...settingState('showEdgeLabel')}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
              <span style={{ color: '#8080b0', fontSize: 11 }}>Show Edge Labels</span>
              <label style={{ position: 'relative', display: 'inline-block', width: 32, height: 18 }}>
                <input type="checkbox" checked={lp.showEdgeLabel ?? false}
                  onChange={e => {
                    previewSetting('showEdgeLabel', e.target.checked);
                    commitProjectionSettingOverride('showEdgeLabel', e.target.checked);
                  }}
                  style={{ opacity: 0, width: 0, height: 0 }} />
                <span style={{
                  position: 'absolute', cursor: 'pointer', inset: 0,
                  background: (lp.showEdgeLabel ?? false) ? '#7b8cff66' : '#1a1a3a',
                  borderRadius: 18, transition: 'all 0.2s',
                }}>
                  <span style={{
                    position: 'absolute', content: '', height: 14, width: 14, left: 2, bottom: 2,
                    background: '#c0c0e0', borderRadius: '50%', transition: 'all 0.2s',
                    transform: (lp.showEdgeLabel ?? false) ? 'translateX(14px)' : 'translateX(0)',
                  }} />
                </span>
              </label>
            </div>
            </InheritedField>
            <InheritedField {...settingState('showEdgeArrows')}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
              <span style={{ color: '#8080b0', fontSize: 11 }}>Show Arrows</span>
              <label style={{ position: 'relative', display: 'inline-block', width: 32, height: 18 }}>
                <input type="checkbox" checked={lp.showEdgeArrows ?? false}
                  onChange={e => {
                    previewSetting('showEdgeArrows', e.target.checked);
                    commitProjectionSettingOverride('showEdgeArrows', e.target.checked);
                  }}
                  style={{ opacity: 0, width: 0, height: 0 }} />
                <span style={{
                  position: 'absolute', cursor: 'pointer', inset: 0,
                  background: (lp.showEdgeArrows ?? false) ? '#7b8cff66' : '#1a1a3a',
                  borderRadius: 18, transition: 'all 0.2s',
                }}>
                  <span style={{
                    position: 'absolute', content: '', height: 14, width: 14, left: 2, bottom: 2,
                    background: '#c0c0e0', borderRadius: '50%', transition: 'all 0.2s',
                    transform: (lp.showEdgeArrows ?? false) ? 'translateX(14px)' : 'translateX(0)',
                  }} />
                </span>
              </label>
            </div>
            </InheritedField>
            {(lp.showEdgeArrows ?? false) && (
            <InheritedField {...settingState('centerArrow')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
                <span style={{ color: '#8080b0', fontSize: 11 }}>Center Arrow</span>
                <label style={{ position: 'relative', display: 'inline-block', width: 32, height: 18 }}>
                  <input type="checkbox" checked={lp.centerArrow ?? false}
                    onChange={e => {
                      previewSetting('centerArrow', e.target.checked);
                      commitProjectionSettingOverride('centerArrow', e.target.checked);
                    }}
                    style={{ opacity: 0, width: 0, height: 0 }} />
                  <span style={{
                    position: 'absolute', cursor: 'pointer', inset: 0,
                    background: (lp.centerArrow ?? false) ? '#7b8cff66' : '#1a1a3a',
                    borderRadius: 18, transition: 'all 0.2s',
                  }}>
                    <span style={{
                      position: 'absolute', content: '', height: 14, width: 14, left: 2, bottom: 2,
                      background: '#c0c0e0', borderRadius: '50%', transition: 'all 0.2s',
                      transform: (lp.centerArrow ?? false) ? 'translateX(14px)' : 'translateX(0)',
                    }} />
                  </span>
                </label>
              </div>
              </InheritedField>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ── 列表视图 ──
  // 按 MRU（最近使用）排序：越近越靠前；未在 MRU 中的按原顺序稳定排到最后
  const mruOrder = projectionMRU ?? [];
  const mruRank = id => { const i = mruOrder.indexOf(id); return i === -1 ? Infinity : i; };
  const sortedProjections = projections
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (mruRank(a.p.id) - mruRank(b.p.id)) || (a.i - b.i))
    .map(x => x.p);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase' }}>
        Projections
      </div>

      {sortedProjections.filter(p => !p.archived).map(p => (
        <button
          key={p.id}
          onClick={() => handleProjectionClick(p.id)}
          style={{
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '7px 10px', borderRadius: 5, border: 'none',
            background: !showTrash && currentProjectionId === p.id ? `${ACCENT}18` : 'transparent',
            color: !showTrash && currentProjectionId === p.id ? ACCENT : '#9090c0',
            fontSize: 12, fontWeight: !showTrash && currentProjectionId === p.id ? 600 : 400,
            cursor: 'pointer', transition: 'all 0.12s', textAlign: 'left', width: '100%',
          }}
          onMouseEnter={e => { setHoveredId(p.id); if (!(!showTrash && currentProjectionId === p.id)) e.currentTarget.style.background = '#ffffff08'; }}
          onMouseLeave={e => { setHoveredId(null); if (!(!showTrash && currentProjectionId === p.id)) e.currentTarget.style.background = 'transparent'; }}
        >
          <span style={{
            width: 6, height: 6, borderRadius: '50%',
            background: !showTrash && currentProjectionId === p.id ? ACCENT : '#404060',
            flexShrink: 0,
          }} />
          <span style={{ flex: 1, minWidth: 0 }}>{p.name}</span>
          {/* 齿轮按钮：仅当前 active 的 projection 显示 */}
          {!showTrash && currentProjectionId === p.id && (
            <span onClick={e => { e.stopPropagation(); openSettings(); }}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                width: 18, height: 18, borderRadius: 3,
                color: '#6060a0', cursor: 'pointer', flexShrink: 0,
                transition: 'color 0.12s, background 0.12s',
              }}
              onMouseEnter={e => { e.currentTarget.style.color = '#c0c0e0'; e.currentTarget.style.background = '#ffffff0a'; }}
              onMouseLeave={e => { e.currentTarget.style.color = '#6060a0'; e.currentTarget.style.background = 'transparent'; }}
            >
              <svg width="12" height="12" viewBox="0 0 18 18" fill="none">
                <path d="M9 2.5l.5 1.8a5 5 0 011.2.5l1.6-.8.8.8-.8 1.6a5 5 0 01.5 1.2l1.8.5v1.2l-1.8.5a5 5 0 01-.5 1.2l.8 1.6-.8.8-1.6-.8a5 5 0 01-1.2.5L9 15.5h-1l-.5-1.8a5 5 0 01-1.2-.5l-1.6.8-.8-.8.8-1.6a5 5 0 01-.5-1.2L2.5 10v-1l1.8-.5a5 5 0 01.5-1.2L4 5.7l.8-.8 1.6.8a5 5 0 011.2-.5L8 2.5z" stroke="currentColor" strokeWidth="1.2"/>
                <circle cx="9" cy="9" r="2" stroke="currentColor" strokeWidth="1.2"/>
              </svg>
            </span>
          )}
          {/* 归档按钮：仅 inactive projection 悬停时显示（default 不可归档）；单色图标，点击即归档（可恢复，无需确认） */}
          {hoveredId === p.id && !(!showTrash && currentProjectionId === p.id) && p.id !== 'default' && (
            <span onClick={e => { e.stopPropagation(); handleToggleArchive(p, true); }}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                width: 18, height: 18, borderRadius: 3,
                color: '#6060a0', cursor: 'pointer', flexShrink: 0,
                transition: 'color 0.12s, background 0.12s',
              }}
              onMouseEnter={e => { e.currentTarget.style.color = '#c0c0e0'; e.currentTarget.style.background = '#ffffff0a'; }}
              onMouseLeave={e => { e.currentTarget.style.color = '#6060a0'; e.currentTarget.style.background = 'transparent'; }}
            >
              <svg width="12" height="12" viewBox="0 0 18 18" fill="none">
                <path d="M3 4h12v3H3zM4 7v7h10V7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/>
                <path d="M7.5 10h3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
              </svg>
            </span>
          )}
          {/* 删除按钮：仅 inactive projection 悬停时显示（default 不可删）；单色图标，点击 → 确认 → 自动备份 → 永久删除 */}
          {hoveredId === p.id && !(!showTrash && currentProjectionId === p.id) && p.id !== 'default' && (
            <span onClick={e => { e.stopPropagation(); handleDelete(p); }}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                width: 18, height: 18, borderRadius: 3,
                color: '#6060a0', cursor: 'pointer', flexShrink: 0,
                transition: 'color 0.12s, background 0.12s',
              }}
              onMouseEnter={e => { e.currentTarget.style.color = '#c0c0e0'; e.currentTarget.style.background = '#ffffff0a'; }}
              onMouseLeave={e => { e.currentTarget.style.color = '#6060a0'; e.currentTarget.style.background = 'transparent'; }}
            >
              <svg width="12" height="12" viewBox="0 0 18 18" fill="none">
                <path d="M4 5h10M7 5V4a1 1 0 011-1h2a1 1 0 011 1v1M6 7v6M9 7v6M12 7v6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
                <path d="M5 5l.8 10a1 1 0 001 .9h4.4a1 1 0 001-.9L13 5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
              </svg>
            </span>
          )}
        </button>
      ))}

      {actionError && (
        <div style={{
          padding: '6px 9px', borderRadius: 4, fontSize: 10, lineHeight: 1.4,
          background: '#4a2a2a', border: '1px solid #5a3535', color: '#de8b8b',
        }}>
          {actionError}
        </div>
      )}

      <button
        onClick={() => setShowCreate(true)}
        style={{
          width: '100%', padding: '7px 0', marginTop: 4, fontSize: 11, fontWeight: 600,
          background: `${ACCENT}14`, border: `1px solid ${ACCENT}40`, borderRadius: 5,
          color: ACCENT, cursor: 'pointer', transition: 'all 0.12s',
        }}
        onMouseEnter={e => { e.currentTarget.style.background = `${ACCENT}22`; e.currentTarget.style.borderColor = `${ACCENT}66`; }}
        onMouseLeave={e => { e.currentTarget.style.background = `${ACCENT}14`; e.currentTarget.style.borderColor = `${ACCENT}40`; }}
      >
        + 新建 Projection
      </button>
      {showCreate && (
        <CreateProjectionModal
          onClose={() => setShowCreate(false)}
          onCreated={(proj, requestBody) => {
            const st = useStore.getState();
            // showTrash 时 currentProjectionId 仍是真实值，但 pushSnapshot 会记录 'trash'，
            // 先退出 trash 视图，确保 action.projectionId 记录创建前的真实 projection。
            if (st.showTrash) st.setShowTrash(false);
            // 先入栈再切换：pushSnapshot 内部读取 currentProjectionId（= 创建前的视图），
            // undo 时 needProjectionSwitch 机制据此自动切回。
            st.pushSnapshot('projection-create', {
              startPending: false,
              affected: [{ projectionId: proj.id, name: proj.name, requestBody }],
            });
            setProjections(prev => [...prev, proj]);
            setShowCreate(false);
            switchProjection(proj.id);
          }}
        />
      )}

      {/* ── 已归档：单独列表，不可进入，可恢复或永久删除 ── */}
      {sortedProjections.some(p => p.archived) && (
        <div style={{ marginTop: 6 }}>
          <div style={{ color: '#505068', fontSize: 9, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', padding: '2px 2px 4px' }}>
            已归档
          </div>
          {sortedProjections.filter(p => p.archived).map(p => (
            <div key={p.id} style={{
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '6px 10px', borderRadius: 5,
              color: '#606080', fontSize: 12,
            }}>
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#353550', flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0, opacity: 0.75 }}>{p.name}</span>
              {/* 恢复 */}
              <span onClick={() => handleToggleArchive(p, false)} title="恢复"
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  width: 18, height: 18, borderRadius: 3,
                  color: '#6060a0', cursor: 'pointer', flexShrink: 0,
                  transition: 'color 0.12s, background 0.12s',
                }}
                onMouseEnter={e => { e.currentTarget.style.color = '#c0c0e0'; e.currentTarget.style.background = '#ffffff0a'; }}
                onMouseLeave={e => { e.currentTarget.style.color = '#6060a0'; e.currentTarget.style.background = 'transparent'; }}
              >
                <svg width="12" height="12" viewBox="0 0 18 18" fill="none">
                  <path d="M9 11V4M6 6.5L9 3.5l3 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/>
                  <path d="M3 11v3h12v-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </span>
              {/* 永久删除 */}
              <span onClick={() => handleDelete(p)} title="永久删除"
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  width: 18, height: 18, borderRadius: 3,
                  color: '#6060a0', cursor: 'pointer', flexShrink: 0,
                  transition: 'color 0.12s, background 0.12s',
                }}
                onMouseEnter={e => { e.currentTarget.style.color = '#c0c0e0'; e.currentTarget.style.background = '#ffffff0a'; }}
                onMouseLeave={e => { e.currentTarget.style.color = '#6060a0'; e.currentTarget.style.background = 'transparent'; }}
              >
                <svg width="12" height="12" viewBox="0 0 18 18" fill="none">
                  <path d="M4 5h10M7 5V4a1 1 0 011-1h2a1 1 0 011 1v1M6 7v6M9 7v6M12 7v6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
                  <path d="M5 5l.8 10a1 1 0 001 .9h4.4a1 1 0 001-.9L13 5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
                </svg>
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Trash */}
      <div style={{ height: 1, background: '#ffffff0a', margin: '8px 0 6px' }} />
      <button
        onClick={() => {
          // 保存当前viewport到viewportMap（非trash时）
          const st = useStore.getState();
          if (!st.showTrash) {
            const newMap = { ...st.viewportMap, [st.currentProjectionId]: st.viewport };
            useStore.setState({ viewportMap: newMap });
            saveViewportMap(newMap);
          }
          setShowTrash(true);
          onClose?.();
        }}
        style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '7px 10px', borderRadius: 5, border: 'none',
          background: showTrash ? '#f8717118' : 'transparent',
          color: '#f87171',
          fontSize: 12, fontWeight: showTrash ? 600 : 600,
          cursor: 'pointer', transition: 'all 0.12s', textAlign: 'left', width: '100%',
        }}
        onMouseEnter={e => e.currentTarget.style.background = '#ffffff08'}
        onMouseLeave={e => e.currentTarget.style.background = showTrash ? '#f8717118' : 'transparent'}
      >
        <svg width="14" height="14" viewBox="0 0 18 18" fill="none" style={{ flexShrink: 0 }}>
          <path d="M4 5h10M7 5V4a1 1 0 011-1h2a1 1 0 011 1v1M6 7v6M9 7v6M12 7v6" stroke="#f87171" strokeWidth="1.5" strokeLinecap="round"/>
          <path d="M5 5l.8 10a1 1 0 001 .9h4.4a1 1 0 001-.9L13 5" stroke="#f87171" strokeWidth="1.5" strokeLinecap="round"/>
        </svg>
        Trash
      </button>
    </div>
  );
}

// ── 高亮文本组件：将匹配的关键词用高亮样式包裹 ─────────────────────────────
function HighlightText({ text, query, style }) {
  if (!text || !query.trim()) {
    return <span style={style}>{text}</span>;
  }
  
  const q = query.trim();
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const parts = [];
  let lastIndex = 0;
  
  // 所有匹配位置（不区分大小写）
  while (true) {
    const idx = lowerText.indexOf(lowerQ, lastIndex);
    if (idx === -1) break;
    parts.push({ text: text.slice(lastIndex, idx), highlight: false });
    parts.push({ text: text.slice(idx, idx + q.length), highlight: true });
    lastIndex = idx + q.length;
  }
  parts.push({ text: text.slice(lastIndex), highlight: false });
  
  return (
    <span style={style}>
      {parts.map((part, i) => 
        part.highlight ? (
          <span key={i} style={{
            background: `${ACCENT}33`,
            color: '#ffffff',
            borderRadius: 2,
            padding: '0 1px',
            borderBottom: `1px solid ${ACCENT}`,
          }}>
            {part.text}
          </span>
        ) : (
          <span key={i}>{part.text}</span>
        )
      )}
    </span>
  );
}

// ── Search 窗口内容 ────────────────────────────────────────────────────────
function SearchContent({ onClose }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const setSearchResultIds = useStore(s => s.setSearchResultIds);
  const setSearchQuery = useStore(s => s.setSearchQuery);
  const clearSearch = useStore(s => s.clearSearch);

  async function handleSearch() {
    if (!query.trim()) { 
      setResults([]); 
      clearSearch();
      return; 
    }
    setLoading(true);
    try {
      const currentProjectionId = useStore.getState().currentProjectionId;
      const res = await fetch(`/api/nodes/search?q=${encodeURIComponent(query.trim())}&projectionId=${encodeURIComponent(currentProjectionId)}`);
      const data = await res.json();
      setResults(data.slice(0, 15));
      setSearchResultIds(new Set(data.map(n => n.id)));
      setSearchQuery(query);
    } catch (err) {
      console.error('[Search] failed:', err);
    } finally {
      setLoading(false);
    }
  }

  function handleClear() {
    setQuery('');
    setResults([]);
    clearSearch();
  }

  function handleClose() {
    handleClear();
    onClose?.();
  }

  function handleResultClick(nodeId) {
    useStore.getState().jumpToNode(nodeId);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase' }}>
          Search
        </div>
        <button
          onClick={handleClose}
          style={{
            background: 'none', border: 'none', color: '#6060a0', cursor: 'pointer',
            fontSize: 14, padding: '2px 4px', lineHeight: 1,
          }}
          onMouseEnter={e => e.currentTarget.style.color = '#f38ba8'}
          onMouseLeave={e => e.currentTarget.style.color = '#6060a0'}
        >
          ×
        </button>
      </div>

      <div style={{ display: 'flex', gap: 4 }}>
        <input
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') handleSearch(); if (e.key === 'Escape') handleClose(); }}
          placeholder="搜索节点..."
          style={{
            flex: 1, padding: '6px 8px', fontSize: 11,
            background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 4,
            color: '#c0c0e0', outline: 'none',
          }}
          onFocus={e => e.currentTarget.style.borderColor = `${ACCENT}44`}
          onBlur={e => e.currentTarget.style.borderColor = '#ffffff15'}
        />
        <button
          onClick={handleSearch}
          style={{
            padding: '6px 8px', fontSize: 11, fontWeight: 600,
            background: `${ACCENT}18`, border: `1px solid ${ACCENT}44`,
            borderRadius: 4, color: ACCENT, cursor: 'pointer',
          }}
        >
          find
        </button>
      {loading && <div style={{ color: '#505080', fontSize: 11, padding: '4px 0' }}>搜索中...</div>}

      {!loading && results.length > 0 && (
          <button
            onClick={handleClear}
            style={{
              padding: '6px 8px', fontSize: 11, fontWeight: 600,
              background: 'transparent', border: '1px solid #ffffff15',
              borderRadius: 4, color: '#6060a0', cursor: 'pointer',
            }}
          >
            clear
          </button>
        )}
      </div>

      {results.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 4 }}>
          <div style={{ color: '#505080', fontSize: 10 }}>{results.length} 个结果</div>
          {results.map(n => (
            <div
              key={n.id}
              onClick={() => handleResultClick(n.id)}
              style={{
                padding: '6px 8px', borderRadius: 4,
                background: '#0c0c1a', border: '1px solid #ffffff0a',
                cursor: 'pointer', transition: 'all 0.12s',
              }}
              onMouseEnter={e => e.currentTarget.style.borderColor = `${ACCENT}33`}
              onMouseLeave={e => e.currentTarget.style.borderColor = '#ffffff0a'}
            >
              <div style={{ fontSize: 11, fontWeight: 600 }}>
                <HighlightText text={n.name} query={query} style={{ color: '#c0c0e0' }} />
              </div>
              <div style={{ fontSize: 10, marginTop: 1 }}>
                <HighlightText text={n.type} query={query} style={{ color: '#404060' }} />
              </div>
            </div>
          ))}
        </div>
      )}

      {!loading && query && results.length === 0 && (
        <div style={{ color: '#404060', fontSize: 11 }}>无结果</div>
      )}
    </div>
  );
}

// ── Settings 窗口内容 ──────────────────────────────────────────────────────
function SettingsContent() {
  const settings = useStore(s => s.settings);
  const updateSettings = useStore(s => s.updateSettings);
  const globalProjectionSettings = useStore(s => s.globalProjectionSettings);
  const commitGlobalProjectionSetting = useStore(s => s.commitGlobalProjectionSetting);
  const typeColors = useStore(s => s.typeColors);
  const typeInstanceCounts = useStore(s => s.typeInstanceCounts);
  const previewTypeColor = useStore(s => s.previewTypeColor);
  const commitTypeColor = useStore(s => s.commitTypeColor);
  const globalPreviewStartRef = useRef({});
  // 颜色选择器防抖计时器：{ [typeName]: timeoutId }
  const colorCommitTimers = useRef({});

  useEffect(() => {
    fetch('/api/projection-settings/global')
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(payload => useStore.setState({ globalProjectionSettings: payload.settings ?? {} }))
      .catch(err => console.error('[Global Projection Settings] load failed:', err));
    // 打开设置面板时刷新 type 颜色（捕获本会话内新建的 type）
    useStore.getState().loadTypeColors();
  }, []);

  // 颜色选择：实时预览 + 防抖提交（拖动取色器会高频触发 onChange）
  function handleTypeColorChange(name, color) {
    previewTypeColor(name, color);
    clearTimeout(colorCommitTimers.current[name]);
    colorCommitTimers.current[name] = setTimeout(() => {
      commitTypeColor(name, color);
    }, 350);
  }

  // 删除无引用的 type 定义。无论成败都重新拉取：成功则移除该条；
  // 失败（如期间被引用而 409）则刷新计数，删除按钮随之消失，UI 始终与后端一致。
  async function handleDeleteType(name) {
    try {
      const res = await fetch(`/api/node-types/${encodeURIComponent(name)}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      console.error('[deleteType] failed:', err);
    } finally {
      useStore.getState().loadTypeColors();
    }
  }

  function updateGlobalProjectionSetting(key, value) {
    if (!Object.prototype.hasOwnProperty.call(globalPreviewStartRef.current, key)) {
      globalPreviewStartRef.current[key] = useStore.getState().globalProjectionSettings[key];
    }
    useStore.setState(state => ({ globalProjectionSettings: { ...state.globalProjectionSettings, [key]: value } }));
  }

  function commitGlobalSetting(key) {
    const value = useStore.getState().globalProjectionSettings[key];
    const previousValue = globalPreviewStartRef.current[key];
    delete globalPreviewStartRef.current[key];
    commitGlobalProjectionSetting(key, value, previousValue);
  }

  const sliders = [
    { key: 'animBias', label: 'Anim Speed', min: 0.1, max: 5, step: 0.1 },
    { key: 'fontBias', label: 'Font Size', min: 0.5, max: 2, step: 0.05 },
    { key: 'zoomSpeed', label: 'Zoom Speed', min: 0.2, max: 3, step: 0.1 },
    { key: 'edgeAutoPanZonePx', label: 'Edge Pan Zone', min: 24, max: 180, step: 4 },
    { key: 'edgeAutoPanMaxSpeed', label: 'Edge Pan Max Speed', min: 100, max: 3000, step: 50 },
    { key: 'edgeAutoPanAcceleration', label: 'Edge Pan Curve', min: 1, max: 4, step: 0.1 },
    { key: 'edgeAutoPanResponse', label: 'Edge Pan Response', min: 1, max: 20, step: 0.5 },
    { key: 'edgeAutoPanDrag', label: 'Edge Pan Drag', min: 0.5, max: 16, step: 0.5 },
    { key: 'focusHops', label: 'Focus Hops', min: 1, max: 6, step: 1 },
    { key: 'maxUndoSize', label: 'Undo Stack', min: 16, max: 1024, step: 16 },
    { key: 'searchHighlightIntensity', label: 'Highlight', min: 0.2, max: 1.5, step: 0.1 },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase' }}>
        Settings
      </div>

      {/* 配色方案选择 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        <span style={{ color: '#9090c0', fontSize: 11 }}>Color Scheme</span>
        <div style={{ display: 'flex', gap: 6 }}>
          {['dark', 'light', 'system'].map(mode => (
            <button
              key={mode}
              onClick={() => updateSettings({ colorScheme: mode })}
              style={{
                flex: 1, padding: '5px 0', border: `1px solid ${settings.colorScheme === mode ? ACCENT : '#ffffff1e'}`, borderRadius: 4,
                background: settings.colorScheme === mode ? `${ACCENT}1a` : 'transparent',
                color: settings.colorScheme === mode ? ACCENT : '#9090c0',
                fontSize: 10, fontWeight: 600, cursor: 'pointer', textTransform: 'capitalize',
                transition: 'all 0.15s',
              }}
            >
              {mode === 'dark' ? '🌙' : mode === 'light' ? '☀' : '🖥'} {mode}{mode === 'light' ? <span style={{fontSize:9,color:'#ff6688',marginLeft:2}}>WIP</span> : ''}
            </button>
          ))}
        </div>
      </div>

      {/* Node Type 颜色映射：来源 Neo4j :NodeType，编辑后 PATCH 回后端 */}
      <div style={{ borderTop: '1px solid #ffffff14', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase' }}>
          Node Type Colors
        </div>
        {Object.keys(typeColors).length === 0 && (
          <div style={{ color: '#505080', fontSize: 11 }}>尚无类型（编辑节点 type 后自动出现）</div>
        )}
        {Object.entries(typeColors).map(([name, color]) => {
          const count = typeInstanceCounts[name] ?? 0;
          const unused = count === 0;
          return (
            <div key={name} style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                <span style={{
                  width: 10, height: 10, borderRadius: '50%', flexShrink: 0,
                  background: color, boxShadow: `0 0 6px ${color}66`,
                }} />
                <span style={{
                  color: '#c0c0e0', fontSize: 11, fontFamily: 'monospace',
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {name}
                </span>
              </div>
              {/* 引用数 / 删除：count===0 时可删除该类型定义；否则显示引用数说明为何不可删 */}
              {unused ? (
                <button
                  onClick={() => handleDeleteType(name)}
                  title="删除该类型定义（无节点使用）"
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    width: 20, height: 20, flexShrink: 0, padding: 0,
                    background: 'transparent', border: '1px solid #ffffff12', borderRadius: 4,
                    color: '#604050', cursor: 'pointer', transition: 'all 0.12s',
                  }}
                  onMouseEnter={e => { e.currentTarget.style.color = '#f38ba8'; e.currentTarget.style.borderColor = '#f38ba855'; e.currentTarget.style.background = '#f38ba812'; }}
                  onMouseLeave={e => { e.currentTarget.style.color = '#604050'; e.currentTarget.style.borderColor = '#ffffff12'; e.currentTarget.style.background = 'transparent'; }}
                >
                  <svg width="11" height="11" viewBox="0 0 18 18" fill="none">
                    <path d="M4 5h10M7 5V4a1 1 0 011-1h2a1 1 0 011 1v1M6 7v6M9 7v6M12 7v6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
                    <path d="M5 5l.8 10a1 1 0 001 .9h4.4a1 1 0 001-.9L13 5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
                  </svg>
                </button>
              ) : (
                <span
                  title={`${count} 个节点使用此类型`}
                  style={{
                    fontSize: 9, fontFamily: 'monospace', color: '#505070', flexShrink: 0,
                    background: '#ffffff08', border: '1px solid #ffffff10',
                    borderRadius: 3, padding: '1px 5px',
                  }}
                >
                  ×{count}
                </span>
              )}
              <input
                type="color"
                value={color}
                onChange={e => handleTypeColorChange(name, e.target.value)}
                title="改变这个 type 的配色"
                style={{
                  width: 34, height: 22, padding: 0, flexShrink: 0,
                  border: '1px solid #ffffff20', borderRadius: 4,
                  background: 'transparent', cursor: 'pointer',
                }}
              />
            </div>
          );
        })}
      </div>

      <div style={{ borderTop: '1px solid #ffffff14', paddingTop: 10 }}>
        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>
          Debug View
        </div>
        <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', color: '#9090c0', fontSize: 11, cursor: 'pointer' }}>
          <span>Profiling</span>
          <input
            type="checkbox"
            checked={settings.debugProfiling ?? false}
            onChange={e => updateSettings({ debugProfiling: e.target.checked })}
          />
        </label>
      </div>

      <div style={{ borderTop: '1px solid #ffffff14', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase' }}>
          Node Float
        </div>
        {[
          ['nodeFloatLod4', 'Float LOD4 Nodes'],
          ['nodeFloatLod3', 'Float LOD3 Nodes'],
          ['nodeFloatLod2', 'Float LOD2 Nodes'],
        ].map(([key, label]) => (
          <label key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', color: '#9090c0', fontSize: 11, cursor: 'pointer' }}>
            <span>{label}</span>
            <input
              type="checkbox"
              checked={settings[key] ?? true}
              onChange={e => updateSettings({ [key]: e.target.checked })}
            />
          </label>
        ))}
      </div>

      <div style={{ borderTop: '1px solid #ffffff14', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase' }}>
          External Edges
        </div>
        <span style={{ color: '#9090c0', fontSize: 11 }}>Rendering</span>
        <select
          value={settings.externalEdgeRendering ?? 'rough'}
          onChange={e => updateSettings({ externalEdgeRendering: e.target.value })}
          style={{ width: '100%', padding: '5px 6px', fontSize: 11, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}
        >
          <option value="render">Render</option>
          <option value="rough">Render Rough Version Only</option>
          <option value="prune">Prune</option>
        </select>
      </div>

      <div style={{ borderTop: '1px solid #ffffff14', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 3 }}>
        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase' }}>
          Force
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ color: '#9090c0', fontSize: 11 }} title="Barnes-Hut 近似参数 θ（theta）。θ=0 时精确计算所有多体斥力，最准确但最慢；θ 越大近似越多，性能越好但精度下降。默认 0.9 在大多数场景下平衡良好。">Barnes-Hut θ</span>
          <span style={{ color: ACCENT, fontSize: 11, fontWeight: 600, fontFamily: 'monospace' }}>
            {(settings.forceTheta ?? 0.9).toFixed(2)}
          </span>
        </div>
        <input
          type="range"
          min={0} max={2} step={0.05}
          value={settings.forceTheta ?? 0.9}
          onChange={e => updateSettings({ forceTheta: parseFloat(e.target.value) })}
          style={{
            width: '100%', height: 3,
            appearance: 'none', background: '#1a1a3a', borderRadius: 2,
            outline: 'none', cursor: 'pointer',
          }}
        />
      </div>

      {sliders.map(s => (
        <div key={s.key} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#9090c0', fontSize: 11 }}>{s.label}</span>
            <span style={{ color: ACCENT, fontSize: 11, fontWeight: 600, fontFamily: 'monospace' }}>
              {settings[s.key]?.toFixed?.(1) ?? settings[s.key]}
            </span>
          </div>
          <input
            type="range"
            min={s.min} max={s.max} step={s.step}
            value={settings[s.key] ?? 0.5}
            onChange={e => updateSettings({ [s.key]: parseFloat(e.target.value) })}
            style={{
              width: '100%', height: 3,
              appearance: 'none', background: '#1a1a3a', borderRadius: 2,
              outline: 'none', cursor: 'pointer',
            }}
          />
        </div>
      ))}

      <div style={{ height: 1, background: '#ffffff12', margin: '2px 0' }} />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase' }}>
          Projection Settings Base
        </div>
        <div style={{ color: '#8080b0', fontSize: 10, lineHeight: 1.45, padding: '7px 8px', borderRadius: 4, background: `${ACCENT}0c`, border: `1px solid ${ACCENT}20` }}>
          Changes here can affect every projection that inherits this value. Adjust with care.
        </div>

        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginTop: 2 }}>Force Layout Params</div>
        <ForceParamSlider label="Repulsion" value={globalProjectionSettings.chargeStrength ?? -3000} min={-8000} max={-200} step={100}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('chargeStrength', parseFloat(v))} onCommit={() => commitGlobalSetting('chargeStrength')} />
        <ForceParamSlider label="Link Length" value={globalProjectionSettings.linkDistance ?? 350} min={80} max={800} step={10}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('linkDistance', parseFloat(v))} onCommit={() => commitGlobalSetting('linkDistance')} />
        <ForceParamSlider label="Centering" value={globalProjectionSettings.centerStrength ?? 0.01} min={0.001} max={0.1} step={0.001}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('centerStrength', parseFloat(v))} onCommit={() => commitGlobalSetting('centerStrength')} />
        <ForceParamSlider label="Decay Rate" value={globalProjectionSettings.alphaDecay ?? 0.008} min={0.001} max={0.05} step={0.001}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('alphaDecay', parseFloat(v))} onCommit={() => commitGlobalSetting('alphaDecay')} />
        <ForceParamSlider label="Converge At" value={globalProjectionSettings.convergenceAlpha ?? 0.01} min={0.001} max={0.05} step={0.001}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('convergenceAlpha', parseFloat(v))} onCommit={() => commitGlobalSetting('convergenceAlpha')} />

        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginTop: 4 }}>Connections</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
          <span style={{ color: '#8080b0', fontSize: 11 }}>Default Type</span>
          <div style={{ width: 150 }}>
            <AutocompleteInput
              mode="single"
              value={globalProjectionSettings.defaultConnectionType ?? 'RELATES'}
              onChange={value => {
                updateGlobalProjectionSetting('defaultConnectionType', value);
                commitGlobalSetting('defaultConnectionType');
              }}
              fetchCandidates={async () => {
                const res = await fetch('/api/edge-types');
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.json();
              }}
              placeholder="Select type"
              accentColor={ACCENT}
            />
          </div>
        </div>

        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginTop: 4 }}>Node Defaults</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
          <span style={{ color: '#8080b0', fontSize: 11 }}>Default Mobility</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {(globalProjectionSettings.defaultMobility ?? 'adaptive') === 'preference' && (
              <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                <path d="M7 1.5L13 12H1L7 1.5Z" stroke="#e8a838" strokeWidth="1.2" strokeLinejoin="round" />
                <line x1="7" y1="5.5" x2="7" y2="8" stroke="#e8a838" strokeWidth="1.2" strokeLinecap="round" />
                <circle cx="7" cy="10" r="0.7" fill="#e8a838" />
              </svg>
            )}
            <select value={globalProjectionSettings.defaultMobility ?? 'adaptive'}
              onChange={e => {
                updateGlobalProjectionSetting('defaultMobility', e.target.value);
                commitGlobalSetting('defaultMobility');
              }}
              style={{ width: 110, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
              <option value="adaptive">Adaptive</option>
              <option value="fixed">Fixed</option>
              <option value="preference">Preference</option>
            </select>
          </div>
        </div>
        {(globalProjectionSettings.defaultMobility ?? 'adaptive') === 'preference' && (
          <ForceParamSlider label="Default Ref Strength" value={globalProjectionSettings.defaultRefStrength ?? 0.3} min={0.01} max={1.0} step={0.01}
            isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('defaultRefStrength', parseFloat(v))} onCommit={() => commitGlobalSetting('defaultRefStrength')} />
        )}

        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginTop: 4 }}>Rendering Defaults</div>
        <ForceParamSlider label="LOD Threshold Multiplier" value={globalProjectionSettings.nodeLodZoom ?? 1} min={0.2} max={3} step={0.1}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('nodeLodZoom', parseFloat(v))} onCommit={() => commitGlobalSetting('nodeLodZoom')} />
        <GlobalToggle label="Constant LOD2 Summary" checked={!!globalProjectionSettings.constantLod2Summary}
          onChange={v => { updateGlobalProjectionSetting('constantLod2Summary', v); commitGlobalSetting('constantLod2Summary'); }} />
        <ForceParamSlider label="Bias (baseline)" value={globalProjectionSettings.bias ?? 0.3} min={0.05} max={1} step={0.05}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('bias', parseFloat(v))} onCommit={() => commitGlobalSetting('bias')} />
        <ForceParamSlider label="Multiplier (weight influence)" value={globalProjectionSettings.multiplier ?? 0.7} min={0} max={3} step={0.05}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('multiplier', parseFloat(v))} onCommit={() => commitGlobalSetting('multiplier')} />
        <ForceParamSlider label="Arrow Size" value={globalProjectionSettings.arrowSize ?? 1} min={0.5} max={5} step={0.1}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('arrowSize', parseFloat(v))} onCommit={() => commitGlobalSetting('arrowSize')} />
        <ForceParamSlider label="Edge Weight" value={globalProjectionSettings.edgeWeight ?? 1.2} min={0.2} max={5} step={0.1}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('edgeWeight', parseFloat(v))} onCommit={() => commitGlobalSetting('edgeWeight')} />
        <ForceParamSlider label="Chevron Density" value={globalProjectionSettings.chevronDensity ?? 1} min={0.5} max={3} step={0.1}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('chevronDensity', parseFloat(v))} onCommit={() => commitGlobalSetting('chevronDensity')} />
        <ForceParamSlider label="Edge Opacity" value={globalProjectionSettings.edgeAlpha ?? 0.055} min={0.01} max={0.5} step={0.005}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('edgeAlpha', parseFloat(v))} onCommit={() => commitGlobalSetting('edgeAlpha')} />
        <ForceParamSlider label="Edge Label Opacity" value={globalProjectionSettings.edgeLabelOpacity ?? 1} min={0.05} max={1} step={0.05}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('edgeLabelOpacity', parseFloat(v))} onCommit={() => commitGlobalSetting('edgeLabelOpacity')} />
        <GlobalToggle label="Animate Dashes" checked={!!globalProjectionSettings.edgeAnimate}
          onChange={v => { updateGlobalProjectionSetting('edgeAnimate', v); commitGlobalSetting('edgeAnimate'); }} />
        <ForceParamSlider label="Anim Speed" value={globalProjectionSettings.edgeAnimSpeed ?? 0.4} min={0.1} max={3} step={0.1}
          isLocal title="Global Projection Settings Base" onChange={v => updateGlobalProjectionSetting('edgeAnimSpeed', parseFloat(v))} onCommit={() => commitGlobalSetting('edgeAnimSpeed')} />
        <GlobalSelect label="Line Style" value={globalProjectionSettings.edgeStyle ?? 'solid'}
          options={[['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted'], ['>>>', '>>>']]}
          onChange={v => { updateGlobalProjectionSetting('edgeStyle', v); commitGlobalSetting('edgeStyle'); }} />
        <GlobalToggle label="Show Edge Labels" checked={!!globalProjectionSettings.showEdgeLabel}
          onChange={v => { updateGlobalProjectionSetting('showEdgeLabel', v); commitGlobalSetting('showEdgeLabel'); }} />
        <GlobalToggle label="Show Arrows" checked={!!globalProjectionSettings.showEdgeArrows}
          onChange={v => { updateGlobalProjectionSetting('showEdgeArrows', v); commitGlobalSetting('showEdgeArrows'); }} />
        <GlobalToggle label="Center Arrow" checked={!!globalProjectionSettings.centerArrow}
          onChange={v => { updateGlobalProjectionSetting('centerArrow', v); commitGlobalSetting('centerArrow'); }} />

        <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginTop: 4 }}>Schematic Layout Defaults</div>
        <div style={{ background: '#0c0c1a', border: '1px solid #ffffff0a', borderRadius: 4, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
            <span style={{ color: '#8080b0', fontSize: 11 }}>Direction</span>
            <select value={globalProjectionSettings.direction ?? 'LR'}
              onChange={e => {
                updateGlobalProjectionSetting('direction', e.target.value);
                commitGlobalSetting('direction');
              }}
              style={{ width: 100, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
              <option value="LR">Left → Right</option>
              <option value="RL">Right → Left</option>
              <option value="TB">Top → Bottom</option>
              <option value="BT">Bottom → Top</option>
              <option value="radial">Radial</option>
            </select>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
            <span style={{ color: '#8080b0', fontSize: 11 }}>Algorithm</span>
            <select value={globalProjectionSettings.algo ?? 'tree'}
              onChange={e => {
                updateGlobalProjectionSetting('algo', e.target.value);
                commitGlobalSetting('algo');
              }}
              style={{ width: 100, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
              <option value="tree">Tree</option>
              <option value="cluster">Cluster</option>
            </select>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
            <span style={{ color: '#8080b0', fontSize: 11 }}>Spacing</span>
            <input type="range" min="30" max="200" value={globalProjectionSettings.spacing ?? 80}
                  onChange={e => {
                    const spacing = parseInt(e.target.value);
                    updateGlobalProjectionSetting('spacing', spacing);
                  }}
                  onMouseUp={e => {
                    commitGlobalSetting('spacing');
                  }}
                  style={{ width: 100, height: 3, appearance: 'none', background: '#1a1a3a', borderRadius: 2, outline: 'none', cursor: 'pointer' }} />
                <span style={{ color: '#9090c0', fontSize: 10, fontFamily: 'monospace', minWidth: 24, textAlign: 'right' }}>
                  {globalProjectionSettings.spacing ?? 80}
                </span>
              </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
            <span style={{ color: '#8080b0', fontSize: 11 }}>Sat Direction</span>
            <select value={globalProjectionSettings.satelliteDirection ?? 'radial'}
              onChange={e => {
                updateGlobalProjectionSetting('satelliteDirection', e.target.value);
                commitGlobalSetting('satelliteDirection');
              }}
              style={{ width: 100, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
              <option value="radial">Radial</option>
              <option value="LR">Left → Right</option>
              <option value="RL">Right → Left</option>
              <option value="TB">Top → Bottom</option>
              <option value="BT">Bottom → Top</option>
            </select>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
            <span style={{ color: '#8080b0', fontSize: 11 }}>Sat Spacing</span>
            <input type="range" min="40" max="400" value={globalProjectionSettings.satelliteSpacing ?? 120}
              onChange={e => {
                const satelliteSpacing = parseInt(e.target.value);
                updateGlobalProjectionSetting('satelliteSpacing', satelliteSpacing);
              }}
              onMouseUp={() => {
                commitGlobalSetting('satelliteSpacing');
              }}
              style={{ width: 100, height: 3, appearance: 'none', background: '#1a1a3a', borderRadius: 2, outline: 'none', cursor: 'pointer' }} />
            <span style={{ color: '#9090c0', fontSize: 10, fontFamily: 'monospace', minWidth: 24, textAlign: 'right' }}>
              {globalProjectionSettings.satelliteSpacing ?? 120}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
            <span style={{ color: '#8080b0', fontSize: 11 }}>Sat Weight</span>
            <input type="range" min="0.05" max="1" step="0.05" value={globalProjectionSettings.satelliteWeight ?? 0.3}
              onChange={e => {
                const satelliteWeight = parseFloat(e.target.value);
                updateGlobalProjectionSetting('satelliteWeight', satelliteWeight);
              }}
              onMouseUp={() => {
                commitGlobalSetting('satelliteWeight');
              }}
              style={{ width: 100, height: 3, appearance: 'none', background: '#1a1a3a', borderRadius: 2, outline: 'none', cursor: 'pointer' }} />
            <span style={{ color: '#9090c0', fontSize: 10, fontFamily: 'monospace', minWidth: 24, textAlign: 'right' }}>
              {(globalProjectionSettings.satelliteWeight ?? 0.3).toFixed(2)}
            </span>
          </div>

              <div style={{ height: 1, background: '#ffffff0a', margin: '4px 0' }} />
              <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 2 }}>
                Rel Type Mapping
              </div>
              <GlobalRelTypeMappingEditor
                mapping={globalProjectionSettings.relTypeMapping ?? {}}
                onChange={(type, semantic) => {
                  const current = useStore.getState().globalProjectionSettings.relTypeMapping ?? {};
                  const newMapping = { ...current, [type]: semantic };
                  updateGlobalProjectionSetting('relTypeMapping', newMapping);
                  commitGlobalSetting('relTypeMapping');
                }}
                onResetType={(type) => {
                  const current = useStore.getState().globalProjectionSettings.relTypeMapping ?? {};
                  const newMapping = { ...current };
                  delete newMapping[type];
                  updateGlobalProjectionSetting('relTypeMapping', newMapping);
                  commitGlobalSetting('relTypeMapping');
                }}
              />
            </div>
          </div>

      </div>
  );
}

// ── Backup 窗口内容 ────────────────────────────────────────────────────────
function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function formatTime(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function BackupContent() {
  const [backups, setBackups] = useState([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [restoring, setRestoring] = useState(null);
  const [message, setMessage] = useState(null);

  const loadBackups = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/backup');
      setBackups(await res.json());
    } catch (err) {
      setMessage({ text: '加载失败', type: 'err' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadBackups(); }, [loadBackups]);
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => setMessage(null), 3000);
    return () => clearTimeout(t);
  }, [message]);

  async function handleCreate() {
    setCreating(true);
    try {
      const res = await fetch('/api/backup', { method: 'POST' });
      const data = await res.json();
      setMessage({ text: `已创建`, type: 'ok' });
      loadBackups();
    } catch { setMessage({ text: '失败', type: 'err' }); }
    finally { setCreating(false); }
  }

  async function handleRestore(filename) {
    setRestoring(filename);
    try {
      await fetch(`/api/backup/${filename}/restore`, { method: 'POST' });
      setMessage({ text: '恢复成功', type: 'ok' });
      setTimeout(() => window.location.reload(), 1000);
    } catch { setMessage({ text: '恢复失败', type: 'err' }); }
    finally { setRestoring(null); }
  }

  async function handleDelete(filename) {
    try {
      await fetch(`/api/backup/${filename}`, { method: 'DELETE' });
      loadBackups();
    } catch {}
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase' }}>
        Backups
      </div>

      <button
        onClick={handleCreate}
        disabled={creating}
        style={{
          width: '100%', padding: '7px 0', fontSize: 11, fontWeight: 600,
          background: creating ? `${ACCENT}30` : `${ACCENT}18`,
          border: `1px solid ${ACCENT}55`, borderRadius: 5,
          color: creating ? `${ACCENT}80` : ACCENT,
          cursor: creating ? 'default' : 'pointer',
        }}
      >
        {creating ? '...' : '+ 新建'}
      </button>

      {message && (
        <div style={{
          padding: '5px 8px', borderRadius: 4, fontSize: 10,
          background: message.type === 'ok' ? '#2a4a2a' : '#4a2a2a',
          color: message.type === 'ok' ? '#8bde8b' : '#de8b8b',
        }}>
          {message.text}
        </div>
      )}

      {loading && <div style={{ color: '#505080', fontSize: 11 }}>加载中...</div>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        {backups.map(b => (
          <div key={b.filename} style={{
            background: '#0c0c1a', border: '1px solid #ffffff0a', borderRadius: 4,
            padding: '8px 10px',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ color: '#9090c0', fontSize: 11, fontWeight: 600 }}>
                  {formatTime(b.createdAt)}
                </span>
                {b.auto && (
                  <span style={{
                    fontSize: 9, color: '#6060a0', background: '#ffffff08',
                    border: '1px solid #ffffff10', borderRadius: 3, padding: '1px 4px',
                  }}>
                    auto
                  </span>
                )}
              </div>
              <span style={{ color: '#404060', fontSize: 10 }}>
                {formatBytes(b.size)}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                onClick={() => handleRestore(b.filename)}
                disabled={restoring !== null}
                style={{
                  flex: 1, padding: '4px 0', fontSize: 10, fontWeight: 600,
                  background: restoring === b.filename ? '#2a4a2a' : 'transparent',
                  border: `1px solid ${restoring === b.filename ? '#3a6a3a' : '#ffffff15'}`,
                  borderRadius: 3, color: restoring === b.filename ? '#8bde8b' : '#7070a0',
                  cursor: restoring !== null ? 'default' : 'pointer',
                }}
                onMouseEnter={e => { if (restoring === null) e.currentTarget.style.borderColor = `${ACCENT}44`; }}
                onMouseLeave={e => { if (restoring === null) e.currentTarget.style.borderColor = '#ffffff15'; }}
              >
                {restoring === b.filename ? '...' : 'restore'}
              </button>
              <button
                onClick={() => handleDelete(b.filename)}
                disabled={restoring !== null}
                style={{
                  padding: '4px 8px', fontSize: 10,
                  background: 'transparent', border: '1px solid #ffffff15', borderRadius: 3,
                  color: '#604050', cursor: restoring !== null ? 'default' : 'pointer',
                }}
                onMouseEnter={e => { if (restoring === null) e.currentTarget.style.color = '#f38ba8'; }}
                onMouseLeave={e => { if (restoring === null) e.currentTarget.style.color = '#604050'; }}
              >
                del
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── 主工具栏 ───────────────────────────────────────────────────────────────
const TOOLS = [
  { id: 'projection', iconId: 'projection', label: 'Projections', Content: ProjectionContent },
  { id: 'search', iconId: 'search', label: 'Search', Content: SearchContent },
  { id: 'settings', iconId: 'settings', label: 'Settings', Content: SettingsContent },
  { id: 'backup', iconId: 'backup', label: 'Backups', Content: BackupContent },
];

export default function FloatingToolbar() {
  const [openPanel, setOpenPanel] = useState(null);
  const toolbarRef = useRef(null);
  const clearSearch = useStore(s => s.clearSearch);

  function handleToggle(toolId) {
    setOpenPanel(prev => {
      // 如果正在关闭搜索面板，清除搜索状态
      if (prev === 'search' && toolId !== 'search') {
        clearSearch();
      }
      return prev === toolId ? null : toolId;
    });
  }

  function handleClosePanel() {
    // 关闭面板时，如果是搜索面板，清除搜索状态
    if (openPanel === 'search') {
      clearSearch();
    }
    setOpenPanel(null);
  }

  // 计算面板位置：贴着工具栏右侧
  function getPanelPosition() {
    if (!toolbarRef.current) return { x: 60, y: 80 };
    const rect = toolbarRef.current.getBoundingClientRect();
    return {
      x: rect.right + 8,
      y: Math.max(20, Math.min(rect.top, window.innerHeight - 520)),
    };
  }

  const activeTool = TOOLS.find(t => t.id === openPanel);

  return (
    <>
      {/* 工具栏 */}
      <div
        ref={toolbarRef}
        style={{
          position: 'fixed',
          left: 12,
          top: '50%',
          transform: 'translateY(-50%)',
          zIndex: 250,
          display: 'flex', flexDirection: 'column',
          gap: GAP,
          padding: 6,
          background: '#0e0e1eF0',
          border: '1px solid #ffffff10',
          borderRadius: 12,
          boxShadow: '0 4px 24px rgba(0,0,0,0.4)',
          backdropFilter: 'blur(8px)',
        }}
      >
        {TOOLS.map(tool => (
          <ToolbarButton
            key={tool.id}
            iconId={tool.iconId}
            label={tool.label}
            active={openPanel === tool.id}
            onClick={() => handleToggle(tool.id)}
          />
        ))}
      </div>

      {/* 弹出窗口 */}
      {activeTool && (
        <FloatingPanel
          title={activeTool.label}
          onClose={handleClosePanel}
          position={getPanelPosition()}
          keepOpen={openPanel === 'search'}
        >
          <activeTool.Content onClose={handleClosePanel} />
        </FloatingPanel>
      )}
    </>
  );
}

// ── 参数显示组件（只读） ─────────────────────────────────────────────────────
function ParamDisplay({ label, value }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
      <span style={{ color: '#8080b0', fontSize: 11 }}>{label}</span>
      <span style={{ color: '#c0c0e0', fontSize: 11, fontFamily: 'monospace' }}>
        {typeof value === 'number' ? (Math.abs(value) < 1 ? value.toFixed(3) : value.toFixed(0)) : value}
      </span>
    </div>
  );
}

// ── 参数编辑行（用于 schematic params） ──────────────────────────────────────
function ParamRow({ label, value, onChange, children }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'space-between' }}>
      <span style={{ color: '#8080b0', fontSize: 11 }}>{label}</span>
      {children || (
        <input type="number" value={value}
          onChange={e => onChange(e.target.value)}
          style={{
            width: 80, padding: '4px 6px', fontSize: 10,
            background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3,
            color: '#c0c0e0', outline: 'none', textAlign: 'right',
          }}
        />
      )}
    </div>
  );
}

// ── 关系类型映射表编辑器 ──────────────────────────────────────────────────────
function RelTypeMappingEditor({ mapping, edges, onChange, onResetType }) {
  // 仅显示当前 projection 中实际存在的边类型（不显示继承链中其他 projection 的映射条目）
  const edgeTypes = [...new Set(edges.map(e => e.type).filter(Boolean))];
  const allTypes = edgeTypes;

  const [adding, setAdding] = useState(false);
  const [newType, setNewType] = useState('');
  const [newSemantic, setNewSemantic] = useState('ignore');
  const [newReverse, setNewReverse] = useState(false);

  const isOverridden = (type) => mapping && type in mapping;

  // 从存储值解析出 dropdown 语义和 reverse 状态
  // undefined/null = 不在映射表中 = ignore
  function resolveValue(val) {
    if (!val || val === 'ignore') return { semantic: 'ignore', reverse: false };
    if (val === 'render_only') return { semantic: 'render_only', reverse: false };
    if (val === 'reverse') return { semantic: 'parent-child', reverse: true };
    if (val === 'satellite') return { semantic: 'satellite', reverse: false };
    if (val === 'satellite-reverse') return { semantic: 'satellite', reverse: true };
    return { semantic: 'parent-child', reverse: false };
  }

  function semanticToStored(semantic, reverse) {
    if (semantic === 'parent-child') return reverse ? 'reverse' : 'parent-child';
    if (semantic === 'satellite') return reverse ? 'satellite-reverse' : 'satellite';
    return semantic; // 'ignore', 'render_only'
  }

  function handleAdd() {
    if (!newType.trim()) return;
    onChange(newType.trim(), semanticToStored(newSemantic, newReverse));
    setNewType('');
    setNewSemantic('ignore');
    setNewReverse(false);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      {allTypes.map(type => {
        const { semantic, reverse } = resolveValue(mapping?.[type]);
        return (
        <div key={type} style={{
          display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'space-between',
          padding: '2px 0',
        }}>
          <span style={{ color: '#9090c0', fontSize: 10, fontFamily: 'monospace', minWidth: 60, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {type}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
          <select value={semantic}
            onChange={e => {
              const v = e.target.value;
              onChange(type, semanticToStored(v, v === semantic ? reverse : false));
            }}
            style={{ width: 90, padding: '3px 4px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
            <option value="parent-child">parent-child</option>
            <option value="satellite">satellite</option>
            <option value="render_only">render_only</option>
            <option value="ignore">ignore</option>
          </select>
          {(semantic === 'parent-child' || semantic === 'satellite') && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, color: '#6060a0', fontSize: 9, cursor: 'pointer', userSelect: 'none' }}
              title={semantic === 'satellite' ? '不建议：reverse 使卫星添加变得困难' : undefined}>
              <input type="checkbox" checked={reverse}
                onChange={e => onChange(type, semanticToStored(semantic, e.target.checked))}
                style={{ accentColor: semantic === 'satellite' ? '#e8a838' : '#7b8cff', margin: 0, width: 11, height: 11, cursor: 'pointer' }} />
              Rev{semantic === 'satellite' && <span style={{ color: '#e8a838', fontSize: 8 }}>!</span>}
            </label>
          )}
          </div>
          {isOverridden(type) && (
            <button onClick={() => onResetType(type)}
              style={{ ...smallButtonStyle, padding: '2px 4px', fontSize: 9, flexShrink: 0 }}>
              Reset
            </button>
          )}
        </div>
        );
      })}
      {adding ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 }}>
          <input value={newType}
            onChange={e => setNewType(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') handleAdd(); }}
            placeholder="Type name"
            style={{ flex: 1, padding: '3px 5px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none' }}
          />
          <select value={newSemantic} onChange={e => { setNewSemantic(e.target.value); setNewReverse(false); }}
            style={{ width: 80, padding: '3px 4px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
            <option value="parent-child">parent-child</option>
            <option value="satellite">satellite</option>
            <option value="render_only">render_only</option>
            <option value="ignore">ignore</option>
          </select>
          {(newSemantic === 'parent-child' || newSemantic === 'satellite') && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, color: '#6060a0', fontSize: 9, cursor: 'pointer', userSelect: 'none' }}
              title={newSemantic === 'satellite' ? '不建议：reverse 使卫星添加变得困难' : undefined}>
              <input type="checkbox" checked={newReverse}
                onChange={e => setNewReverse(e.target.checked)}
                style={{ accentColor: newSemantic === 'satellite' ? '#e8a838' : '#7b8cff', margin: 0, width: 11, height: 11, cursor: 'pointer' }} />
              Rev{newSemantic === 'satellite' && <span style={{ color: '#e8a838', fontSize: 8 }}>!</span>}
            </label>
          )}
          <button onClick={handleAdd} style={{ ...smallButtonStyle, padding: '2px 5px', color: '#7b8cff' }}>+</button>
          <button onClick={() => setAdding(false)} style={{ ...smallButtonStyle, padding: '2px 5px', color: '#604050' }}>×</button>
        </div>
      ) : (
        <button onClick={() => setAdding(true)}
          style={{ ...smallButtonStyle, alignSelf: 'flex-start', marginTop: 2, fontSize: 9 }}>
          + Add Type
        </button>
      )}
    </div>
  );
}

// ── 全局关系类型映射表编辑器（不依赖 edges，仅显示当前映射条目） ──────────────
function GlobalRelTypeMappingEditor({ mapping, onChange, onResetType }) {
  const mappingTypes = Object.keys(mapping ?? {});

  const [adding, setAdding] = useState(false);
  const [newType, setNewType] = useState('');
  const [newSemantic, setNewSemantic] = useState('ignore');
  const [newReverse, setNewReverse] = useState(false);

  function resolveValue(val) {
    if (!val || val === 'ignore') return { semantic: 'ignore', reverse: false };
    if (val === 'render_only') return { semantic: 'render_only', reverse: false };
    if (val === 'reverse') return { semantic: 'parent-child', reverse: true };
    if (val === 'satellite') return { semantic: 'satellite', reverse: false };
    if (val === 'satellite-reverse') return { semantic: 'satellite', reverse: true };
    return { semantic: 'parent-child', reverse: false };
  }

  function semanticToStored(semantic, reverse) {
    if (semantic === 'parent-child') return reverse ? 'reverse' : 'parent-child';
    if (semantic === 'satellite') return reverse ? 'satellite-reverse' : 'satellite';
    return semantic;
  }

  function handleAdd() {
    if (!newType.trim()) return;
    onChange(newType.trim(), semanticToStored(newSemantic, newReverse));
    setNewType('');
    setNewSemantic('ignore');
    setNewReverse(false);
    setAdding(false);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      {mappingTypes.map(type => {
        const { semantic, reverse } = resolveValue(mapping[type]);
        return (
        <div key={type} style={{
          display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'space-between',
          padding: '2px 0',
        }}>
          <span style={{ color: '#9090c0', fontSize: 10, fontFamily: 'monospace', minWidth: 60, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {type}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
          <select value={semantic}
            onChange={e => {
              const v = e.target.value;
              onChange(type, semanticToStored(v, v === semantic ? reverse : false));
            }}
            style={{ width: 90, padding: '3px 4px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
            <option value="parent-child">parent-child</option>
            <option value="satellite">satellite</option>
            <option value="render_only">render_only</option>
            <option value="ignore">ignore</option>
          </select>
          {(semantic === 'parent-child' || semantic === 'satellite') && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, color: '#6060a0', fontSize: 9, cursor: 'pointer', userSelect: 'none' }}
              title={semantic === 'satellite' ? '不建议：reverse 使卫星添加变得困难' : undefined}>
              <input type="checkbox" checked={reverse}
                onChange={e => onChange(type, semanticToStored(semantic, e.target.checked))}
                style={{ accentColor: semantic === 'satellite' ? '#e8a838' : '#7b8cff', margin: 0, width: 11, height: 11, cursor: 'pointer' }} />
              Rev{semantic === 'satellite' && <span style={{ color: '#e8a838', fontSize: 8 }}>!</span>}
            </label>
          )}
          </div>
          <button onClick={() => onResetType(type)}
            style={{ ...smallButtonStyle, padding: '2px 4px', fontSize: 9, flexShrink: 0 }}>
            ×
          </button>
        </div>
        );
      })}
      {adding ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 }}>
          <input value={newType}
            onChange={e => setNewType(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') handleAdd(); }}
            placeholder="Type name"
            style={{ flex: 1, padding: '3px 5px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none' }}
          />
          <select value={newSemantic} onChange={e => { setNewSemantic(e.target.value); setNewReverse(false); }}
            style={{ width: 80, padding: '3px 4px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
            <option value="parent-child">parent-child</option>
            <option value="satellite">satellite</option>
            <option value="render_only">render_only</option>
            <option value="ignore">ignore</option>
          </select>
          {(newSemantic === 'parent-child' || newSemantic === 'satellite') && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 2, color: '#6060a0', fontSize: 9, cursor: 'pointer', userSelect: 'none' }}
              title={newSemantic === 'satellite' ? '不建议：reverse 使卫星添加变得困难' : undefined}>
              <input type="checkbox" checked={newReverse}
                onChange={e => setNewReverse(e.target.checked)}
                style={{ accentColor: newSemantic === 'satellite' ? '#e8a838' : '#7b8cff', margin: 0, width: 11, height: 11, cursor: 'pointer' }} />
              Rev{newSemantic === 'satellite' && <span style={{ color: '#e8a838', fontSize: 8 }}>!</span>}
            </label>
          )}
          <button onClick={handleAdd} style={{ ...smallButtonStyle, padding: '2px 5px', color: '#7b8cff' }}>+</button>
          <button onClick={() => setAdding(false)} style={{ ...smallButtonStyle, padding: '2px 5px', color: '#604050' }}>×</button>
        </div>
      ) : (
        <button onClick={() => setAdding(true)}
          style={{ ...smallButtonStyle, alignSelf: 'flex-start', marginTop: 2, fontSize: 9 }}>
          + Add Type
        </button>
      )}
    </div>
  );
}

const smallButtonStyle = {
  padding: '3px 6px', fontSize: 9, background: 'transparent', border: '1px solid #ffffff18',
  borderRadius: 3, color: '#7070a0', cursor: 'pointer',
};

// Inherited values deliberately recede visually. The compact hover affordance
// explains the source without repeating "edit to override" on every field.
function InheritedField({ isLocal, title, onReset, children, emphasize = false }) {
  return (
    <div title={title} style={{ opacity: isLocal || emphasize ? 1 : 0.55, transition: 'opacity 0.15s' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
        <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
        {isLocal && onReset && <button onClick={onReset} title="Reset to inherited value" style={{ ...smallButtonStyle, marginTop: 1 }}>Reset</button>}
      </div>
    </div>
  );
}

function GlobalToggle({ label, checked, onChange }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
      <span style={{ color: '#8080b0', fontSize: 11 }}>{label}</span>
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)}
        style={{ accentColor: ACCENT, cursor: 'pointer', margin: 0 }} />
    </div>
  );
}

function GlobalSelect({ label, value, options, onChange }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
      <span style={{ color: '#8080b0', fontSize: 11 }}>{label}</span>
      <select value={value} onChange={e => onChange(e.target.value)}
        style={{ width: 110, padding: '4px 6px', fontSize: 10, background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 3, color: '#c0c0e0', outline: 'none', cursor: 'pointer' }}>
        {options.map(([optionValue, optionLabel]) => <option key={optionValue} value={optionValue}>{optionLabel}</option>)}
      </select>
    </div>
  );
}

// ── Force Param 可编辑 Slider ────────────────────────────────────────────────
function ForceParamSlider({ label, value, min, max, step, onChange, onCommit, isLocal, title, onReset }) {
  // 根据 step 自动推断显示精度
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : step >= 0.001 ? 3 : 4;
  return (
    <InheritedField isLocal={isLocal} title={title} onReset={onReset}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ color: '#8080b0', fontSize: 11 }}>{label}</span>
        <span style={{ color: '#c0c0e0', fontSize: 11, fontFamily: 'monospace' }}>
          {Number(value).toFixed(decimals)}
        </span>
      </div>
      <input type="range" min={min} max={max} step={step} value={value}
        onChange={e => onChange(e.target.value)}
        onMouseUp={e => onCommit?.(e.target.value)}
        onTouchEnd={e => onCommit?.(e.target.value)}
        style={{
          width: '100%', height: 3,
          appearance: 'none', background: '#1a1a3a', borderRadius: 2,
          outline: 'none', cursor: 'pointer',
        }}
      />
    </div>
    </InheritedField>
  );
}
