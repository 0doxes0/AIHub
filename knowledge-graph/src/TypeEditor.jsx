import { useState } from 'react';
import { useStore } from './store';

const PRESET_COLORS = [
  '#a78bfa', '#7b8cff', '#f87171', '#34d399', '#fbbf24',
  '#f472b6', '#38bdf8', '#a3e635', '#fb923c', '#94a3b8',
];

// TypeEditor 的唯一职责：编辑某个【已存在】type 的颜色。
// type 的命名/创建在节点编辑框的 type 输入处完成（AutocompleteInput → POST /api/node-types）。
// 不支持重命名：rename 只改 NodeType.name 不改 Node.type，会破坏两者一致性并在后续编辑时 404。
export default function TypeEditor({ typeName, accentColor, onClose, onTypeChanged }) {
  const [color, setColor] = useState(accentColor ?? '#7b8cff');
  const [customColor, setCustomColor] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/node-types/${encodeURIComponent(typeName)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ color }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // 颜色是 type 级全局属性：刷新 store.typeColors，让 renderer 和所有 UI 立即反映变更
      useStore.getState().loadTypeColors();
      onTypeChanged?.();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!confirm(`Delete type "${typeName}"? This will fail if any nodes still use it.`)) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/node-types/${encodeURIComponent(typeName)}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      // type 被删除：刷新 store.typeColors 移除该 type 的颜色映射
      useStore.getState().loadTypeColors();
      onTypeChanged?.();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') handleSave();
    if (e.key === 'Escape') onClose();
  };

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 1200,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'rgba(3,5,12,0.7)',
    }} onClick={onClose}>
      <div style={{
        background: '#0e1424', border: `1px solid ${color}33`, borderRadius: '10px',
        padding: '24px', width: '320px',
        boxShadow: `0 0 40px ${color}10`,
      }} onClick={e => e.stopPropagation()} onKeyDown={handleKeyDown}>
        <h3 style={{ margin: '0 0 18px', color: '#dce4f0', fontSize: '15px', fontWeight: 600 }}>
          Edit Type
        </h3>

        {/* Type 名称（只读展示）：命名在节点编辑框的 type 输入处完成，此处不可输入。 */}
        <label style={{ fontSize: '10px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '1.4px', color: '#3d4f66', display: 'block', marginBottom: '5px' }}>Type</label>
        <div style={{
          width: '100%', background: '#0a0d17', border: '1px solid #1a2340', color: '#dce4f0',
          padding: '9px 12px', borderRadius: '6px', fontSize: '13px', fontFamily: 'monospace',
          marginBottom: '16px', boxSizing: 'border-box',
          display: 'flex', alignItems: 'center', gap: '8px',
        }}>
          <span style={{
            width: 10, height: 10, borderRadius: '50%', flexShrink: 0,
            background: color, boxShadow: `0 0 6px ${color}66`,
            transition: 'background 150ms ease, box-shadow 150ms ease',
          }} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{typeName}</span>
        </div>

        {/* Color */}
        <label style={{ fontSize: '10px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '1.4px', color: '#3d4f66', display: 'block', marginBottom: '5px' }}>Color</label>

        {/* 全局影响声明：颜色是 type 级属性，改这里会影响所有该 type 的节点（跨所有 Projection）。
            用户从单节点的编辑框进入，容易误以为只改当前节点，故必须显式告知。 */}
        <div style={{
          display: 'flex', alignItems: 'flex-start', gap: '8px',
          background: '#fbbf240d', border: '1px solid #fbbf2426', borderLeft: '3px solid #fbbf24',
          borderRadius: '6px', padding: '8px 10px', marginBottom: '12px',
        }}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0, marginTop: '1px' }}>
            <circle cx="8" cy="8" r="6.4" stroke="#fbbf24" strokeWidth="1.2"/>
            <path d="M1.6 8h12.8M8 1.6c2.1 1.9 2.1 10.9 0 12.8M8 1.6c-2.1 1.9-2.1 10.9 0 12.8" stroke="#fbbf24" strokeWidth="1" opacity="0.85"/>
          </svg>
          <span style={{ color: '#fcd34d', fontSize: '11px', lineHeight: 1.55 }}>
            这会改变所有 <b style={{ color: '#fde68a', fontWeight: 700 }}>{typeName}</b> type 节点的颜色（全局生效，跨所有 Projection）
          </span>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' }}>
          {PRESET_COLORS.map(c => (
            <button
              key={c}
              onClick={() => setColor(c)}
              style={{
                width: '24px', height: '24px', borderRadius: '50%', background: c,
                border: color === c ? '2px solid #fff' : '2px solid transparent',
                cursor: 'pointer', padding: 0,
                boxShadow: color === c ? `0 0 8px ${c}` : 'none',
                transition: 'all 150ms ease',
              }}
            />
          ))}
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '20px' }}>
          <span style={{
            width: '20px', height: '20px', borderRadius: '50%', background: color,
            border: '1px solid #ffffff22', flexShrink: 0,
          }} />
          <input
            value={customColor || color}
            onChange={e => { setCustomColor(e.target.value); if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) setColor(e.target.value); }}
            placeholder="#7b8cff"
            style={{
              flex: 1, background: '#0a0d17', border: `1px solid #1a2340`, color: '#dce4f0',
              padding: '6px 10px', borderRadius: '4px', fontSize: '12px', outline: 'none',
              fontFamily: 'monospace',
            }}
          />
        </div>

        {error && (
          <div style={{ color: '#f87171', fontSize: '11px', marginBottom: '12px' }}>{error}</div>
        )}

        {/* Buttons */}
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            onClick={handleSave}
            disabled={saving}
            style={{
              flex: 1, padding: '9px 0', border: 'none', borderRadius: '6px',
              fontSize: '13px', fontWeight: 600, cursor: 'pointer', color: '#0a1410',
              background: `linear-gradient(135deg, ${color}dd 0%, ${color}99 100%)`,
              opacity: saving ? 0.6 : 1,
            }}
          >
            {saving ? 'Saving...' : 'Save'}
          </button>
          <button
            onClick={handleDelete}
            disabled={saving}
            style={{
              padding: '9px 14px', border: '1px solid #f8717133', borderRadius: '6px',
              fontSize: '13px', fontWeight: 600, cursor: 'pointer', color: '#f87171',
              background: 'transparent',
            }}
          >
            Delete
          </button>
          <button
            onClick={onClose}
            style={{
              padding: '9px 14px', border: '1px solid #1a2340', borderRadius: '6px',
              fontSize: '13px', cursor: 'pointer', color: '#6b7d99', background: 'transparent',
            }}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
