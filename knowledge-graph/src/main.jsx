import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import App from './App';
import { useStore } from './store';
import { enqueue } from './executor';

// 挂到 window 方便 console 调试：__store.getState().redoStack.length
window.__store = useStore;
window.__executor = { enqueue };

// ── 全局 fetch 拦截器：后端（>=500）或网络错误时 toast ──
function _showToast(message, duration = 3000) {
  const el = document.createElement('div');
  el.textContent = message;
  el.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:9999;background:#f38ba8;color:#1e1e2e;padding:8px 16px;border-radius:6px;font-size:13px;font-family:system-ui,sans-serif;opacity:0;transition:opacity 0.3s;pointer-events:none;';
  document.body.appendChild(el);
  requestAnimationFrame(() => { el.style.opacity = '1'; });
  setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 300); }, duration);
}

const _originalFetch = window.fetch.bind(window);
window.fetch = function(input, init) {
  return _originalFetch(input, init).then(res => {
    if (!res.ok && res.status >= 500) {
      _showToast('后端服务异常，请检查 Neo4j 是否正常运行');
    }
    return res;
  }).catch(err => {
    _showToast('后端连接失败，请检查服务器是否正在运行');
    throw err;
  });
};

ReactDOM.createRoot(document.getElementById('root')).render(<App />);