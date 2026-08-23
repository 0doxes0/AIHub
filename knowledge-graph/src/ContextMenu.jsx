import { useEffect, useRef } from 'react';

function buildMenuItems(target) {
  if (target?.kind === 'node') {
    return [
      { id: 'edit-node', label: 'Edit Node', shortcut: null },
      { id: 'delete-node', label: 'Delete Node', shortcut: null },
    ];
  }
  if (target?.kind === 'edge') {
    return [
      { id: 'edit-edge', label: 'Edit Edge', shortcut: null },
      { id: 'delete-edge', label: 'Delete Edge', shortcut: null },
    ];
  }
  return [
    { id: 'add-node', label: 'Add Node', shortcut: 'N' },
  ];
}

export default function ContextMenu({ position, worldPos, target, selectedNodeIds, onClose, onAddNode, onEditNode, onDeleteNode, onEditEdge, onDeleteEdge }) {
  const menuRef = useRef(null);

  // 点击菜单外部关闭由 App.jsx 中央背景 click / 节点 click 统一负责（dismissTransientOverlays）。

  // Esc 关闭
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const menuItems = buildMenuItems(target);

  const handleItemClick = (item) => {
    if (item.id === 'add-node') {
      onAddNode(worldPos);
    } else if (item.id === 'edit-node') {
      onEditNode(target.id);
    } else if (item.id === 'delete-node') {
      onDeleteNode(target.id);
    } else if (item.id === 'edit-edge') {
      onEditEdge(target.id);
    } else if (item.id === 'delete-edge') {
      onDeleteEdge(target.id);
    }
    onClose();
  };

  // 防止菜单溢出屏幕边缘
  const menuWidth = 200;
  const menuHeight = menuItems.length * 38 + 12; // 每项38px + 上下padding
  const adjustedX = Math.min(position.x, window.innerWidth - menuWidth - 8);
  const adjustedY = Math.min(position.y, window.innerHeight - menuHeight - 8);

  return (
    <div
      ref={menuRef}
      style={{
        position: 'fixed',
        left: adjustedX,
        top: adjustedY,
        zIndex: 2000,
        minWidth: '180px',
        background: '#0a0d17',
        border: '1px solid #7b8cff22',
        borderRadius: '8px',
        boxShadow: '0 4px 24px rgba(0,0,0,0.6), 0 0 20px #7b8cff0d',
        padding: '6px 0',
        animation: 'ctxMenuFadeIn 0.15s ease-out',
        backdropFilter: 'blur(8px)',
      }}
    >
      {menuItems.map((item) => (
        <div
          key={item.id}
          onClick={() => handleItemClick(item)}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '9px 16px',
            cursor: 'pointer',
            color: '#c3c3e6',
            fontSize: '13px',
            transition: 'background 120ms ease, color 120ms ease',
            userSelect: 'none',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.background = '#7b8cff14';
            e.currentTarget.style.color = '#ffffff';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = 'transparent';
            e.currentTarget.style.color = '#c3c3e6';
          }}
        >
          <span>{item.label}</span>
          {item.shortcut && (
            <span style={{
              fontSize: '10px',
              color: '#4a4a7a',
              letterSpacing: '0.5px',
            }}>
              {item.shortcut}
            </span>
          )}
        </div>
      ))}

      <style>{`
        @keyframes ctxMenuFadeIn {
          from { opacity: 0; transform: translateY(4px); }
          to { opacity: 1; transform: translateY(0); }
        }
      `}</style>
    </div>
  );
}
