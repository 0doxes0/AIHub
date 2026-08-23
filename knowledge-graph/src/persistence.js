const DB_NAME = 'knowledge-graph-undo';
const DB_VERSION = 1;
const STORE_NAME = 'stacks';
const KEY = 'current';
const VIEWPORT_KEY = 'viewport';
const PRE_FOCUS_KEY = 'preFocusSnapshot';
const PROJECTION_KEY = 'currentProjectionId';
const PROJECTION_CONVERGED_KEY = 'projectionConverged';
const VIEWPORT_MAP_KEY = 'viewportMap';
const PROJECTION_MRU_KEY = 'projectionMRU';
const SHOW_TRASH_KEY = 'showTrash';
const SETTINGS_KEY = 'settings';

function isFiniteViewport(viewport) {
  return Number.isFinite(viewport?.x)
    && Number.isFinite(viewport?.y)
    && Number.isFinite(viewport?.zoom);
}

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = (event) => resolve(event.target.result);
    request.onerror = (event) => reject(event.target.error);
  });
}

export async function saveStacks(undoStack, redoStack) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({ undoStack, redoStack }, KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] saveStacks failed:', err);
  }
}

export async function loadStacks() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(KEY);
      request.onsuccess = () => {
        const data = request.result;
        db.close();
        resolve(data ? { undoStack: data.undoStack || [], redoStack: data.redoStack || [] } : null);
      };
      request.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] loadStacks failed:', err);
    return null;
  }
}

// ─── Viewport 半持久化 ─────────────────────────────────────────────────────

export async function saveViewport(viewport) {
  if (!isFiniteViewport(viewport)) {
    console.error('[persistence] refusing to save invalid viewport:', viewport);
    return;
  }
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(viewport, VIEWPORT_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] saveViewport failed:', err);
  }
}

export async function clearViewport() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(VIEWPORT_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] clearViewport failed:', err);
  }
}

export async function loadViewport() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(VIEWPORT_KEY);
      request.onsuccess = () => {
        const data = request.result;
        db.close();
        resolve(data || null);
      };
      request.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] loadViewport failed:', err);
    return null;
  }
}

// ─── PreFocus 快照持久化 ─────────────────────────────────────────────────
// 进入Focus模式前保存alpha+viewport+全量节点坐标，退出到Normal时统一恢复。
// 与viewport共用同一个IndexedDB store，用独立key区分。

export async function savePreFocusSnapshot(snapshot) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(snapshot, PRE_FOCUS_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] savePreFocusSnapshot failed:', err);
  }
}

export async function loadPreFocusSnapshot() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(PRE_FOCUS_KEY);
      request.onsuccess = () => {
        const data = request.result;
        db.close();
        resolve(data || null);
      };
      request.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] loadPreFocusSnapshot failed:', err);
    return null;
  }
}

// ─── Current Projection 持久化 ─────────────────────────────────────────────

export async function saveProjection(projectionId) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(projectionId, PROJECTION_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] saveProjection failed:', err);
  }
}

export async function loadProjection() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(PROJECTION_KEY);
      request.onsuccess = () => {
        const data = request.result;
        db.close();
        resolve(data || null);
      };
      request.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] loadProjection failed:', err);
    return null;
  }
}

// ─── Projection 收敛状态持久化 ─────────────────────────────────────────────

export async function saveProjectionConverged(converged) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(converged, PROJECTION_CONVERGED_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] saveProjectionConverged failed:', err);
  }
}

export async function loadProjectionConverged() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(PROJECTION_CONVERGED_KEY);
      request.onsuccess = () => {
        const data = request.result;
        db.close();
        resolve(data || null);
      };
      request.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] loadProjectionConverged failed:', err);
    return null;
  }
}

// ─── Per-Projection Viewport Map 持久化 ─────────────────────────────────────
// 存储每个projection的viewport状态，切换时恢复对应projection的viewport

export async function saveViewportMap(viewportMap) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(viewportMap, VIEWPORT_MAP_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] saveViewportMap failed:', err);
  }
}

export async function loadViewportMap() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(VIEWPORT_MAP_KEY);
      request.onsuccess = () => {
        const data = request.result;
        db.close();
        resolve(data || null);
      };
      request.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] loadViewportMap failed:', err);
    return null;
  }
}

// ─── Projection MRU（最近使用顺序）持久化 ──────────────────────────────────
// projection 列表排序用：最近使用的排最前（id 数组，越前越新）。

export async function saveProjectionMRU(mru) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(mru, PROJECTION_MRU_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] saveProjectionMRU failed:', err);
  }
}

export async function loadProjectionMRU() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(PROJECTION_MRU_KEY);
      request.onsuccess = () => {
        const data = request.result;
        db.close();
        resolve(data || null);
      };
      request.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] loadProjectionMRU failed:', err);
    return null;
  }
}

// ─── Show Trash 状态持久化 ─────────────────────────────────────────────────

export async function saveShowTrash(showTrash) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(showTrash, SHOW_TRASH_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] saveShowTrash failed:', err);
  }
}

export async function loadShowTrash() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(SHOW_TRASH_KEY);
      request.onsuccess = () => {
        const data = request.result;
        db.close();
        resolve(data ?? null);
      };
      request.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] loadShowTrash failed:', err);
    return null;
  }
}

// ─── UI Settings 持久化 ────────────────────────────────────────────────────

export async function saveSettings(settings) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(settings, SETTINGS_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] saveSettings failed:', err);
  }
}

export async function loadSettings() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(SETTINGS_KEY);
      request.onsuccess = () => {
        const data = request.result;
        db.close();
        resolve(data ?? null);
      };
      request.onerror = (event) => { db.close(); reject(event.target.error); };
    });
  } catch (err) {
    console.error('[persistence] loadSettings failed:', err);
    return null;
  }
}
