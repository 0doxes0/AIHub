import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';

/**
 * AutocompleteInput — 支持单选/多选的搜索输入组件
 *
 * Props:
 *   mode: 'single' | 'multi'
 *   value: string (single) | string[] (multi)
 *   onChange: (newValue) => void
 *   fetchCandidates: () => Promise<string[]> — 聚焦时获取全量候选
 *   placeholder?: string
 *   accentColor?: string
 *   onCreate?: (name) => Promise<any> — 创建新项，返回包含name的对象
 *   createEndpoint?: string — 默认POST端点（如 '/api/tags'），onCreate未传时使用
 */
export default function AutocompleteInput({
  mode = 'single',
  value,
  onChange,
  fetchCandidates,
  placeholder = '',
  accentColor = '#7b8cff',
  onCreate,
  createEndpoint,
  renderDropdownInPortal = false,
}) {
  const [inputValue, setInputValue] = useState('');
  const [candidates, setCandidates] = useState([]);      // 全量候选
  const [filtered, setFiltered] = useState([]);           // 过滤后的候选项
  const [isOpen, setIsOpen] = useState(false);
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const [isLoading, setIsLoading] = useState(false);
  const [isFocused, setIsFocused] = useState(false);

  const containerRef = useRef(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const blurTimerRef = useRef(null);
  const [portalPosition, setPortalPosition] = useState(null);

  const updatePortalPosition = useCallback(() => {
    if (!renderDropdownInPortal || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    setPortalPosition({ left: rect.left, top: rect.bottom + 4, width: rect.width });
  }, [renderDropdownInPortal]);

  useEffect(() => {
    if (!isOpen || !renderDropdownInPortal) return;
    updatePortalPosition();
    window.addEventListener('resize', updatePortalPosition);
    window.addEventListener('scroll', updatePortalPosition, true);
    return () => {
      window.removeEventListener('resize', updatePortalPosition);
      window.removeEventListener('scroll', updatePortalPosition, true);
    };
  }, [isOpen, renderDropdownInPortal, updatePortalPosition]);

  // 本地过滤
  useEffect(() => {
    if (!inputValue.trim()) {
      setFiltered(candidates);
      setHighlightIndex(-1);
      return;
    }
    const q = inputValue.toLowerCase();
    const matches = candidates.filter(c =>
      (typeof c === 'string' ? c : c.name).toLowerCase().includes(q)
    );
    setFiltered(matches);
    setHighlightIndex(matches.length > 0 ? 0 : -1);
  }, [inputValue, candidates]);

  // 点击外部关闭
  useEffect(() => {
    const handleClickOutside = (e) => {
      const outside = containerRef.current
        && !containerRef.current.contains(e.target)
        && !(renderDropdownInPortal && listRef.current?.contains(e.target));
      if (outside) {
        setIsOpen(false);
        setIsFocused(false);
        setInputValue('');
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [renderDropdownInPortal]);

  // 聚焦时加载候选
  const handleFocus = useCallback(async () => {
    setIsFocused(true);
    setIsOpen(true);
    if (candidates.length > 0) return; // 已加载过
    setIsLoading(true);
    try {
      const data = await fetchCandidates();
      // 统一为 {name, ...} 格式
      const normalized = data.map(item =>
        typeof item === 'string' ? { name: item } : item
      );
      setCandidates(normalized);
    } catch (err) {
      console.error('[AutocompleteInput] fetch failed:', err);
    } finally {
      setIsLoading(false);
    }
  }, [fetchCandidates, candidates.length]);

  // 选中某项
  const selectItem = useCallback(async (item) => {
    const name = typeof item === 'string' ? item : item.name;
    if (mode === 'single') {
      onChange(name);
      setIsOpen(false);
      setIsFocused(false);
      setInputValue('');
    } else {
      // multi: 添加（去重）
      const arr = Array.isArray(value) ? value : [];
      if (!arr.includes(name)) {
        onChange([...arr, name]);
      }
      setInputValue('');
      // 保持下拉打开以便继续添加
      inputRef.current?.focus();
    }
  }, [mode, onChange, value]);

  // 移除某项（仅multi模式）
  const removeItem = useCallback((name) => {
    if (mode !== 'multi') return;
    const arr = Array.isArray(value) ? value : [];
    onChange(arr.filter(v => v !== name));
  }, [mode, onChange, value]);

  // 创建新项
  const createItem = useCallback(async (name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      let created;
      if (onCreate) {
        created = await onCreate(trimmed);
      } else if (createEndpoint) {
        const res = await fetch(createEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: trimmed }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        created = await res.json();
      } else {
        // 无创建能力，直接当纯文本用
        created = { name: trimmed };
      }
      // 加入本地候选缓存
      setCandidates(prev => {
        if (prev.some(c => c.name === created.name)) return prev;
        return [...prev, created];
      });
      // 选中
      await selectItem(created);
    } catch (err) {
      console.error('[AutocompleteInput] create failed:', err);
    }
  }, [onCreate, createEndpoint, selectItem]);

  // 键盘处理
  const handleKeyDown = (e) => {
    if (!isOpen) {
      if (e.key === 'Enter' && inputValue.trim()) {
        e.preventDefault();
        e.stopPropagation();
        createItem(inputValue);
      }
      return;
    }

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        e.stopPropagation();
        setHighlightIndex(prev =>
          prev < filtered.length - 1 ? prev + 1 : 0
        );
        break;
      case 'ArrowUp':
        e.preventDefault();
        e.stopPropagation();
        setHighlightIndex(prev =>
          prev > 0 ? prev - 1 : filtered.length - 1
        );
        break;
      case 'Enter':
        e.preventDefault();
        e.stopPropagation();
        if (highlightIndex >= 0 && highlightIndex < filtered.length) {
          selectItem(filtered[highlightIndex]);
        } else if (inputValue.trim()) {
          // 无匹配项 → 创建
          createItem(inputValue);
        }
        break;
      case 'Escape':
        setIsOpen(false);
        setIsFocused(false);
        setInputValue('');
        break;
      case 'Backspace':
        if (!inputValue && mode === 'multi' && Array.isArray(value) && value.length > 0) {
          removeItem(value[value.length - 1]);
        }
        break;
    }
  };

  // 滚动高亮项到可见区域
  useEffect(() => {
    if (!listRef.current || highlightIndex < 0) return;
    const items = listRef.current.children;
    if (items[highlightIndex]) {
      items[highlightIndex].scrollIntoView({ block: 'nearest' });
    }
  }, [highlightIndex]);

  const selectedSet = new Set(mode === 'multi' && Array.isArray(value) ? value : []);

  return (
    <div ref={containerRef} style={{ position: 'relative', width: '100%' }}>
      {/* 输入区域 */}
      <div
        style={{
          display: 'flex', flexWrap: 'wrap', gap: '4px', alignItems: 'center',
          background: '#0e1424', border: `1px solid ${isOpen ? accentColor : '#1a2340'}`,
          borderRadius: '6px', padding: '6px 10px', minHeight: '38px',
          cursor: 'text',
          transition: 'border-color 180ms ease, box-shadow 180ms ease',
          boxShadow: isOpen ? `0 0 0 3px ${accentColor}18` : 'none',
        }}
        onClick={() => {
          if (mode === 'single' && value) {
            // 已选中值：清除 onBlur 定时器，直接打开下拉列表
            if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
            setIsOpen(true);
            setIsFocused(true);
            if (candidates.length === 0) handleFocus();
          } else {
            inputRef.current?.focus();
          }
        }}
      >
        {/* single模式：非聚焦时显示当前值（像select） */}
        {mode === 'single' && !isFocused && value && (
          <span style={{
            color: '#dce4f0', fontSize: '13px', flex: 1,
            display: 'flex', alignItems: 'center', gap: '8px',
          }}>
            {/* 颜色指示点 */}
            {candidates.find(c => c.name === value)?.color && (
              <span style={{
                width: '8px', height: '8px', borderRadius: '50%',
                background: candidates.find(c => c.name === value).color,
                flexShrink: 0,
              }} />
            )}
            {value}
          </span>
        )}

        {/* 已选chips（multi模式） */}
        {mode === 'multi' && Array.isArray(value) && value.map((name, i) => (
          <span key={name} style={{
            display: 'inline-flex', alignItems: 'center', gap: '4px',
            background: '#131d33', color: '#7eb8da', padding: '2px 10px',
            borderRadius: '12px', fontSize: '11.5px', fontWeight: 500,
            border: '1px solid rgba(126,184,218,0.18)',
          }}>
            {name}
            <button
              onClick={(e) => { e.stopPropagation(); removeItem(name); }}
              style={{
                background: 'none', border: 'none', color: '#3d4f66',
                cursor: 'pointer', fontSize: '13px', lineHeight: 1, padding: 0,
              }}
            >×</button>
          </span>
        ))}

        {/* 输入框始终渲染。single模式非聚焦有值时用opacity/position隐藏（不可见但可聚焦），
            避免display:none导致focus()被浏览器忽略的死锁 */}
        <input
          ref={inputRef}
          value={inputValue}
          onChange={e => { setInputValue(e.target.value); if (!isOpen) setIsOpen(true); }}
          onFocus={handleFocus}
          onBlur={() => {
            // 延迟关闭，让onMouseDown有机会触发selectItem
            if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
            blurTimerRef.current = setTimeout(() => {
              blurTimerRef.current = null;
              setIsFocused(false);
              setIsOpen(false);
              setInputValue('');
            }, 150);
          }}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          style={{
            ...(mode === 'single' && !isFocused && value
              ? { opacity: 0, position: 'absolute', pointerEvents: 'none', width: '1px', height: '1px' }
              : { flex: 1, minWidth: '60px' }),
            background: 'transparent', border: 'none', color: '#dce4f0', outline: 'none',
            fontSize: '13px', fontFamily: 'Inter, sans-serif',
          }}
        />
      </div>

      {/* 下拉列表 */}
      {isOpen && (() => {
        const dropdown = (
        <div style={{
          position: renderDropdownInPortal ? 'fixed' : 'absolute',
          top: renderDropdownInPortal ? portalPosition?.top : '100%',
          left: renderDropdownInPortal ? portalPosition?.left : 0,
          width: renderDropdownInPortal ? portalPosition?.width : undefined,
          right: renderDropdownInPortal ? undefined : 0,
          zIndex: renderDropdownInPortal ? 1300 : 1100,
          marginTop: '4px', background: '#0e1424', border: `1px solid ${accentColor}22`,
          borderRadius: '6px', maxHeight: '200px', overflowY: 'auto',
          boxShadow: `0 8px 24px rgba(0,0,0,0.4)`,
          overscrollBehavior: 'contain',
        }} onWheel={e => e.stopPropagation()}>
          {isLoading ? (
            <div style={{ padding: '10px 14px', color: '#3d4f66', fontSize: '12px' }}>
              Loading...
            </div>
          ) : filtered.length === 0 && !inputValue.trim() ? (
            <div style={{ padding: '10px 14px', color: '#3d4f66', fontSize: '12px' }}>
              No items yet
            </div>
          ) : (
            <div ref={listRef}>
              {filtered.map((item, i) => {
                const name = typeof item === 'string' ? item : item.name;
                const isSelected = selectedSet.has(name);
                const isHighlighted = i === highlightIndex;
                return (
                  <div
                    key={name}
                    onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); selectItem(item); }}
                    onMouseEnter={() => setHighlightIndex(i)}
                    style={{
                      padding: '8px 14px', fontSize: '12.5px', cursor: 'pointer',
                      color: isSelected ? accentColor : '#dce4f0',
                      background: isHighlighted ? `${accentColor}14` : 'transparent',
                      display: 'flex', alignItems: 'center', gap: '8px',
                      opacity: isSelected ? 0.6 : 1,
                    }}
                  >
                    {/* Type颜色指示点 */}
                    {item.color && (
                      <span style={{
                        width: '8px', height: '8px', borderRadius: '50%',
                        background: item.color, flexShrink: 0,
                      }} />
                    )}
                    {name}
                    {isSelected && <span style={{ marginLeft: 'auto', fontSize: '10px', color: '#3d4f66' }}>✓</span>}
                  </div>
                );
              })}

              {/* 创建新项 */}
              {inputValue.trim() && !filtered.some(c =>
                (typeof c === 'string' ? c : c.name).toLowerCase() === inputValue.trim().toLowerCase()
              ) && (
                <div
                  onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); createItem(inputValue); }}
                  onMouseEnter={() => setHighlightIndex(filtered.length)}
                  style={{
                    padding: '8px 14px', fontSize: '12.5px', cursor: 'pointer',
                    color: accentColor,
                    background: highlightIndex === filtered.length ? `${accentColor}14` : 'transparent',
                    borderTop: `1px solid ${accentColor}15`,
                    fontStyle: 'italic',
                  }}
                >
                  + Create "{inputValue.trim()}"
                </div>
              )}
            </div>
          )}
        </div>
        );
        return renderDropdownInPortal && portalPosition
          ? createPortal(dropdown, document.body)
          : dropdown;
      })()}
    </div>
  );
}
