// src/CreateProjectionModal.jsx
// 新建 Projection 的弹窗。
// layout_type + layout_family 是 projection 的不可变身份，创建时一次性指定（后端 PATCH 拒绝修改）；
// direction / algo / defaultConnectionType 作为 settings_overrides 初始值写入，创建后仍可在设置面板里随时调整。
// Schematic 创建时会把默认关系类型自动写入 relTypeMapping（parent-child）——hierarchy 布局会忽略未在映射表中的边类型。
import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';

const ACCENT = '#7b8cff';     // manual 轨颜色（与 FloatingToolbar 一致）
const SCHEMATIC = '#a78bfa';  // schematic 轨颜色（与设置面板 badge 一致）

// layout_family 选项注册表：对应布局引擎（src/layout/schematic.js）的布局族；
// 新布局族实现后，把 implemented 翻成 true 即可出现在可选列表中。
const LAYOUT_FAMILIES = [
  { id: 'hierarchy', label: 'Hierarchy', desc: '树形层级，父子关系驱动布局', implemented: true },
  { id: 'centipede', label: 'Centipede', desc: '主干 + 体节式侧链', implemented: false },
  { id: 'dag', label: 'DAG', desc: '有向无环图，允许多父节点', implemented: false },
];

const DIRECTIONS = [
  { id: 'LR', label: 'Left → Right' },
  { id: 'RL', label: 'Right → Left' },
  { id: 'TB', label: 'Top → Bottom' },
  { id: 'BT', label: 'Bottom → Top' },
  { id: 'radial', label: 'Radial' },
];

const ALGOS = [
  { id: 'tree', label: 'Tree' },
  { id: 'cluster', label: 'Cluster' },
];

// ── SVG 图示 ──────────────────────────────────────────────────────

function ManualIllustration() {
  return (
    <svg width="100%" height="52" viewBox="0 0 76 54" fill="none" aria-hidden="true">
      <path d="M14 40 L34 16 M34 16 L56 32 M56 32 L66 12 M14 40 L28 47 M34 16 L28 47"
        stroke="#3c3c64" strokeWidth="1" strokeDasharray="3 3" />
      <circle cx="34" cy="16" r="9" fill={ACCENT} opacity="0.12">
        <animate attributeName="r" values="8;10.5;8" dur="2.6s" repeatCount="indefinite" />
        <animate attributeName="opacity" values="0.14;0.06;0.14" dur="2.6s" repeatCount="indefinite" />
      </circle>
      <circle cx="14" cy="40" r="3" fill="#6060a0" />
      <circle cx="34" cy="16" r="4.5" fill={ACCENT} />
      <circle cx="56" cy="32" r="3" fill="#6060a0" />
      <circle cx="66" cy="12" r="2.4" fill="#505080" />
      <circle cx="28" cy="47" r="2.4" fill="#505080" />
    </svg>
  );
}

function SchematicIllustration() {
  return (
    <svg width="100%" height="52" viewBox="0 0 76 54" fill="none" aria-hidden="true">
      <path d="M38 12 L20 25 M38 12 L56 25 M20 29 L10 43 M20 29 L30 43 M56 29 L46 43 M56 29 L66 43"
        stroke="#4a3f7a" strokeWidth="1" />
      <circle cx="38" cy="9" r="8" fill={SCHEMATIC} opacity="0.12">
        <animate attributeName="r" values="7;9.5;7" dur="2.6s" repeatCount="indefinite" />
        <animate attributeName="opacity" values="0.14;0.06;0.14" dur="2.6s" repeatCount="indefinite" />
      </circle>
      <circle cx="38" cy="9" r="3.4" fill={SCHEMATIC} />
      <circle cx="20" cy="27" r="2.8" fill="#8d7fe0" />
      <circle cx="56" cy="27" r="2.8" fill="#8d7fe0" />
      <circle cx="10" cy="45" r="2.2" fill="#505080" />
      <circle cx="30" cy="45" r="2.2" fill="#505080" />
      <circle cx="46" cy="45" r="2.2" fill="#505080" />
      <circle cx="66" cy="45" r="2.2" fill="#505080" />
    </svg>
  );
}

function DirectionGlyph({ dir }) {
  const dot = (cx, cy, r) => <circle key={`${cx}:${cy}`} cx={cx} cy={cy} r={r} fill="currentColor" />;
  const line = (d) => <path key={d} d={d} stroke="currentColor" strokeWidth="1" opacity="0.5" />;
  switch (dir) {
    case 'LR':
      return (
        <svg width="26" height="20" viewBox="0 0 28 22" fill="none">
          {line('M7 10 L20 5.5 M7 12 L20 16.5')}
          {dot(5, 11, 2.6)}{dot(22, 5, 1.9)}{dot(22, 17, 1.9)}
        </svg>
      );
    case 'RL':
      return (
        <svg width="26" height="20" viewBox="0 0 28 22" fill="none">
          {line('M21 10 L8 5.5 M21 12 L8 16.5')}
          {dot(23, 11, 2.6)}{dot(6, 5, 1.9)}{dot(6, 17, 1.9)}
        </svg>
      );
    case 'TB':
      return (
        <svg width="26" height="20" viewBox="0 0 28 22" fill="none">
          {line('M13 6.5 L7.5 15.5 M15 6.5 L20.5 15.5')}
          {dot(14, 4, 2.6)}{dot(6, 17.5, 1.9)}{dot(22, 17.5, 1.9)}
        </svg>
      );
    case 'BT':
      return (
        <svg width="26" height="20" viewBox="0 0 28 22" fill="none">
          {line('M13 15.5 L7.5 6.5 M15 15.5 L20.5 6.5')}
          {dot(14, 18, 2.6)}{dot(6, 4.5, 1.9)}{dot(22, 4.5, 1.9)}
        </svg>
      );
    case 'radial':
      return (
        <svg width="26" height="20" viewBox="0 0 28 22" fill="none">
          {line('M14 8.5 L14 4 M16.3 10.2 L21.5 7.5 M15.4 13.2 L19 18 M12.6 13.2 L9 18 M11.7 10.2 L6.5 7.5')}
          {dot(14, 11, 2.6)}
          {dot(14, 3.5, 1.5)}{dot(22.5, 7, 1.5)}{dot(19.5, 19, 1.5)}{dot(8.5, 19, 1.5)}{dot(5.5, 7, 1.5)}
        </svg>
      );
    default:
      return null;
  }
}

function AlgoGlyph({ algo }) {
  if (algo === 'cluster') {
    // 树状图：子节点按层对齐（dendrogram 形态）
    return (
      <svg width="40" height="26" viewBox="0 0 44 28" fill="none">
        <path d="M22 6 L22 9 M11 9 L33 9 M11 9 L11 12 M33 9 L33 12
                 M11 14 L11 18 M5 18 L17 18 M5 18 L5 22 M17 18 L17 22
                 M33 14 L33 18 M27 18 L39 18 M27 18 L27 22 M39 18 L39 22"
          stroke="currentColor" strokeWidth="1" opacity="0.5" />
        <circle cx="22" cy="4" r="2.3" fill="currentColor" />
        <circle cx="11" cy="12.5" r="1.9" fill="currentColor" />
        <circle cx="33" cy="12.5" r="1.9" fill="currentColor" />
        <circle cx="5" cy="23.5" r="1.6" fill="currentColor" />
        <circle cx="17" cy="23.5" r="1.6" fill="currentColor" />
        <circle cx="27" cy="23.5" r="1.6" fill="currentColor" />
        <circle cx="39" cy="23.5" r="1.6" fill="currentColor" />
      </svg>
    );
  }
  // 标准树：子节点深度随拓扑变化
  return (
    <svg width="40" height="26" viewBox="0 0 44 28" fill="none">
      <path d="M22 6 L11 12 M22 6 L33 12 M11 15 L5 22 M11 15 L17 22 M33 15 L27 22 M33 15 L39 22"
        stroke="currentColor" strokeWidth="1" opacity="0.5" />
      <circle cx="22" cy="4" r="2.3" fill="currentColor" />
      <circle cx="11" cy="13.5" r="1.9" fill="currentColor" />
      <circle cx="33" cy="13.5" r="1.9" fill="currentColor" />
      <circle cx="5" cy="23.5" r="1.6" fill="currentColor" />
      <circle cx="17" cy="23.5" r="1.6" fill="currentColor" />
      <circle cx="27" cy="23.5" r="1.6" fill="currentColor" />
      <circle cx="39" cy="23.5" r="1.6" fill="currentColor" />
    </svg>
  );
}

// ── 通用小组件 ────────────────────────────────────────────────────

function SectionLabel({ children }) {
  return (
    <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 6 }}>
      {children}
    </div>
  );
}

function CloseButton({ onClick }) {
  const [hover, setHover] = useState(false);
  return (
    <button type="button" onClick={onClick} aria-label="关闭"
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        width: 22, height: 22, borderRadius: 4, padding: 0,
        background: hover ? '#ffffff0a' : 'none', border: 'none',
        color: hover ? '#c0c0e0' : '#6060a0', cursor: 'pointer',
        transition: 'all 0.12s',
      }}>
      <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
        <path d="M3 3 L11 11 M11 3 L3 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </button>
  );
}

function TrackCard({ selected, color, title, desc, onClick, children }) {
  const [hover, setHover] = useState(false);
  return (
    <button type="button" onClick={onClick}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{
        position: 'relative', display: 'flex', flexDirection: 'column', gap: 6,
        padding: '10px 12px', borderRadius: 6, cursor: 'pointer', textAlign: 'left',
        background: selected ? `${color}10` : hover ? '#ffffff06' : '#0c0c1a',
        border: `1px solid ${selected ? `${color}55` : hover ? '#ffffff24' : '#ffffff10'}`,
        boxShadow: selected ? `0 0 18px ${color}1f` : 'none',
        transform: hover && !selected ? 'translateY(-1px)' : 'none',
        transition: 'all 0.15s',
      }}>
      <span style={{
        position: 'absolute', top: 8, right: 8, width: 14, height: 14, borderRadius: '50%',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        border: `1px solid ${selected ? color : '#ffffff22'}`,
        background: selected ? `${color}22` : 'transparent',
        transition: 'all 0.15s',
      }}>
        {selected && (
          <svg width="8" height="8" viewBox="0 0 10 10" fill="none">
            <path d="M2 5.2 L4.2 7.4 L8 3" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
      {children}
      <div>
        <div style={{ color: selected ? color : '#c0c0e0', fontSize: 12, fontWeight: 700, transition: 'color 0.15s' }}>{title}</div>
        <div style={{ color: '#6060a0', fontSize: 10, marginTop: 2, lineHeight: 1.4 }}>{desc}</div>
      </div>
    </button>
  );
}

function GlyphButton({ selected, color, title, label, onClick, children }) {
  const [hover, setHover] = useState(false);
  return (
    <button type="button" title={title} onClick={onClick}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4,
        flex: 1, padding: '7px 6px 5px', borderRadius: 5, cursor: 'pointer',
        background: selected ? `${color}1c` : hover ? '#ffffff08' : 'transparent',
        border: `1px solid ${selected ? `${color}66` : hover ? '#ffffff22' : '#ffffff10'}`,
        color: selected ? color : '#8080b0',
        transition: 'all 0.13s',
      }}>
      {children}
      {label && (
        <span style={{ fontSize: 9, fontWeight: selected ? 700 : 500, letterSpacing: '0.3px' }}>{label}</span>
      )}
    </button>
  );
}

// ── 主组件 ────────────────────────────────────────────────────────

export default function CreateProjectionModal({ onClose, onCreated }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [layoutType, setLayoutType] = useState('manual');
  const [family, setFamily] = useState('hierarchy');
  const [direction, setDirection] = useState('LR');
  const [algo, setAlgo] = useState('tree');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState(null);
  // 默认关系类型：未手动修改过时，Manual 用 RELATES、Schematic 用 CONTAINS（均为大写，遵循关系类型大写 convention）
  const [connType, setConnType] = useState('');
  const [connTypeTouched, setConnTypeTouched] = useState(false);

  const isSchematic = layoutType === 'schematic';
  const trackColor = isSchematic ? SCHEMATIC : ACCENT;
  const defaultConnType = isSchematic ? 'CONTAINS' : 'RELATES';
  const effectiveConnType = connTypeTouched ? connType : defaultConnType;
  const canCreate = name.trim().length > 0 && !creating;

  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function handleCreate() {
    if (!canCreate) return;
    setCreating(true);
    setError(null);
    try {
      const ct = (effectiveConnType || '').trim() || defaultConnType;
      const body = { name: name.trim(), description: description.trim(), layout_type: layoutType };
      if (isSchematic) {
        body.layout_family = family;
        body.settings_overrides = {
          direction,
          algo,
          defaultConnectionType: ct,
          // 默认关系类型自动加入映射表（parent-child）——hierarchy 布局会忽略未在映射表中的边类型
          relTypeMapping: { [ct]: 'parent-child' },
        };
      } else if (ct !== 'RELATES') {
        body.settings_overrides = { defaultConnectionType: ct };
      }
      const res = await fetch('/api/projections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || !data.id) throw new Error(data.error || `HTTP ${res.status}`);
      onCreated(data, body);
    } catch (err) {
      console.error('[CreateProjection] create failed:', err);
      setError(err.message || '创建失败');
      setCreating(false);
    }
  }

  return createPortal(
    <div
      data-kg-portal="create-projection"
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
      style={{
        position: 'fixed', inset: 0, zIndex: 1000,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(3, 5, 12, 0.82)',
        animation: 'kgFadeIn 0.15s ease-out',
      }}>
      <div style={{
        width: 440, maxHeight: '86vh', overflowY: 'auto',
        background: '#0b101d', border: '1px solid #ffffff14', borderRadius: 8,
        padding: '18px 20px 20px',
        boxShadow: '0 24px 70px rgba(0,0,0,0.65), 0 0 50px rgba(123,140,255,0.05)',
        animation: 'kgModalIn 0.18s ease-out',
      }}>
        {/* 头部 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16 }}>
          <div>
            <div style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', marginBottom: 4 }}>
              New Projection
            </div>
            <div style={{ color: '#e0e0f5', fontSize: 16, fontWeight: 700 }}>新建投影</div>
          </div>
          <CloseButton onClick={onClose} />
        </div>

        {/* 名称 */}
        <SectionLabel>Name</SectionLabel>
        <input
          autoFocus
          value={name}
          onChange={e => setName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') handleCreate(); }}
          placeholder="投影名称…"
          style={{
            width: '100%', padding: '8px 10px', fontSize: 12,
            background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 5,
            color: '#e0e0f0', outline: 'none', transition: 'border-color 0.13s',
          }}
          onFocus={e => e.currentTarget.style.borderColor = `${trackColor}55`}
          onBlur={e => e.currentTarget.style.borderColor = '#ffffff15'}
        />

        {/* 描述（可选） */}
        <div style={{ marginTop: 12 }}>
          <SectionLabel>Description · 可选</SectionLabel>
          <textarea
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="这个 Projection 的概述和上下文…"
            rows={2}
            style={{
              width: '100%', padding: '8px 10px', fontSize: 11, lineHeight: 1.5,
              background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 5,
              color: '#e0e0f0', outline: 'none', resize: 'vertical',
              transition: 'border-color 0.13s', fontFamily: 'inherit',
            }}
            onFocus={e => e.currentTarget.style.borderColor = `${trackColor}55`}
            onBlur={e => e.currentTarget.style.borderColor = '#ffffff15'}
          />
        </div>

        {/* ── 必选 · 创建时指定：决定布局结构，加粗强调 ── */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 16, marginBottom: 12 }}>
          <span style={{ color: trackColor, fontSize: 11, fontWeight: 800, letterSpacing: '1.5px' }}>必选</span>
          <span style={{ color: '#8080b0', fontSize: 10, letterSpacing: '0.3px' }}>创建时指定 · 决定布局结构</span>
          <span style={{ flex: 1, height: 1, background: `linear-gradient(90deg, ${trackColor}4d, transparent)` }} />
        </div>

        {/* 布局轨道：创建后不可更改 */}
        <div>
          <SectionLabel>Layout Track · 创建后不可更改</SectionLabel>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <TrackCard selected={!isSchematic} color={ACCENT} title="Manual"
              desc="自由力学布局，手动管理位置与权重"
              onClick={() => setLayoutType('manual')}>
              <ManualIllustration />
            </TrackCard>
            <TrackCard selected={isSchematic} color={SCHEMATIC} title="Schematic"
              desc="结构派生布局，坐标由关系拓扑推导"
              onClick={() => setLayoutType('schematic')}>
              <SchematicIllustration />
            </TrackCard>
          </div>
        </div>

        {/* Schematic 必选项：Layout Family + Algorithm（展开/收起动画） */}
        <div style={{
          display: 'grid',
          gridTemplateRows: isSchematic ? '1fr' : '0fr',
          opacity: isSchematic ? 1 : 0,
          transition: 'grid-template-rows 0.22s ease, opacity 0.18s ease',
        }}>
          <div style={{ overflow: 'hidden', minHeight: 0 }}>
            {/* Layout Family（layout_family 选项注册表驱动）· 创建后不可更改 */}
            <div style={{ marginTop: 14 }}>
              <SectionLabel>Layout Family · 创建后不可更改</SectionLabel>
              <div style={{ display: 'flex', gap: 6 }}>
                {LAYOUT_FAMILIES.map(dt => {
                  const enabled = dt.implemented;
                  const selected = family === dt.id;
                  return (
                    <button key={dt.id} type="button"
                      onClick={() => { if (enabled) setFamily(dt.id); }}
                      title={enabled ? dt.desc : `${dt.desc} · 尚未实现`}
                      style={{
                        flex: 1, padding: '6px 8px', borderRadius: 5,
                        background: selected ? `${SCHEMATIC}1c` : 'transparent',
                        border: `1px solid ${selected ? `${SCHEMATIC}66` : '#ffffff12'}`,
                        color: selected ? SCHEMATIC : '#9090c0',
                        fontSize: 11, fontWeight: selected ? 700 : 500,
                        cursor: enabled ? 'pointer' : 'default',
                        opacity: enabled ? 1 : 0.45,
                        transition: 'all 0.13s',
                      }}>
                      {dt.label}
                      {!enabled && (
                        <span style={{
                          display: 'block', fontSize: 8, letterSpacing: '0.5px', marginTop: 2,
                          color: '#505068', textTransform: 'uppercase',
                        }}>未实现</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Algorithm */}
            <div style={{ marginTop: 12 }}>
              <SectionLabel>Algorithm</SectionLabel>
              <div style={{ display: 'flex', gap: 6 }}>
                {ALGOS.map(a => (
                  <GlyphButton key={a.id} title={a.label} label={a.label} color={SCHEMATIC}
                    selected={algo === a.id} onClick={() => setAlgo(a.id)}>
                    <AlgoGlyph algo={a.id} />
                  </GlyphButton>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* ── 可选 · 创建后可随时更改 ── */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 18, marginBottom: 12 }}>
          <span style={{ color: '#6060a0', fontSize: 10, fontWeight: 700, letterSpacing: '1.5px' }}>可选</span>
          <span style={{ color: '#505080', fontSize: 10, letterSpacing: '0.3px' }}>创建后可在设置中随时更改</span>
          <span style={{ flex: 1, height: 1, background: 'linear-gradient(90deg, #ffffff14, transparent)' }} />
        </div>

        {/* 默认关系类型 */}
        <div>
          <SectionLabel>默认关系类型</SectionLabel>
          <input
            value={effectiveConnType}
            onChange={e => { setConnType(e.target.value); setConnTypeTouched(true); }}
            placeholder={defaultConnType}
            style={{
              width: '100%', padding: '8px 10px', fontSize: 12,
              background: '#0c0c1a', border: '1px solid #ffffff15', borderRadius: 5,
              color: '#e0e0f0', outline: 'none', transition: 'border-color 0.13s',
            }}
            onFocus={e => e.currentTarget.style.borderColor = `${trackColor}55`}
            onBlur={e => e.currentTarget.style.borderColor = '#ffffff15'}
          />
          {isSchematic && (
            <div style={{ color: '#505080', fontSize: 9, marginTop: 4, lineHeight: 1.4 }}>
              将自动加入关系映射表（parent-child），作为层级边参与布局
            </div>
          )}
        </div>

        {/* Schematic 可选项：Direction（展开/收起动画） */}
        <div style={{
          display: 'grid',
          gridTemplateRows: isSchematic ? '1fr' : '0fr',
          opacity: isSchematic ? 1 : 0,
          transition: 'grid-template-rows 0.22s ease, opacity 0.18s ease',
        }}>
          <div style={{ overflow: 'hidden', minHeight: 0 }}>
            <div style={{ marginTop: 12 }}>
              <SectionLabel>Direction</SectionLabel>
              <div style={{ display: 'flex', gap: 6 }}>
                {DIRECTIONS.map(rd => (
                  <GlyphButton key={rd.id} title={rd.label} color={SCHEMATIC}
                    selected={direction === rd.id} onClick={() => setDirection(rd.id)}>
                    <DirectionGlyph dir={rd.id} />
                  </GlyphButton>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* 错误提示 */}
        {error && (
          <div style={{
            marginTop: 12, padding: '6px 9px', borderRadius: 4, fontSize: 10,
            background: '#4a2a2a', border: '1px solid #5a3535', color: '#de8b8b',
          }}>
            {error}
          </div>
        )}

        {/* 底部操作 */}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
          <button type="button" onClick={onClose}
            style={{
              padding: '7px 14px', fontSize: 11, fontWeight: 600, borderRadius: 5,
              background: 'transparent', border: '1px solid #ffffff15',
              color: '#9090c0', cursor: 'pointer', transition: 'all 0.12s',
            }}
            onMouseEnter={e => { e.currentTarget.style.borderColor = '#ffffff30'; e.currentTarget.style.color = '#c0c0e0'; }}
            onMouseLeave={e => { e.currentTarget.style.borderColor = '#ffffff15'; e.currentTarget.style.color = '#9090c0'; }}>
            取消
          </button>
          <button type="button" onClick={handleCreate} disabled={!canCreate}
            style={{
              padding: '7px 18px', fontSize: 11, fontWeight: 700, borderRadius: 5,
              background: canCreate ? trackColor : '#ffffff08',
              border: `1px solid ${canCreate ? trackColor : '#ffffff10'}`,
              color: canCreate ? '#0a0e1a' : '#505068',
              cursor: canCreate ? 'pointer' : 'default',
              boxShadow: canCreate ? `0 0 16px ${trackColor}33` : 'none',
              transition: 'all 0.15s',
            }}
            onMouseEnter={e => { if (canCreate) e.currentTarget.style.filter = 'brightness(1.12)'; }}
            onMouseLeave={e => { e.currentTarget.style.filter = 'none'; }}>
            {creating ? '创建中…' : '创建'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
