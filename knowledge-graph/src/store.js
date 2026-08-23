import { create } from 'zustand';
import { FOCUS, LOD_THRESHOLDS } from './config';
import { prepareNodes, linkEdges } from './nodePreparation';
import { saveStacks, loadStacks, saveViewport, clearViewport, loadViewport, saveProjection, loadProjection, saveProjectionConverged, loadProjectionConverged, saveViewportMap, loadViewportMap, saveProjectionMRU, loadProjectionMRU, savePreFocusSnapshot, loadPreFocusSnapshot, saveShowTrash, loadShowTrash, saveSettings, loadSettings } from './persistence';
import { enqueue, registerActionLayoutInvoker } from './executor';

// 持久化 debounce：栈变化后 500ms 写入 IndexedDB，避免高频写入
// 立即持久化undo/redo栈到IndexedDB，不设debounce。
// undo/redo是用户手动操作，频率极低，debounce没有收益，反而导致刷新丢栈。
function _schedulePersist() {
  const { undoStack, redoStack } = useStore.getState();
  saveStacks(undoStack, redoStack).then(() => {
  }).catch(err => {
    console.error('[_schedulePersist] saveStacks failed:', err);
  });
}

// Viewport 持久化 debounce：1s 写入，避免高频 pan/zoom 触发写入
let _viewportPersistTimer = null;
function _scheduleViewportPersist() {
  if (_viewportPersistTimer) clearTimeout(_viewportPersistTimer);
  _viewportPersistTimer = setTimeout(() => {
    const { viewport, viewportMap, currentProjectionId, showTrash } = useStore.getState();
    // 保存全局viewport（兼容旧逻辑）
    saveViewport(viewport);
    // 保存到per-projection viewportMap（非trash时）
    if (!showTrash) {
      const newMap = { ...viewportMap, [currentProjectionId]: viewport };
      useStore.setState({ viewportMap: newMap });
      saveViewportMap(newMap);
    }
  }, 1000);
}

// Settings 持久化 debounce：500ms 写入，避免高频 slider 拖动触发写入
let _settingsPersistTimer = null;
function _scheduleSettingsPersist() {
  if (_settingsPersistTimer) clearTimeout(_settingsPersistTimer);
  _settingsPersistTimer = setTimeout(() => {
    const { settings } = useStore.getState();
    saveSettings(settings);
  }, 500);
}

function resolveProjectionInteraction(layoutType, layoutFamily) {
  const canEditManualLayout = layoutType === 'manual';
  const usesForceSimulation = layoutType === 'manual';
  return {
    canDragNodes: canEditManualLayout,
    canEditManualLayout,
    usesForceSimulation,
    recomputesLayoutAfterTopologyChange: layoutType === 'schematic',
    canDragToReparent: layoutType === 'schematic' && layoutFamily === 'hierarchy',
  };
}

export const useStore = create((set, get) => ({
  nodes: [],
  edges: [],
  edgeGeometryRevision: 0,
  invalidateEdgeGeometry: () => set(state => ({ edgeGeometryRevision: state.edgeGeometryRevision + 1 })),
  selectedNodeIds: new Set(),
  viewport: { x: 0, y: 0, zoom: 1 },
  viewportMap: {},  // { [projectionId]: { x, y, zoom } } per-projection viewport记忆
  projectionMRU: [],  // projection 最近使用顺序（id 数组，越前越新），用于列表排序
  viewportReady: false, // viewport 从 IndexedDB 加载并应用前为 false，避免闪烁
  mode: 'normal', // normal | focus | edit
  currentProjectionId: 'default',
  projectionConverged: {},  // { [projectionId]: boolean } 力学收敛状态，switchProjection时据此决定alpha

  // Canonical inherited Projection settings. Renderer and force code consume
  // only resolvedProjectionSettings; raw local overrides remain separate.
  globalProjectionSettings: {},
  projectionSettingsConfig: { parentId: 'global', localOverrides: {} },
  resolvedProjectionSettings: {},
  projectionSettingsChain: [],
  projectionSettingsProvenance: {},
  projectionSettingsLoading: false,
  projectionSettingsError: null,
  _projectionSettingsRequestVersion: 0,
  // Transitional compatibility shape for the existing editor. Do not use in
  // renderer/force code; it will be removed when the inheritance UI is built.
  // layout_type / layout_family 是 projection 的不可变身份（创建时指定），不是可继承设置。
  projectionSettings: { layout_type: 'manual', layout_family: null },
  // Interaction consumers read only this resolved capability surface. The
  // layout track owns geometry permissions; source permissions are added here
  // when the Projection rules for nodes and relations are implemented.
  resolvedProjectionInteraction: resolveProjectionInteraction(null, null),
  
  // 刷新时 projection 列表缓存
  _projectionsCache: [],

  showTrash: false,
  trashVersion: 0,
  setShowTrash: (v) => { set({ showTrash: v }); saveShowTrash(v); },

  focusNodeId: null,
  focusNodeCoords: {}, // { [nodeId]: { x, y } } 临时坐标层，仅focus mode有效
  focusHopMap: {},     // { [nodeId]: hopCount }
  focusTreeEdgeIds: new Set(), // Dijkstra最短路径树上的边ID，focus mode下只渲染这些

  detailNodeId: null,  // LOD -1 详情卡片模式，非null时只渲染该节点的详情卡片

  editNodeId: null,    // 编辑模式，非null时显示EditModal

  // undo/redo projection-settings 后，通知 UI 弹出设置面板
  _pendingOpenSettings: false,
  setPendingOpenSettings: (v) => set({ _pendingOpenSettings: v }),

  refEditNodeId: null,

  // Edit操作的原始节点快照：打开编辑框时捕获，不入栈。
  // PATCH成功后由upsertEditAction消费，用于构造affected。
  _editOriginalNode: null,

  // Drag操作的待确认快照：mousedown时捕获拖拽前全量状态，不入栈。
  // PATCH成功后用于pushSnapshot的forceUndoState，失败后用于回滚。
  // 结构：{ nodeCoords: [{id, x, y, weight, mobility, refx, refy, refStrength}], alpha }
  _pendingDragSnapshot: null,
  _dragInProgress: false,

  // PreFocus快照：进入Focus前保存{alpha, viewport:{x,y,zoom}, nodeCoords:[{id,x,y}]}
  // 任何情况下进入Normal模式时统一从此快照恢复坐标、viewport、alpha。
  // 同时持久化到IndexedDB，刷新后也能恢复。
  _preFocusSnapshot: null,
  _pendingRestore: false,  // setMode('normal')时设为true，tick循环检测到后执行恢复

  settings: {
    focusHops: FOCUS.DEFAULT_HOPS,
    hopRadiusX: FOCUS.HOP_RADIUS_X,
    hopRadiusY: FOCUS.HOP_RADIUS_Y,
    animBias: 1.0,
    fontBias: 1.0,
    nodeFloatLod4: true,
    nodeFloatLod3: true,
    nodeFloatLod2: true,
    externalEdgeRendering: 'rough',
    forceTheta: 0.9,
    zoomSpeed: 1.0,
    edgeAutoPanZonePx: 72,
    edgeAutoPanMaxSpeed: 900,
    edgeAutoPanAcceleration: 2.0,
    edgeAutoPanResponse: 7.0,
    edgeAutoPanDrag: 4.5,
    debugProfiling: false,
    maxUndoSize: 128,
    searchHighlightIntensity: 1.0,
    colorScheme: 'dark', // 'dark' | 'light' | 'system'
    chargeStrength: -3000,
    linkDistance: 350,
    centerStrength: 0.01,
    alphaDecay: 0.008,
    convergenceAlpha: 0.01,
  },

  // Type 颜色映射：{ [typeName]: '#hex' }，来源 GET /api/node-types（Neo4j :NodeType）。
  // lodRenderer.getTypeColor 和所有 UI 组件统一从此处读取，不再各自硬编码。
  typeColors: {},
  // Type 引用数：{ [typeName]: number }，与颜色同一次 fetch 获得。
  // 设置面板据此为 count===0 的类型显示删除按钮（与后端 DELETE 守卫同源）。
  typeInstanceCounts: {},

  // 搜索状态
  searchQuery: '',
  searchResultIds: new Set(),
  setSearchQuery: (query) => set({ searchQuery: query }),
  setSearchResultIds: (ids) => set({ searchResultIds: ids }),
  clearSearch: () => set({ searchQuery: '', searchResultIds: new Set() }),

  // 搜索跳转：点击搜索结果后居中到该节点（用 _jumpToNodeTs 确保每次点击都触发 effect）
  jumpToNodeId: null,
  _jumpToNodeTs: 0,
  jumpToNode: (nodeId) => set((state) => ({
    jumpToNodeId: nodeId,
    _jumpToNodeTs: state._jumpToNodeTs + 1,
  })),

  setNodes: (nodes) => set({ nodes }),
  setEdges: (edges) => set({ edges }),

  /**
   * 统一 layout 后续行为 invoker。
   * 由 executor 在 Action 状态迁移完成后调用，读取 Action.layoutEffect：
   *   'topology'        → Manual: force init+restart；Schematic: recomputeSchematicLayout
   *   'manual-geometry' → Manual: force restart；Schematic: no-op（interaction 层已阻止此类 Action 产生）
   * fail-closed：interaction 未解析时不执行任何布局操作。
   */
  invokeActionLayout: async (action) => {
    const interaction = get().resolvedProjectionInteraction;
    console.log('[PROBE] invokeActionLayout:', { layoutEffect: action.layoutEffect, interaction }); // @probe-keep
    if (action.layoutEffect === 'topology' && interaction.recomputesLayoutAfterTopologyChange) {
      await get().recomputeSchematicLayout();
      // Schematic recompute 后节点位置已全部更新，此时居中到目标节点的新坐标
      if (action._centerAfterLayoutNodeId && typeof window !== 'undefined' && window.__applySwitchedViewport) {
        const node = get().nodes.find(n => n.id === action._centerAfterLayoutNodeId);
        if (node) {
          const k = 1.2;
          window.__applySwitchedViewport({
            x: window.innerWidth / 2 - k * node.x,
            y: window.innerHeight / 2 - k * node.y,
            zoom: k,
          });
        }
      }
      return;
    }
    if (!interaction.usesForceSimulation) return;
    // forceAlpha: 0 表示"不重启力学"（如 create：节点由用户放置，不需要力学重排）
    const alpha = action.forceAlpha ?? 0.3;
    if (alpha <= 0) return;
    if (action.layoutEffect === 'topology') {
      window.__forceActions?.init(get().nodes, get().edges, window.innerWidth / 2, window.innerHeight / 2);
    }
    if (action.layoutEffect === 'topology' || action.layoutEffect === 'manual-geometry') {
      window.__forceActions?.restart(get().nodes, alpha);
    }
  },
  setViewport: (viewport) => {
    if (!Number.isFinite(viewport?.x) || !Number.isFinite(viewport?.y) || !Number.isFinite(viewport?.zoom)) {
      console.error('[store] refusing invalid viewport state:', viewport);
      return;
    }
    set({ viewport });
    _scheduleViewportPersist();
  },
  setViewportReady: (ready) => set({ viewportReady: ready }),

  /** 切换projection：保存当前viewport到viewportMap，恢复目标projection的viewport，重新加载nodes和edges
   *  options.skipSaveViewport: 跳过保存当前viewport（从trash切出时不保存trash的viewport）
   */
  switchProjection: async (newProjectionId, options = {}) => {
    const state = get();
    if (state.currentProjectionId === newProjectionId && !state.showTrash) return;
    
    // 1. 保存当前viewport到viewportMap（非trash时，且未指定跳过）
    if (!state.showTrash && !options.skipSaveViewport) {
      const newMap = { ...state.viewportMap, [state.currentProjectionId]: state.viewport };
      set({ viewportMap: newMap });
      saveViewportMap(newMap);
    }
    
    // 2. 恢复目标projection的viewport（如果有的话）
    const targetViewport = state.viewportMap[newProjectionId];
    
    // 持久化当前projection（副作用，fire-and-forget，不阻塞）
    saveProjection(newProjectionId);
    // MRU：记录本次使用的 projection（移到最前），供列表按最近使用排序
    get()._touchProjectionMRU(newProjectionId);
    
    // 重新加载该projection的nodes和edges
    try {
      const [nodesData, edgesData] = await Promise.all([
        fetch(`/api/nodes?projectionId=${encodeURIComponent(newProjectionId)}`).then(r => r.json()),
        fetch(`/api/edges?projectionId=${encodeURIComponent(newProjectionId)}`).then(r => r.json()),
      ]);
      // 处理节点坐标
      const positioned = prepareNodes(nodesData);
      // 处理边
      const linkedEdges = linkEdges(edgesData, positioned);

      // 检查 projection layout_type：schematic → 用布局引擎算坐标，不启动 force sim
      let cached = get()._projectionsCache.find(p => p.id === newProjectionId);
      if (!cached) {
        // 缓存未命中：临时 fetch 全列表
        try {
          const list = await fetch('/api/projections').then(r => r.json());
          useStore.setState({ _projectionsCache: list });
          cached = list.find(p => p.id === newProjectionId);
        } catch (_) {}
      }
      const layoutType = cached?.layout_type;
      const layoutFamily = cached?.layout_family ?? null;
      // 先设置 projectionId 和 nodes（不启动 force sim / layout compute）
      set({
        currentProjectionId: newProjectionId,
        nodes: positioned,
        edges: linkedEdges,
        resolvedProjectionSettings: {},
        resolvedProjectionInteraction: resolveProjectionInteraction(layoutType, layoutFamily),
        refEditNodeId: null,
      });
      
      // 加载 settings（schematic 会在内部触发 recomputeSchematicLayout）
      get().loadProjectionSettings().then(() => {
        // 力学启动条件统一由 resolvedProjectionInteraction 决定（fail-safe：检测失败时不启动）
        // 停止由 useForceWorker 的响应式订阅自动处理，无需手动 stop
        if (get().resolvedProjectionInteraction.usesForceSimulation) {
          window.__forceActions?.init(positioned, linkedEdges, window.innerWidth / 2, window.innerHeight / 2);
          const alreadyConverged = get().projectionConverged[newProjectionId];
          window.__forceActions?.restart(positioned, alreadyConverged ? 0 : 0.3);
        }
      });

      // 3. 应用目标projection的viewport（如果有保存的话）
      if (targetViewport) {
        if (typeof window !== 'undefined' && window.__applySwitchedViewport) {
          window.__applySwitchedViewport(targetViewport);
        }
      }
    } catch (err) {
      console.error('[switchProjection] failed to load data:', err);
    }
  },

  /** Load canonical raw + resolved settings for the current Projection. */
  loadProjectionSettings: async () => {
    const projId = get().currentProjectionId;
    if (!projId) return;
    const requestVersion = get()._projectionSettingsRequestVersion + 1;
    set({ projectionSettingsLoading: true, projectionSettingsError: null, _projectionSettingsRequestVersion: requestVersion });
    try {
      const [settingsRes, globalRes] = await Promise.all([
        fetch(`/api/projections/${encodeURIComponent(projId)}/settings`),
        fetch('/api/projection-settings/global'),
      ]);
      if (!settingsRes.ok) throw new Error(`settings HTTP ${settingsRes.status}`);
      if (!globalRes.ok) throw new Error(`global settings HTTP ${globalRes.status}`);
      const [payload, globalPayload] = await Promise.all([settingsRes.json(), globalRes.json()]);
      if (get().currentProjectionId !== projId || get()._projectionSettingsRequestVersion !== requestVersion) return;
      const layoutParams = payload.resolved ?? {};
      set({
        globalProjectionSettings: globalPayload.settings ?? {},
        projectionSettingsConfig: { parentId: payload.parent.id, localOverrides: payload.localOverrides ?? {} },
        resolvedProjectionSettings: layoutParams,
        projectionSettingsChain: payload.chain ?? [],
        projectionSettingsProvenance: payload.provenance ?? {},
        projectionSettings: { layout_type: payload.projection.layout_type, layout_family: payload.projection.layout_family ?? null },
        resolvedProjectionInteraction: resolveProjectionInteraction(payload.projection.layout_type, payload.projection.layout_family),
        projectionSettingsLoading: false,
        refEditNodeId: payload.projection.layout_type === 'manual' ? get().refEditNodeId : null,
      });
      get()._applyProjectionForceParams(layoutParams);
      // 如果是 schematic projection，重算布局（覆盖可能的 force sim 启动）
      if (payload.projection.layout_type === 'schematic' && payload.projection.layout_family) {
        get().recomputeSchematicLayout();
      }
    } catch (err) {
      console.error('[loadProjectionSettings] failed:', err);
      if (get().currentProjectionId === projId && get()._projectionSettingsRequestVersion === requestVersion) {
        set({ projectionSettingsLoading: false, projectionSettingsError: err.message });
      }
    }
  },

  /** 手动重算当前 schematic projection 的布局 */
  recomputeSchematicLayout: async () => {
    const state = get();
    if (state.projectionSettings.layout_type !== 'schematic') return;
    // layout_family 是 projection 身份（不在 resolved settings 里）；其余布局参数仍来自可继承设置
    const family = state.projectionSettings.layout_family;
    if (!family) return;
    const params = state.resolvedProjectionSettings;
    const layoutParams = { direction: params.direction, spacing: params.spacing, algo: params.algo, relTypeMapping: params.relTypeMapping, satelliteSpacing: params.satelliteSpacing, satelliteDirection: params.satelliteDirection };
    // 补全所有边类型到映射表（缺失的默认为 ignore）
    if (state.edges.length > 0) {
      const edgeTypes = [...new Set(state.edges.map(e => e.type).filter(Boolean))];
      const fullMapping = { ...Object.fromEntries(edgeTypes.map(t => [t, 'ignore'])), ...(layoutParams.relTypeMapping ?? {}) };
      layoutParams.relTypeMapping = fullMapping;
    }
    const { computeLayout } = await import('./layout/schematic');
    const computed = computeLayout(state.nodes, state.edges, family, layoutParams);
    if (computed.length === 0) return;
    const posMap = Object.fromEntries(computed.map(p => [p.id, p]));
    const nextNodes = state.nodes.map(n => {
      const c = posMap[n.id];
      if (c) { n.x = c.x; n.y = c.y; }
      return n;
    });
    set({ nodes: [...nextNodes] });
    get().invalidateEdgeGeometry();

    // ── Schematic "收敛"：坐标已定型，持久化到 DB（等价于 manual 的 force convergence → PATCH）──
    const coords = get().nodes.map(n => ({
      id: n.id, x: n.x, y: n.y,
      weight: n.weight, mobility: n.mobility,
      refx: n.refx, refy: n.refy, refStrength: n.refStrength,
    }));
    const projectionId = get().currentProjectionId;
    enqueue({
      id: 'schematic-converge',
      execute: () => fetch('/api/nodes/batch/layout', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodes: coords, projectionId }),
      }),
      onSuccess: () => {},
      onError: () => {},
    });
  },

  /**
   * 同级节点排序：将 sibling 列表的 order 设为 0,1,2,...（按传入顺序）。
   * 乐观更新前端 → PATCH 后端 → 成功后入栈 + recompute layout。
   * @param {Array<{id: string}>} orderedSiblings - 按新顺序排列的 sibling 列表
   */
  reorderSiblings: (orderedSiblings) => {
    const state = get();
    if (!orderedSiblings || orderedSiblings.length < 2) return;
    const projectionId = state.currentProjectionId;

    // 捕获旧 order
    const affected = orderedSiblings.map((s, i) => {
      const node = state.nodes.find(n => n.id === s.id);
      return { nodeId: s.id, oldOrder: node?.order ?? null, newOrder: i };
    });

    // 乐观更新前端
    affected.forEach(a => {
      const node = state.nodes.find(n => n.id === a.nodeId);
      if (node) node.order = a.newOrder;
    });
    set({ nodes: [...state.nodes] });

    // PATCH 后端
    enqueue({
      id: 'reorder',
      execute: () => fetch('/api/nodes/batch/layout', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          affected: affected.map(a => ({ nodeId: a.nodeId, order: a.newOrder })),
          projectionId,
        }),
      }),
      onSuccess: () => {
        get().pushSnapshot('reorder', {
          affected,
          layoutEffect: 'topology',
          startPending: false,
        });
        get().recomputeSchematicLayout();
      },
      onError: (err) => {
        console.error('[reorderSiblings] PATCH failed:', err);
        // 回滚 order
        affected.forEach(a => {
          const node = get().nodes.find(n => n.id === a.nodeId);
          if (node) node.order = a.oldOrder;
        });
        set({ nodes: [...get().nodes] });
      },
    });
  },

  /** 更新 projectionSettings.layout_type，不影响 resolvedProjectionSettings */
  updateProjectionField: (patch) => {
    const current = get().projectionSettings;
    set({ projectionSettings: { ...current, ...patch } });
  },

  /** Placeholder retained for FloatingToolbar call sites; no longer captures a settings snapshot. */
  beginProjectionSettings: () => {},

  /** 直接更新 resolvedProjectionSettings（用于预览/拖拽滑块） */
  updateProjectionSettings: (patch) => {
    set(state => ({ resolvedProjectionSettings: { ...state.resolvedProjectionSettings, ...patch } }));
    get()._applyProjectionForceParams(patch);
  },

  

  applyResolvedProjectionSettings: (payload) => {
    if (!payload?.projection || payload.projection.id !== get().currentProjectionId) return;
    const resolved = payload.resolved ?? {};
    set({
      projectionSettingsConfig: { parentId: payload.parent?.id ?? 'global', localOverrides: payload.localOverrides ?? {} },
      resolvedProjectionSettings: resolved,
      projectionSettingsChain: payload.chain ?? [],
      projectionSettingsProvenance: payload.provenance ?? {},
      projectionSettings: { layout_type: payload.projection.layout_type, layout_family: payload.projection.layout_family ?? null },
      resolvedProjectionInteraction: resolveProjectionInteraction(payload.projection.layout_type, payload.projection.layout_family),
      refEditNodeId: payload.projection.layout_type === 'manual' ? get().refEditNodeId : null,
    });
    get()._applyProjectionForceParams(resolved);
  },

  commitProjectionSettingOverride: (path, value, previousValue) => {
    const state = get();
    const oldLocalOverride = state.projectionSettingsConfig.localOverrides?.[path];
    const isSame = Object.prototype.hasOwnProperty.call(state.projectionSettingsConfig.localOverrides ?? {}, path)
      && oldLocalOverride === value;
    if (isSame) return;
    const projectionId = state.currentProjectionId;
    enqueue({
      id: 'projection-settings',
      execute: () => fetch(`/api/projections/${encodeURIComponent(projectionId)}/settings`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'setOverride', path, value }),
      }),
      onSuccess: () => {
        get().pushSnapshot('projection-settings', {
          affected: [{
            projectionId,
            operation: 'setOverride', path,
            oldLocalOverride, newLocalOverride: value,
          }],
          startPending: false,
        });
        get().loadProjectionSettings();
      },
      onError: (err) => {
        console.error('[commitProjectionSettingOverride] failed:', err);
        // 回滚乐观更新的 resolvedProjectionSettings
        if (previousValue !== undefined) {
          const current = get().resolvedProjectionSettings;
          if (current?.[path] !== previousValue) {
            get().updateProjectionSettings({ [path]: previousValue });
          }
        }
        get().loadProjectionSettings();
      },
    });
  },

  clearProjectionSettingOverride: (path) => {
    const state = get();
    if (!Object.prototype.hasOwnProperty.call(state.projectionSettingsConfig.localOverrides ?? {}, path)) return;
    const oldLocalOverride = state.projectionSettingsConfig.localOverrides[path];
    const projectionId = state.currentProjectionId;
    enqueue({
      id: 'projection-settings',
      execute: () => fetch(`/api/projections/${encodeURIComponent(projectionId)}/settings`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'clearOverride', path }),
      }),
      onSuccess: () => {
        get().pushSnapshot('projection-settings', {
          affected: [{
            projectionId,
            operation: 'clearOverride', path,
            oldLocalOverride, newLocalOverride: undefined,
          }],
          startPending: false,
        });
        get().loadProjectionSettings();
      },
      onError: (err) => {
        console.error('[clearProjectionSettingOverride] failed:', err);
        get().loadProjectionSettings();
      },
    });
  },

  commitProjectionSettingsParent: (parentId) => {
    const state = get();
    const oldParentId = state.projectionSettingsConfig.parentId;
    if (oldParentId === parentId) return;
    const projectionId = state.currentProjectionId;
    enqueue({
      id: 'projection-settings',
      execute: () => fetch(`/api/projections/${encodeURIComponent(projectionId)}/settings`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'setParent', parentId }),
      }),
      onSuccess: () => {
        get().pushSnapshot('projection-settings', {
          affected: [{ projectionId, operation: 'setParent', oldParentId, newParentId: parentId }],
          startPending: false,
        });
        get().loadProjectionSettings();
      },
      onError: (err) => {
        console.error('[commitProjectionSettingsParent] failed:', err);
        get().loadProjectionSettings();
      },
    });
  },

  commitGlobalProjectionSetting: (path, value, previousValue) => {
    const state = get();
    const oldValue = previousValue !== undefined ? previousValue : state.globalProjectionSettings?.[path];
    if (oldValue === value) return;
    enqueue({
      id: 'global-projection-settings',
      execute: () => fetch('/api/projection-settings/global', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, value }),
      }),
      onSuccess: () => {
        get().pushSnapshot('global-projection-settings', {
          affected: [{ path, oldValue, newValue: value }], startPending: false,
        });
        // 重新加载以获取服务端解析后的完整 settings
        get().loadProjectionSettings();
      },
      onError: (err) => {
        console.error('[commitGlobalProjectionSetting] failed:', err);
        // 回滚乐观更新的 globalProjectionSettings
        if (oldValue !== undefined) {
          set({ globalProjectionSettings: { ...get().globalProjectionSettings, [path]: oldValue } });
        }
      },
    });
  },

  /** 从 projectionSettings 中提取 force params 发给 Worker */
  _applyProjectionForceParams: (lp) => {
    // 同步 force params 到 Worker
    if (typeof window !== 'undefined' && window.__forceActions?.updateParams) {
      window.__forceActions.updateParams({
        chargeStrength: lp.chargeStrength,
        linkDistance: lp.linkDistance,
        centerStrength: lp.centerStrength,
        alphaDecay: lp.alphaDecay,
        convergenceAlpha: lp.convergenceAlpha,
      });
    }
  },

  

  setMode: (mode) => set((state) => {
    const patch = { mode };
    // 任何情况下进入Normal模式：如果存在preFocus快照，标记待恢复
    // 实际恢复由tick循环执行（需要访问zoomInstanceRef等DOM层资源）
    if (mode === 'normal' && state._preFocusSnapshot) {
      patch._pendingRestore = true;
    }
    return patch;
  }),
  updateSettings: (patch) => {
    set((state) => ({
      settings: { ...state.settings, ...patch },
    }));
    _scheduleSettingsPersist();
  },

  /** 从后端加载所有 NodeType 的颜色映射，写入 store.typeColors。
   *  启动时 + 打开设置面板时调用；颜色编辑走 previewTypeColor/commitTypeColor。 */
  loadTypeColors: async () => {
    try {
      const res = await fetch('/api/node-types');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const types = await res.json();
      const colorMap = {};
      const countMap = {};
      for (const t of types) {
        if (!t.name) continue;
        colorMap[t.name] = t.color || '#7b8cff';
        countMap[t.name] = t.instanceCount ?? 0;
      }
      set({ typeColors: colorMap, typeInstanceCounts: countMap });
    } catch (err) {
      console.error('[loadTypeColors] failed:', err);
    }
  },

  /** 颜色选择器拖动时的实时预览：仅更新前端 typeColors，不发请求。 */
  previewTypeColor: (name, color) => {
    set(state => ({ typeColors: { ...state.typeColors, [name]: color } }));
  },

  /** 将某个 type 的颜色提交到后端（PATCH :NodeType.color）。
   *  由颜色选择器防抖后调用；失败时重新从后端拉取真实状态以回滚预览。 */
  commitTypeColor: async (name, color) => {
    try {
      const res = await fetch(`/api/node-types/${encodeURIComponent(name)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ color }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      console.error('[commitTypeColor] PATCH failed, resyncing from backend:', err);
      get().loadTypeColors();
    }
  },

  toggleSelectNode: (id) => set((state) => {
    const next = new Set(state.selectedNodeIds);
    next.has(id) ? next.delete(id) : next.add(id);
    return { selectedNodeIds: next };
  }),
  selectNode: (id) => set((state) => {
    if (state.selectedNodeIds.has(id)) return {};
    const next = new Set(state.selectedNodeIds);
    next.add(id);
    return { selectedNodeIds: next };
  }),
  deselectNode: (id) => set((state) => {
    if (!state.selectedNodeIds.has(id)) return {};
    const next = new Set(state.selectedNodeIds);
    next.delete(id);
    return { selectedNodeIds: next };
  }),
  clearSelection: () => set({ selectedNodeIds: new Set(), refEditNodeId: null }),

  /** 从 Trash 永久删除节点（可 undo）。
   *  注意：Trash 节点不在 store.nodes 里（TrashView 用 local state），
   *  所以调用方必须传入完整的节点对象，不能只传 ID。
   *  返回 Promise，resolve 时表示后端已确认删除、栈已更新。 */
  hardDeleteFromTrash: (trashNodeData) => {
    const state = get();
    if (trashNodeData.length === 0) return Promise.resolve(true);
    const affected = trashNodeData.map(n => ({
      nodeId: n.id,
      oldName: n.name, oldType: n.type,
      oldSummary: n.summary, oldSummaryHtml: n.summaryHtml,
      oldConcept: n.concept, oldDetail: n.detail, oldTags: n.tags,
      oldEdges: [],
      oldCreatedAt: n.createdAt,
      oldFirstProjectionId: n.firstProjectionId,
      oldDeletedAt: n.deletedAt,
      oldLastDeletedProjectionId: n.lastDeletedProjectionId,
    }));
    const idSet = new Set(trashNodeData.map(n => n.id));
    // 通过执行器串行化：先调后端，确认成功后再入栈+更新前端状态
    // 返回手动 promise，让调用方能区分成功/失败（enqueue 总是 resolve）
    return new Promise((resolve, reject) => {
      enqueue({
        id: 'hard-delete',
        execute: () => fetch('/api/nodes/batch/hard-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nodeIds: trashNodeData.map(n => n.id) }),
        }),
        onSuccess: () => {
          get().pushSnapshot('hard-delete', { affected });
          set({ nodes: state.nodes.filter(n => !idSet.has(n.id)) });
          resolve(true);
        },
        onError: (err) => {
          console.error('[hardDeleteFromTrash] failed:', err);
          reject(err);
        },
      });
    });
  },

  setRefEditNode: (id) => {
    if (id && !get().resolvedProjectionInteraction.canEditManualLayout) return;
    set({ refEditNodeId: id });
  },

  // ─── detail延迟fetch + LRU内存池 ──────────────────────────────────────
  // 缓存最近fetch的detail内容，key=nodeId, value={detail, timestamp}
  // 进入LOD-1时先查缓存，miss则fetch并存入，超过MAX_SIZE时淘汰最旧条目
  _detailCache: new Map(),
  _DETAIL_CACHE_MAX: 10,

  /** 获取节点的detail内容。先查LRU缓存，miss则从后端fetch。返回detail字符串 */
  fetchDetail: async (nodeId) => {
    const state = get();
    const cache = state._detailCache;
    // 命中缓存：更新时间戳，直接返回
    if (cache.has(nodeId)) {
      const entry = cache.get(nodeId);
      entry.timestamp = Date.now();
      return entry.detail;
    }
    // 未命中：从后端fetch
    try {
      const res = await fetch(`/api/nodes/${nodeId}/detail`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { detail } = await res.json();
      const detailText = detail ?? '';
      // 存入缓存，超过上限时淘汰最旧条目
      cache.set(nodeId, { detail: detailText, timestamp: Date.now() });
      if (cache.size > state._DETAIL_CACHE_MAX) {
        let oldestKey = null;
        let oldestTime = Infinity;
        for (const [k, v] of cache) {
          if (v.timestamp < oldestTime) { oldestTime = v.timestamp; oldestKey = k; }
        }
        if (oldestKey) cache.delete(oldestKey);
      }
      return detailText;
    } catch (err) {
      console.error(`[fetchDetail] failed for ${nodeId}:`, err);
      return null;
    }
  },

  enterFocus: (nodeId) => {
    // 保存进入focus前的alpha，退出时恢复
    const preFocusAlpha = window.__forceAlpha ?? 0;
    window.__forceActions?.stop();
    set({ mode: 'focus', focusNodeId: nodeId, focusNodeCoords: {}, focusHopMap: {}, focusTreeEdgeIds: new Set(), _preFocusAlpha: preFocusAlpha });
  },
  exitFocus: () => {
    get().setMode('normal');
    set({ focusNodeId: null, focusNodeCoords: {}, focusHopMap: {}, focusTreeEdgeIds: new Set(), selectedNodeIds: new Set() });
  },
  enterDetail: (nodeId) => set({ detailNodeId: nodeId }),
  exitDetail: () => {
    get().setMode('normal');
    set({ focusNodeId: null, detailNodeId: null, focusNodeCoords: {}, focusHopMap: {}, focusTreeEdgeIds: new Set(), selectedNodeIds: new Set() });
  },

  /** 进入编辑模式：保存原始节点快照（不入栈），设置editNodeId。
   *  pushSnapshot 推迟到第一次 PATCH 成功后由 upsertEditAction 执行。 */
  setEditNodeId: (nodeId) => {
    const state = get();
    const node = state.nodes.find(n => n.id === nodeId);
    if (!node) return;
    // 保存原始节点快照，供 upsertEditAction 构造 affected
    set({
      _editOriginalNode: {
        nodeId: node.id,
        oldName: node.name, oldType: node.type,
        oldSummary: node.summary, oldSummaryHtml: node.summaryHtml,
        oldConcept: node.concept, oldDetail: node.detail, oldTags: node.tags,
      },
      editNodeId: nodeId,
    });
  },

  /** 编辑保存/自动保存 PATCH 成功后调用：检查栈顶是否是该节点的 edit action，
   *  是则更新 new 值，否则 push 新 action。保证一个编辑会话一条 action。 */
  upsertEditAction: (nodeId, formData) => {
    const state = get();
    const original = state._editOriginalNode;
    if (!original || original.nodeId !== nodeId) {
      // 快照丢失（刷新等），用当前表单内容构造 affected
      const node = state.nodes.find(n => n.id === nodeId);
      if (!node) return;
      const affected = [{
        nodeId,
        oldName: node.name, newName: formData.name,
        oldType: node.type, newType: formData.type,
        oldSummary: node.summary, newSummary: formData.summary,
        oldSummaryHtml: node.summaryHtml, newSummaryHtml: formData.summaryHtml,
        oldConcept: node.concept, newConcept: formData.concept,
        oldDetail: node.detail, newDetail: formData.detail,
        oldTags: node.tags, newTags: formData.tags,
      }];
      get().pushSnapshot('edit', { affected, startPending: false });
      return;
    }
    const affected = [{
      nodeId,
      oldName: original.oldName, newName: formData.name,
      oldType: original.oldType, newType: formData.type,
      oldSummary: original.oldSummary, newSummary: formData.summary,
      oldSummaryHtml: original.oldSummaryHtml, newSummaryHtml: formData.summaryHtml,
      oldConcept: original.oldConcept, newConcept: formData.concept,
      oldDetail: original.oldDetail, newDetail: formData.detail,
      oldTags: original.oldTags, newTags: formData.tags,
    }];
    // 检查栈顶是否是该节点的 edit action（且未关闭）
    const topAction = state.undoStack.length > 0 ? state.undoStack[state.undoStack.length - 1] : null;
    if (topAction && topAction.type === 'edit' && topAction.affected?.[0]?.nodeId === nodeId && !topAction._closed) {
      // 更新栈顶 action 的 new 值
      const newUndo = [...state.undoStack];
      newUndo[newUndo.length - 1] = { ...topAction, affected };
      set({ undoStack: newUndo });
      // 持久化更新后的栈
      saveStacks(newUndo, state.redoStack);
    } else {
      // 栈顶不是该节点的 edit action（被 undo 了或已关闭），push 新 action
      get().pushSnapshot('edit', { affected, startPending: false });
    }
  },

  /** EditModal自动保存/关闭时调用：更新栈顶edit action的affected中的new值，并覆盖forceRedoState */
  commitEditState: (nodeId, formData) => {
    const state = get();
    // 找到栈顶的edit或create action（新建节点后编辑时栈顶是create）
    let idx = state.undoStack.length - 1;
    while (idx >= 0 && state.undoStack[idx].type !== 'edit' && state.undoStack[idx].type !== 'create') idx--;
    if (idx < 0) return;
    const action = state.undoStack[idx];
    // 更新affected中的new值，使其反映当前表单内容
    const updatedAffected = action.affected.map(a => {
      if (a.nodeId !== nodeId) return a;
      return {
        ...a,
        newName: formData.name,
        newType: formData.type,
        newSummary: formData.summary,
        newSummaryHtml: formData.summaryHtml,
        newConcept: formData.concept,
        newDetail: formData.detail,
        newTags: formData.tags,
      };
    });
    const newUndo = [...state.undoStack];
    newUndo[idx] = { ...action, affected: updatedAffected };
    set({ undoStack: newUndo });
    // edit是非力学操作，forceRedoState为null，坐标恢复仅靠affected数组。
    // 不调用recordForceRedoState——它会从栈顶向下找力学操作并capture当前坐标，
    // 在Focus模式下会把Focus临时坐标写进数据库。
  },

  /** 退出编辑模式：标记栈顶edit action为closed，清除editNodeId和_editOriginalNode */
  clearEditNodeId: () => {
    const state = get();
    const topAction = state.undoStack.length > 0 ? state.undoStack[state.undoStack.length - 1] : null;
    if (topAction && topAction.type === 'edit' && !topAction._closed) {
      const newUndo = [...state.undoStack];
      newUndo[newUndo.length - 1] = { ...topAction, _closed: true };
      set({ undoStack: newUndo });
      saveStacks(newUndo, state.redoStack);
    }
    set({ editNodeId: null, _editOriginalNode: null });
  },

  setFocusNodeCoords: (coords) => set({ focusNodeCoords: coords }),
  setFocusHopMap: (hopMap) => set({ focusHopMap: hopMap }),
  setFocusTreeEdgeIds: (ids) => set({ focusTreeEdgeIds: ids }),

  // ─── undo/redo ──────────────────────────────────────────────────────────
  // Action: { type, forceUndoState:{nodes}|null, forceRedoState:{nodes}|null, affected:[{nodeId,oldXxx,newXxx}], draggedNodeIds? }
  // 力学操作(drag/setMobility/setRefStrength/setRefPoint)：forceUndoState/forceRedoState为全量节点状态
  // setWeight：forceUndoState/forceRedoState均为null，仅通过affected恢复
  undoStack: [],
  redoStack: [],
  undoRedoVersion: 0,         // undo/redo时递增，驱动Sidebar等组件刷新本地state
  _nextActionUid: 0,          // action唯一ID计数器
  _suppressValidation: false,  // 用户点击"确认并不再提醒"后设为true，本session内不再弹校验窗

  /** 深拷贝当前所有节点的可恢复字段（不含fx/fy，那是力学内部状态） */
  _captureForceFullState: () => {
    const { nodes } = get();
    return nodes.map(n => ({
      id: n.id, x: n.x, y: n.y,
      weight: n.weight, mobility: n.mobility,
      refx: n.refx, refy: n.refy, refStrength: n.refStrength,
    }));
  },

  /** 用全量状态恢复所有节点属性，不改变节点对象引用（保持D3 data join稳定） */
  /** 用全量状态恢复所有节点属性。mutate现有对象以保持simRef引用，返回新数组触发React渲染 */
  _applyForceFullState: (fullState) => set((state) => {
    const map = Object.fromEntries(fullState.map(s => [s.id, s]));
    const fixedInFull = fullState.filter(s => {
      const node = state.nodes.find(n => n.id === s.id);
      return node?.mobility === 'fixed';
    });
    if (fixedInFull.length > 0) {
    }
    state.nodes.forEach(n => {
      const s = map[n.id];
      if (!s) return;
      n.x = s.x; n.y = s.y;
      n.weight = s.weight; n.mobility = s.mobility;
      n.refx = s.refx; n.refy = s.refy; n.refStrength = s.refStrength;
      // 恢复mobility后重新锁定fixed节点。fx/fy=null在restart时由onTick重新锁定，
      // 但如果alpha=0不触发restart，fixed节点会永久失去锁定。
      // 这里直接设fx/fy为恢复后的坐标，保证不依赖restart。
      if (n.mobility === 'fixed') {
        n.fx = n.x;
        n.fy = n.y;
      } else {
        n.fx = null;
        n.fy = null;
      }
    });
    const fixedAfter = state.nodes.filter(n => n.mobility === 'fixed');
    if (fixedAfter.length > 0) {
    }
    return { nodes: [...state.nodes] };
  }),

  /** 用affected数组恢复节点属性。useOld=true恢复old值(undo)，false恢复new值(redo) */
  /** 用affected数组恢复节点属性。mutate现有对象以保持simRef引用。useOld=true恢复old值(undo)，false恢复new值(redo) */
  _applyAffected: (affected, useOld) => set((state) => {
    const map = Object.fromEntries(affected.map(a => [a.nodeId, a]));
    const editedIds = []; // 收集被恢复内容字段的节点ID，用于标记卡片重建
    state.nodes.forEach(n => {
      const a = map[n.id];
      if (!a) return;
      if ('oldWeight' in a) n.weight = useOld ? a.oldWeight : a.newWeight;
      if ('oldMobility' in a) n.mobility = useOld ? a.oldMobility : a.newMobility;
      if ('oldRefStrength' in a) n.refStrength = useOld ? a.oldRefStrength : a.newRefStrength;
      if ('oldRefx' in a) { n.refx = useOld ? a.oldRefx : a.newRefx; n.refy = useOld ? a.oldRefy : a.newRefy; }
      if ('oldOrder' in a) n.order = useOld ? a.oldOrder : a.newOrder;
      // edit操作的内容字段恢复：直接mutate原节点对象，和EditModal保存时一致
      if ('oldName' in a) { n.name = useOld ? a.oldName : a.newName; editedIds.push(n.id); }
      if ('oldType' in a) { n.type = useOld ? a.oldType : a.newType; editedIds.push(n.id); }
      if ('oldSummary' in a) n.summary = useOld ? a.oldSummary : a.newSummary;
      if ('oldSummaryHtml' in a) n.summaryHtml = useOld ? a.oldSummaryHtml : a.newSummaryHtml;
      if ('oldConcept' in a) n.concept = useOld ? a.oldConcept : a.newConcept;
      if ('oldDetail' in a) n.detail = useOld ? a.oldDetail : a.newDetail;
      if ('oldTags' in a) n.tags = useOld ? a.oldTags : a.newTags;
    });
    // 标记被编辑的节点卡片需重建（type/tags等字段可能已变，卡片DOM不会自动更新）
    if (typeof window !== 'undefined' && window.__invalidateCardCache) {
      editedIds.forEach(id => window.__invalidateCardCache(id));
    }
    return { nodes: [...state.nodes] };
  }),

  /**
   * ── 操作入栈（必须在后端确认成功后调用） ──
   *
   * MODEL：所有操作必须遵循 "先成功后入栈"。
   * 1. 操作触发时，捕获操作前状态到临时变量（不入栈）。
   * 2. 通过 enqueue() 发后端请求。
   * 3. onSuccess 中调用 pushSnapshot 入栈 + 更新前端状态。
   * 4. onError 中回滚乐观更新的前端状态到操作前的值。
   *
   * 新操作开发 checklist（每一条都是硬性要求，不是建议）：
   * - [ ] 操作前捕获旧值到临时变量（不入栈）
   * - [ ] 乐观更新前端状态（用户立即看到变化）
   * - [ ] enqueue({ execute: fetch, onSuccess: pushSnapshot, onError: 回滚 })
   * - [ ] undo/redo onSuccess 中必须将 viewport 居中到受影响元素。
   *       没有这一步，undo/redo 在数据层成功但在用户感知层等于没发生——
   *       用户按下 Ctrl+Z 后画面纹丝不动，无法确认操作是否生效。
   *       具体做法：找到受影响元素的世界坐标（节点用自身坐标，边用
   *       source/target 中点），调用 window.__applySwitchedViewport 居中。
   *       参考：delete undo 居中到恢复节点，drag undo 居中到被拖节点，
   *       connection undo/redo 选中并居中到目标节点。
   * - [ ] 如果操作涉及文本输入弹窗，确认 App.jsx 全局 onKeyDown 中有
   *       对应的 early return（data attribute 或 store 状态），
   *       否则全局 undo/redo 会穿透弹窗。不能在弹窗内用 stopPropagation。
   *
   * type:操作类型。extra:{ affected, draggedNodeIds, startPending }。
   * startPending 默认 true，表示立即设 forceSimUnsettled 等待力学收敛。
   * action.projectionId：记录操作发生时的视图，undo/redo 时先切视图再执行。
   * affected 原则：能重建、定义清晰、包含结构冗余信息方便扩展。
   */
pushSnapshot: (type, extra = {}) => {
    const state = get();
    const isNonForce = get()._NON_FORCE_ACTION_TYPES.includes(type);
    const uid = state._nextActionUid;
    // 控制字段：影响 action 构造逻辑（默认值、条件置 null 等），解构出去单独处理。
    // 剩余数据字段（connection, layoutEffect, forceAlpha, satelliteWeightChange,
    // draggedNodeIds 及未来新增字段）通过 ...data 全部透传进 action，
    // 调用方传什么就存什么，无需在此维护白名单。
    const { affected, startPending, forceUndoState, alpha, ...data } = extra;
    const action = {
      _uid: uid,
      type,
      // Trash 视图下 showTrash=true 但 currentProjectionId 仍是之前的值，
      // 所以需要特判：showTrash 时存 'trash'。
      projectionId: state.showTrash ? 'trash' : state.currentProjectionId,
      forceUndoState: isNonForce ? null : (forceUndoState ?? get()._captureForceFullState()),
      forceRedoState: null,  // 操作完成/力学收敛后由recordForceRedoState填充
      affected: affected || [],
      alpha: alpha ?? 0,  // 操作前simRef的alpha，仅供undo恢复操作前的模拟状态
      forceSimUnsettled: startPending !== false, // per-action：这个action是否还在等待力学收敛
      // layoutEffect 是 State Action 的唯一布局语义声明，executor 在状态迁移完成后消费它。
      // 'topology'       → 拓扑变更（connection / delete），Manual 重启 force，Schematic 重算 layout
      // 'manual-geometry' → ManualLayout 属性变更（mobility / refPoint / refStrength），仅 Manual 重启 force
      ...data,
    };
    const maxUndo = state.settings?.maxUndoSize ?? 128;
    const newUndo = [...state.undoStack, action];
    if (newUndo.length > maxUndo) newUndo.shift();
    // 直接传 newUndo 给 saveStacks，不通过 _schedulePersist 读 get()。
    // set 回调内 get() 返回旧 state，_schedulePersist 会漏掉刚 push 的 action。
    saveStacks(newUndo, []);
    // 力学操作开始 → 该projection不再收敛
    const patch = { undoStack: newUndo, redoStack: [], _nextActionUid: uid + 1 };
    if (!isNonForce) {
      const projId = state.currentProjectionId;
      if (state.projectionConverged[projId]) {
        patch.projectionConverged = { ...state.projectionConverged[projId], [projId]: false };
        saveProjectionConverged(patch.projectionConverged);
      }
    }
    set(patch);
    return action;
  },

  /** 操作完成/力学收敛后调用：填充栈顶Action的forceRedoState并PATCH后端 */
  /** commit时调用：更新栈顶Action的affected中的new值（如newWeight），然后可安全调用recordForceRedoState */
  finalizeAffected: (affected) => {
    const state = get();
    if (state.undoStack.length === 0) return;
    const action = state.undoStack[state.undoStack.length - 1];
    const newUndo = [...state.undoStack];
    newUndo[newUndo.length - 1] = { ...action, affected };
    set({ undoStack: newUndo });
  },

  // 力学相关操作类型：这些操作的forceRedoState需要等力学收敛后覆盖
  _FORCE_ACTION_TYPES: ['drag', 'setMobility', 'setRefStrength', 'setRefPoint', 'delete', 'connection'],
  // 非力学操作类型：forceRedoState为null，仅靠affected恢复（undo/redo不触发力学重算）
  _NON_FORCE_ACTION_TYPES: ['setWeight', 'edit', 'create', 'hard-delete', 'projection-settings', 'global-projection-settings', 'edge-edit', 'edge-delete', 'projection-create', 'projection-archive', 'reparent', 'reorder', 'set-type'],

  /** 记录当前全量状态到栈顶力学action的forceRedoState。
   *  finalize=true：力学已收敛，设forceSimUnsettled=false。
   *  finalize=false：松手时立即记录，不停止力学等待。 */
  recordForceRedoState: (opts = {}) => {
    const { finalize = true } = opts;
    const state = get();
    if (state.undoStack.length === 0) return;
    // 从栈顶向下找第一个力学相关操作（setWeight不涉及力学，跳过）
    let idx = state.undoStack.length - 1;
    while (idx >= 0 && !get()._FORCE_ACTION_TYPES.includes(state.undoStack[idx].type)) {
      idx--;
    }
    const action = state.undoStack[idx];
    const isNonForce = get()._NON_FORCE_ACTION_TYPES.includes(action.type);
    const forceRedoState = isNonForce ? null : get()._captureForceFullState();
    const newUndo = [...state.undoStack];
    // finalize时标记该action已收敛，不再设全局forceSimUnsettled
    newUndo[idx] = { ...action, forceRedoState, forceSimUnsettled: finalize ? false : action.forceSimUnsettled };
    set({ undoStack: newUndo });
    // PATCH后端：全量坐标（不含fx/fy）+ affected中的new属性
    const body = { nodes: forceRedoState ?? [] };
    if (action.affected.length > 0) {
      body.affected = action.affected.map(a => {
        const patch = { nodeId: a.nodeId };
        if ('oldWeight' in a) patch.weight = a.newWeight;
        if ('oldMobility' in a) patch.mobility = a.newMobility;
        if ('oldRefStrength' in a) patch.refStrength = a.newRefStrength;
        if ('oldRefx' in a) { patch.refx = a.newRefx; patch.refy = a.newRefy; }
        return patch;
      });
    }
    if (Object.keys(body).length > 0 && !(Array.isArray(body.nodes) && body.nodes.length === 0)) {
      body.projectionId = get().currentProjectionId;
      fetch('/api/nodes/batch/layout', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }
    _schedulePersist();
  },

  // ─── 执行时校验 ────────────────────────────────────────────────────────
  // 检查action引用的节点是否都存在于当前nodes中。
  // 返回 { ok: boolean, missing: string[], message: string }
  _validateAction: (action, currentNodes, isUndo) => {
    const nodeIds = new Set(currentNodes.map(n => n.id));
    const missing = [];

    switch (action.type) {
      case 'drag':
      case 'setMobility':
      case 'setRefStrength':
      case 'setRefPoint': {
        const stateKey = isUndo ? 'forceUndoState' : 'forceRedoState';
        const state = action[stateKey];
        if (state) {
          for (const s of state) {
            if (!nodeIds.has(s.id)) missing.push(s.id);
          }
        }
        break;
      }
      case 'delete': {
        if (isUndo) {
          // undo delete: 先重建节点，再检查forceUndoState
          // 所有 affected 中的节点都会被重建，排除在外
          const deleteTargetIds = new Set((action.affected ?? []).map(a => a.nodeId));
          const state = action.forceUndoState;
          if (state) {
            for (const s of state) {
              if (deleteTargetIds.has(s.id)) continue; // 会被重建，跳过
              if (!nodeIds.has(s.id)) missing.push(s.id);
            }
          }
        } else {
          // redo delete: affected目标应该在nodes中 + forceRedoState全量检查
          const deleteTargetId = action.affected?.[0]?.nodeId;
          if (deleteTargetId && !nodeIds.has(deleteTargetId)) {
            return {
              ok: false,
              missing: [deleteTargetId],
              message: `节点 ${deleteTargetId} 不存在，无法删除。`,
            };
          }
          const state = action.forceRedoState;
          if (state) {
            for (const s of state) {
              if (!nodeIds.has(s.id)) missing.push(s.id);
            }
          }
        }
        break;
      }
      case 'create': {
        const nodeId = action.affected?.[0]?.nodeId;
        if (isUndo) {
          // undo create: 节点应该在nodes中（需要删除它）
          if (nodeId && !nodeIds.has(nodeId)) {
            return {
              ok: false,
              missing: [nodeId],
              message: `节点 ${nodeId} 不存在，此操作不会产生任何效果。`,
            };
          }
        } else {
          // redo create: 节点不应该在nodes中（需要重建它）
          if (nodeId && nodeIds.has(nodeId)) {
            return {
              ok: false,
              missing: [nodeId],
              message: `ID 冲突：节点 ${nodeId} 已存在，无法重建。`,
            };
          }
        }
        break;
      }
      case 'connection': {
        const connection = action.connection;
        const sourceId = connection?.edge?.sourceId;
        const targetId = connection?.target?.kind === 'existing'
          ? connection.target.nodeId
          : connection?.target?.node?.id;
        if (sourceId && !nodeIds.has(sourceId)) missing.push(sourceId);
        if (isUndo && targetId && !nodeIds.has(targetId)) missing.push(targetId);
        if (!isUndo && connection?.target?.kind === 'existing' && targetId && !nodeIds.has(targetId)) missing.push(targetId);
        break;
      }
      case 'edit':
      case 'setWeight': {
        const nodeId = action.affected?.[0]?.nodeId;
        if (nodeId && !nodeIds.has(nodeId)) {
          return {
            ok: false,
            missing: [nodeId],
            message: `节点 ${nodeId} 不存在，此操作不会产生任何效果。`,
          };
        }
        break;
      }
      case 'set-type': {
        // 批量操作：检查所有受影响节点是否存在
        for (const a of (action.affected ?? [])) {
          if (a.nodeId && !nodeIds.has(a.nodeId)) missing.push(a.nodeId);
        }
        break;
      }
      case 'hard-delete': {
        // hard-delete 的节点在 trash 中，不在 store.nodes 里（TrashView 用 local state）。
        // undo 重建节点到 trash，redo 再次永久删除——都不需要检查 store.nodes。
        break;
      }
      case 'projection-settings': {
        // 投影设置不涉及节点，总是通过校验
        break;
      }
      case 'reparent': {
        // reparent 涉及被拖节点和新旧 parent，检查它们是否存在
        const a = action.affected?.[0];
        if (a?.nodeId && !nodeIds.has(a.nodeId)) missing.push(a.nodeId);
        if (a?.newParentId && !nodeIds.has(a.newParentId)) missing.push(a.newParentId);
        if (a?.oldParentId && !nodeIds.has(a.oldParentId)) missing.push(a.oldParentId);
        break;
      }
    }

    if (missing.length > 0) {
      return {
        ok: false,
        missing,
        message: `以下节点不存在：${missing.join(', ')}，部分恢复将被跳过。`,
      };
    }
    return { ok: true, missing: [], message: '' };
  },

  _dialogOpen: false,
  /** 弹出校验对话框。返回 Promise<'confirm' | 'cancel' | 'confirmAndForget'> */
  _showValidationDialog: (message, missingIds) => {
    if (get()._dialogOpen) return Promise.resolve('cancel');
    set({ _dialogOpen: true });
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.5);font-family:system-ui,sans-serif;';

      const panel = document.createElement('div');
      panel.style.cssText = 'background:#1e1e2e;border:1px solid #444;border-radius:8px;padding:24px;max-width:420px;color:#cdd6f4;box-shadow:0 8px 32px rgba(0,0,0,0.4);';

      const title = document.createElement('div');
      title.textContent = '⚠️ 撤销/重做校验';
      title.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:12px;';

      const msg = document.createElement('div');
      msg.textContent = message;
      msg.style.cssText = 'font-size:14px;line-height:1.5;margin-bottom:8px;color:#bac2de;';

      if (missingIds && missingIds.length > 0) {
        const list = document.createElement('div');
        list.style.cssText = 'font-size:12px;color:#6c7086;margin-bottom:16px;word-break:break-all;';
        list.textContent = `缺失 ID: ${missingIds.join(', ')}`;
        panel.appendChild(title);
        panel.appendChild(msg);
        panel.appendChild(list);
      } else {
        panel.appendChild(title);
        panel.appendChild(msg);
      }

      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:16px;';

      const makeBtn = (label, style, value) => {
        const btn = document.createElement('button');
        btn.textContent = label;
        btn.style.cssText = style;
        btn.onmouseenter = () => { btn.style.filter = 'brightness(1.2)'; };
        btn.onmouseleave = () => { btn.style.filter = ''; };
        btn.onclick = () => { overlay.remove(); set({ _dialogOpen: false }); resolve(value); };
        return btn;
      };

      btnRow.appendChild(makeBtn('取消',
        'padding:6px 16px;border:1px solid #585b70;border-radius:4px;background:transparent;color:#cdd6f4;cursor:pointer;font-size:13px;',
        'cancel'));
      btnRow.appendChild(makeBtn('确认并不再提醒',
        'padding:6px 16px;border:1px solid #f38ba8;border-radius:4px;background:#45273a;color:#f38ba8;cursor:pointer;font-size:13px;',
        'confirmAndForget'));
      btnRow.appendChild(makeBtn('确认',
        'padding:6px 16px;border:none;border-radius:4px;background:#89b4fa;color:#1e1e2e;cursor:pointer;font-size:13px;',
        'confirm'));

      panel.appendChild(btnRow);
      overlay.appendChild(panel);
      document.body.appendChild(overlay);
    });
  },

  /** 通用二次确认对话框。用于不可逆操作。返回 Promise<boolean> */
  _showConfirmDialog: (title, message) => {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:10001;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.6);font-family:system-ui,sans-serif;';

      const panel = document.createElement('div');
      panel.style.cssText = 'background:#1e1e2e;border:1px solid #f38ba8;border-radius:8px;padding:24px;max-width:400px;color:#cdd6f4;box-shadow:0 8px 32px rgba(0,0,0,0.5);';

      const titleEl = document.createElement('div');
      titleEl.textContent = title;
      titleEl.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:12px;color:#f38ba8;';

      const msg = document.createElement('div');
      msg.textContent = message;
      msg.style.cssText = 'font-size:14px;line-height:1.5;margin-bottom:20px;color:#bac2de;';

      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';

      const makeBtn = (label, style, value) => {
        const btn = document.createElement('button');
        btn.textContent = label;
        btn.style.cssText = style;
        btn.onmouseenter = () => { btn.style.filter = 'brightness(1.2)'; };
        btn.onmouseleave = () => { btn.style.filter = ''; };
        btn.onclick = () => { overlay.remove(); set({ _dialogOpen: false }); resolve(value); };
        return btn;
      };

      btnRow.appendChild(makeBtn('取消',
        'padding:6px 16px;border:1px solid #585b70;border-radius:4px;background:transparent;color:#cdd6f4;cursor:pointer;font-size:13px;',
        false));
      btnRow.appendChild(makeBtn('确认',
        'padding:6px 16px;border:none;border-radius:4px;background:#f38ba8;color:#1e1e2e;cursor:pointer;font-size:13px;font-weight:600;',
        true));

      panel.appendChild(titleEl);
      panel.appendChild(msg);
      panel.appendChild(btnRow);
      overlay.appendChild(panel);
      document.body.appendChild(overlay);
    });
  },

  /**
   * ── undo：通过 executor 串行执行 ──
   *
   * 流程：校验 → enqueue({ execute: 所有后端请求, onSuccess: 栈操作+状态恢复+窗口复原 })
   *
   * 窗口复原规则（每个操作类型在 onSuccess 中必须处理）：
   * - 退出 focus/detail mode（让用户看到 graph 变化）
   * - 根据操作类型把视口带到能看出影响的地方：
   *   drag/edit/delete/create → 选中节点 + 居中
   *   setWeight/setMobility/setRefStrength → 选中节点 + 打开 Sidebar
   *   setRefPoint → 选中节点 + 进入 refEdit 模式
   *   projection-settings → 打开设置面板
   *   hard-delete → 打开 trash 视图
   *
   * 新操作接入时，在 onSuccess 末尾加上对应的窗口复原逻辑。
   */
  undo: () => {
    const state = get();
    if (state.undoStack.length === 0) return;
    const action = state.undoStack[state.undoStack.length - 1];

    // ─── 校验（不入队，在 enqueue 之前完成） ───
    // 先判断是否需要切换 projection：跨 projection 时当前 nodes 对目标 action 无意义，
    // 跳过前端校验（正确性由 projection switch + 后端请求保证）。
    const validateAndEnqueue = async () => {
      const actionProjectionId = action.projectionId;
      const curProjectionId = get().currentProjectionId;
      const isCurrentTrash = get().showTrash;
      const actionIsTrash = actionProjectionId === 'trash';
      const needProjectionSwitch = (actionProjectionId && actionProjectionId !== 'trash' && actionProjectionId !== curProjectionId)
        || (actionIsTrash && !isCurrentTrash)
        || (!actionIsTrash && isCurrentTrash);

      if (!needProjectionSwitch && !state._suppressValidation) {
        const result = get()._validateAction(action, get().nodes, true);
        if (!result.ok) {
          const choice = await get()._showValidationDialog(result.message, result.missing);
          if (choice === 'cancel') return;
          if (choice === 'confirmAndForget') {
            const sure = await get()._showConfirmDialog(
              '⚠️ 确认并不再提醒',
              '此后本页面内所有校验警告将不再弹出，直接执行跳过缺失部分。如果数据有问题，可能会造成不可逆的损坏。确认吗？'
            );
            if (sure) set({ _suppressValidation: true });
          }
        }
      }

      enqueue({
        id: 'undo',
        execute: async () => {
          const fetches = [];

          // ── 切换 projection（如果需要）──
          if (needProjectionSwitch) {
            if (!isCurrentTrash) {
              const curViewport = get().viewport;
              const newMap = { ...get().viewportMap, [curProjectionId]: curViewport };
              set({ viewportMap: newMap });
              saveViewportMap(newMap);
            }
            if (!actionIsTrash) {
              const cached = get()._projectionsCache.find(p => p.id === actionProjectionId);
              set({
                showTrash: false,
                currentProjectionId: actionProjectionId,
                resolvedProjectionInteraction: resolveProjectionInteraction(cached?.layout_type, cached?.layout_family),
                projectionSettings: { layout_type: cached?.layout_type ?? 'manual', layout_family: cached?.layout_family ?? null },
                refEditNodeId: null,  // 切投影时清理 ref point 编辑状态
              });
              saveProjection(actionProjectionId);
              const [nodesData, edgesData] = await Promise.all([
                fetch(`/api/nodes?projectionId=${encodeURIComponent(actionProjectionId)}`).then(r => r.json()),
                fetch(`/api/edges?projectionId=${encodeURIComponent(actionProjectionId)}`).then(r => r.json()),
              ]);
              // 暂存到 action 的临时字段，onSuccess 中使用
              action._switchedNodes = nodesData;
              action._switchedEdges = edgesData;
            } else {
              set({ showTrash: true });
            }
          }

          // ── 收集所有后端请求 ──
          // PATCH 坐标/属性
          const body = {};
          if (action.forceUndoState && action.forceUndoState.length > 0) body.nodes = action.forceUndoState;
          if (action.affected.length > 0) {
            body.affected = action.affected.map(a => {
              const patch = { nodeId: a.nodeId };
              if ('oldWeight' in a) patch.weight = a.oldWeight;
              if ('oldMobility' in a) patch.mobility = a.oldMobility;
              if ('oldRefStrength' in a) patch.refStrength = a.oldRefStrength;
              if ('oldRefx' in a) { patch.refx = a.oldRefx; patch.refy = a.oldRefy; }
              return patch;
            });
          }
          if (Object.keys(body).length > 0 && !(Array.isArray(body.nodes) && body.nodes.length === 0 && (!body.affected || body.affected.length === 0))) {
            body.projectionId = get().currentProjectionId;
            fetches.push(fetch('/api/nodes/batch/layout', {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            }));
          }

          // create undo: DELETE 节点
          if (action.type === 'create' && action.affected.length > 0) {
            const createdNodeId = action.affected[0].nodeId;
            fetches.push(fetch(`/api/nodes/${createdNodeId}?projectionId=${encodeURIComponent(get().currentProjectionId)}`, { method: 'DELETE' }));
          }

          // projection-create undo: DELETE 被创建的 projection。
          // 切回上一个 projection 由 needProjectionSwitch 机制自动完成（action.projectionId 记录的是创建前的视图）。
          if (action.type === 'projection-create' && action.affected.length > 0) {
            fetches.push(fetch(`/api/projections/${encodeURIComponent(action.affected[0].projectionId)}`, { method: 'DELETE' }));
          }

          // projection-archive undo: PATCH 恢复旧 archived 状态（列表由 undoRedoVersion 触发的 refetch 自动刷新）
          if (action.type === 'projection-archive' && action.affected.length > 0) {
            const a = action.affected[0];
            fetches.push(fetch(`/api/projections/${encodeURIComponent(a.projectionId)}`, {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ archived: a.oldArchived }),
            }));
          }

          // connection undo: edge and any target instance created by this gesture are one transaction.
          if (action.type === 'connection' && action.connection) {
            fetches.push(fetch('/api/connections/revert', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ connection: action.connection, projectionId: get().currentProjectionId }),
            }));
          }

          if (action.type === 'edge-edit') {
            const previousEdge = action.affected[0]?.previousEdge;
            if (previousEdge) fetches.push(fetch(`/api/edges/${encodeURIComponent(previousEdge.id)}`, {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...previousEdge, projectionId: get().currentProjectionId }),
            }));
          }
if (action.type === 'edge-delete') {
            const edge = action.affected[0]?.edge;
            if (edge) fetches.push(fetch('/api/edges/batch', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ edges: [edge] }),
            }));
          }

          // reparent undo: swap edges back (delete newEdge, recreate oldEdge)
          if (action.type === 'reparent' && action.affected.length > 0) {
            const a = action.affected[0];
            if (a.oldEdge) {
              fetches.push(fetch('/api/edges/swap', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ deleteEdgeId: a.newEdge.id, createEdge: a.oldEdge, projectionId: get().currentProjectionId }),
              }));
            } else {
              // 原来是根节点，undo 只需删除 newEdge
              fetches.push(fetch(`/api/edges/${encodeURIComponent(a.newEdge.id)}?projectionId=${encodeURIComponent(get().currentProjectionId)}`, { method: 'DELETE' }));
            }
          }

          // reorder undo: PATCH old order values back
          if (action.type === 'reorder' && action.affected.length > 0) {
            fetches.push(fetch('/api/nodes/batch/layout', {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                affected: action.affected.map(a => ({ nodeId: a.nodeId, order: a.oldOrder })),
                projectionId: get().currentProjectionId,
              }),
            }));
          }

          // delete undo: POST 重建节点，然后 POST 恢复边
          if (action.type === 'delete' && action.affected.length > 0) {
            const restoredNodes = action.affected.map(a => ({
              id: a.nodeId, name: a.oldName, type: a.oldType, summary: a.oldSummary, summaryHtml: a.oldSummaryHtml,
              concept: a.oldConcept, detail: a.oldDetail, tags: a.oldTags,
              x: a.oldX, y: a.oldY, mobility: a.oldMobility ?? 'adaptive', weight: a.oldWeight ?? 0.6,
              refx: null, refy: null, refStrength: null,
            }));
            // 先 POST 所有节点
            await Promise.all(restoredNodes.map(n =>
              fetch('/api/nodes', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...n, projectionId: get().currentProjectionId }),
              })
            ));
            // 再 POST 边
            const allOldEdges = [];
            const seenEdgeIds = new Set();
            action.affected.forEach(a => {
              (a.oldEdges ?? []).forEach(e => {
                if (!seenEdgeIds.has(e.id)) { seenEdgeIds.add(e.id); allOldEdges.push(e); }
              });
            });
            if (allOldEdges.length > 0) {
              fetches.push(fetch('/api/edges/batch', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ edges: allOldEdges }),
              }));
            }
          }

          // hard-delete undo: POST 重建节点到 trash
          if (action.type === 'hard-delete' && action.affected.length > 0) {
            const targetProjection = action.projectionId || 'trash';
            await Promise.all(action.affected.map(a =>
              fetch('/api/nodes', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  id: a.nodeId, name: a.oldName, type: a.oldType,
                  summary: a.oldSummary, summaryHtml: a.oldSummaryHtml,
                  concept: a.oldConcept, detail: a.oldDetail, tags: a.oldTags,
                  projectionId: targetProjection,
                  createdAt: a.oldCreatedAt, firstProjectionId: a.oldFirstProjectionId,
                  deletedAt: a.oldDeletedAt, lastDeletedProjectionId: a.oldLastDeletedProjectionId,
                }),
              })
            ));
          }

          // edit undo: PATCH 节点内容
          if (action.type === 'edit' && action.affected.length > 0) {
            action.affected.forEach(a => {
              const contentBody = {};
              if ('oldName' in a) contentBody.name = a.oldName;
              if ('oldType' in a) contentBody.type = a.oldType;
              if ('oldSummary' in a) contentBody.summary = a.oldSummary;
              if ('oldSummaryHtml' in a) contentBody.summaryHtml = a.oldSummaryHtml;
              if ('oldConcept' in a) contentBody.concept = a.oldConcept;
              if ('oldDetail' in a) contentBody.detail = a.oldDetail;
              if ('oldTags' in a) contentBody.tags = a.oldTags;
              if (Object.keys(contentBody).length > 0) {
                fetches.push(fetch(`/api/nodes/${a.nodeId}`, {
                  method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(contentBody),
                }));
              }
            });
          }

          // set-type undo: PATCH 恢复各节点的旧 type（oldType 为 null 表示原本无 type，
          // 服务端收到 null 会清空 n.type 并删除 [:OF_TYPE] 关系）
          if (action.type === 'set-type' && action.affected.length > 0) {
            action.affected.forEach(a => {
              fetches.push(fetch(`/api/nodes/${a.nodeId}`, {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ type: a.oldType }),
              }));
            });
          }

          // projection-settings undo
          if (action.type === 'projection-settings' && action.affected.length > 0) {
            const a = action.affected[0];
            let settingsBody;
            if (a.operation === 'setParent') settingsBody = { operation: 'setParent', parentId: a.oldParentId };
            else if (a.oldLocalOverride === undefined) settingsBody = { operation: 'clearOverride', path: a.path };
            else settingsBody = { operation: 'setOverride', path: a.path, value: a.oldLocalOverride };
            fetches.push(fetch(`/api/projections/${encodeURIComponent(a.projectionId)}/settings`, {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settingsBody),
            }));
          }

          // global-projection-settings undo
          if (action.type === 'global-projection-settings' && action.affected.length > 0) {
            const a = action.affected[0];
            fetches.push(fetch('/api/projection-settings/global', {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: a.path, value: a.oldValue }),
            }));
          }

          const results = await Promise.all(fetches);
          // executor 期望 execute 返回 Response；fetches 为空时返回 mock
          return results.length > 0 ? results[results.length - 1] : { ok: true, json: () => Promise.resolve(null) };
        },
        onSuccess: () => {
          // 退出 focus/detail mode，让用户看到 graph 变化
          // edit 操作会自己进入 LOD-1，不提前退出 detail
          if (get().focusNodeId) get().exitFocus();
          if (get().detailNodeId && action.type !== 'edit') {
            get().exitDetail();
          }
          // ── 栈操作 ──
          set({
            undoStack: get().undoStack.slice(0, -1),
            redoStack: [...get().redoStack, action],
            undoRedoVersion: get().undoRedoVersion + 1,
          });

          // ── 切换 projection 后的前端状态更新 ──
          if (needProjectionSwitch && !actionIsTrash && action._switchedNodes) {
            const nodesData = action._switchedNodes;
            const edgesData = action._switchedEdges;
            const positioned = prepareNodes(nodesData);
            const linkedEdges = linkEdges(edgesData, positioned);
            if (get().resolvedProjectionInteraction.usesForceSimulation) {
              window.__forceActions?.init(positioned, linkedEdges, window.innerWidth / 2, window.innerHeight / 2);
              const alreadyConverged = get().projectionConverged[actionProjectionId];
              window.__forceActions?.restart(positioned, alreadyConverged ? 0 : 0.3);
            }
            set({ nodes: positioned, edges: edgesData });
            const targetViewport = get().viewportMap[actionProjectionId];
            if (targetViewport && typeof window !== 'undefined' && window.__applySwitchedViewport) {
              window.__applySwitchedViewport(targetViewport);
            }
            delete action._switchedNodes;
            delete action._switchedEdges;
          }

          // ── 恢复前端状态 ──
          if (action.forceUndoState && get().resolvedProjectionInteraction.usesForceSimulation) {
            window.__forceActions?.stop();
            get()._applyForceFullState(action.forceUndoState);
          }
          if (action.affected.length > 0) get()._applyAffected(action.affected, true);

          // create undo: 从 nodes 中移除，居中到节点原位置让用户看到消失
          if (action.type === 'create' && action.affected.length > 0) {
            const a = action.affected[0];
            set({ nodes: get().nodes.filter(n => n.id !== a.nodeId) });
            get().clearSelection();
            if (a.newX != null && a.newY != null && typeof window !== 'undefined' && window.__applySwitchedViewport) {
              const k = 1.2;
              window.__applySwitchedViewport({
                x: window.innerWidth / 2 - k * a.newX,
                y: window.innerHeight / 2 - k * a.newY,
                zoom: k,
              });
            }
          }

          if (action.type === 'connection' && action.connection) {
            const { edge, target } = action.connection;
            const nextEdges = get().edges.filter(currentEdge => currentEdge.id !== edge.id);
            const targetNodeId = target.kind === 'existing' ? null : target.node.id;
            const nextNodes = targetNodeId
              ? get().nodes.filter(node => node.id !== targetNodeId)
              : get().nodes;
            // 恢复卫星 weight：连接时若首次将节点声明为卫星曾改写其 weight，undo 还原。
            // mutate 现有节点对象以保持 simRef/D3 data join 引用稳定。
            const swc = action.connection.satelliteWeightChange;
            if (swc) {
              const swcNode = nextNodes.find(n => n.id === swc.nodeId);
              if (swcNode) swcNode.weight = swc.oldWeight;
              fetch(`/api/nodes/${swc.nodeId}/layout`, {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ weight: swc.oldWeight, projectionId: get().currentProjectionId }),
              });
            }
            set({ nodes: nextNodes, edges: nextEdges });
            get().clearSelection();
            // 居中到 source 节点（连接撤销后它仍在图中）
            const sourceId = edge.sourceId;
            if (sourceId) {
              get().selectNode(sourceId);
              if (get().resolvedProjectionInteraction.recomputesLayoutAfterTopologyChange) {
                action._centerAfterLayoutNodeId = sourceId;
              } else {
                const srcNode = get().nodes.find(n => n.id === sourceId);
                if (srcNode && typeof window !== 'undefined' && window.__applySwitchedViewport) {
                  const k = 1.2;
                  window.__applySwitchedViewport({
                    x: window.innerWidth / 2 - k * srcNode.x,
                    y: window.innerHeight / 2 - k * srcNode.y,
                    zoom: k,
                  });
                }
              }
            }
          }

          if (action.type === 'edge-edit') {
            const previousEdge = action.affected[0]?.previousEdge;
            const nextEdge = action.affected[0]?.nextEdge;
            if (previousEdge) set({ edges: get().edges.map(edge => edge.id === previousEdge.id ? { ...edge, ...previousEdge } : edge) });
            // 恢复卫星 weight：边类型变更为 satellite 时曾改写 weight，undo 还原
            const swc = action.satelliteWeightChange;
            if (swc) {
              const swcNode = get().nodes.find(n => n.id === swc.nodeId);
              if (swcNode) swcNode.weight = swc.oldWeight;
              fetch(`/api/nodes/${swc.nodeId}/layout`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ weight: swc.oldWeight, projectionId: get().currentProjectionId }),
              });
            }
            if (previousEdge && (previousEdge.weight !== nextEdge?.weight || previousEdge.type !== nextEdge?.type)) {
              const interaction = get().resolvedProjectionInteraction;
              if (interaction.usesForceSimulation) { window.__forceActions?.init(get().nodes, get().edges, window.innerWidth / 2, window.innerHeight / 2); window.__forceActions?.restart(get().nodes, 0.3); }
              else if (interaction.recomputesLayoutAfterTopologyChange) get().recomputeSchematicLayout();
            }
            // 居中到受影响边的中点
            if (previousEdge && typeof window !== 'undefined' && window.__applySwitchedViewport) {
              const src = get().nodes.find(n => n.id === previousEdge.sourceId);
              const tgt = get().nodes.find(n => n.id === previousEdge.targetId);
              if (src && tgt) {
                const k = 1.2;
                window.__applySwitchedViewport({ x: window.innerWidth / 2 - k * (src.x + tgt.x) / 2, y: window.innerHeight / 2 - k * (src.y + tgt.y) / 2, zoom: k });
              }
            }
          }
          if (action.type === 'edge-delete') {
            const edge = action.affected[0]?.edge;
            if (edge) {
              set({ edges: [...get().edges, edge] });
              const interaction = get().resolvedProjectionInteraction;
              if (interaction.usesForceSimulation) { window.__forceActions?.init(get().nodes, get().edges, window.innerWidth / 2, window.innerHeight / 2); window.__forceActions?.restart(get().nodes, 0.3); }
              else if (interaction.recomputesLayoutAfterTopologyChange) get().recomputeSchematicLayout();
              // 居中到恢复边的中点
              if (typeof window !== 'undefined' && window.__applySwitchedViewport) {
                const src = get().nodes.find(n => n.id === edge.sourceId);
                const tgt = get().nodes.find(n => n.id === edge.targetId);
                if (src && tgt) {
                  const k = 1.2;
                  window.__applySwitchedViewport({ x: window.innerWidth / 2 - k * (src.x + tgt.x) / 2, y: window.innerHeight / 2 - k * (src.y + tgt.y) / 2, zoom: k });
                }
              }
            }
          }

          // reparent undo: 更新前端边列表，居中到被 reparent 的节点
          if (action.type === 'reparent' && action.affected.length > 0) {
            const a = action.affected[0];
            let nextEdges = get().edges.filter(e => e.id !== a.newEdge.id);
            if (a.oldEdge) {
              const linkedOldEdge = { ...a.oldEdge, source: get().nodes.find(n => n.id === a.oldEdge.sourceId), target: get().nodes.find(n => n.id === a.oldEdge.targetId) };
              nextEdges = [...nextEdges, linkedOldEdge];
            }
            set({ edges: nextEdges });
            // 居中到被 reparent 的节点（recompute 后坐标全变，延迟到 invokeActionLayout）
            if (get().resolvedProjectionInteraction.recomputesLayoutAfterTopologyChange) {
              action._centerAfterLayoutNodeId = a.nodeId;
            }
          }

          // delete undo: 恢复节点和边到 store
          if (action.type === 'delete' && action.affected.length > 0) {
            const restoredNodes = action.affected.map(a => ({
              id: a.nodeId, name: a.oldName, type: a.oldType, summary: a.oldSummary, summaryHtml: a.oldSummaryHtml,
              concept: a.oldConcept, detail: a.oldDetail, tags: a.oldTags,
              x: a.oldX, y: a.oldY, layoutId: null, weight: a.oldWeight ?? 0.6, mobility: a.oldMobility ?? 'adaptive',
              refx: null, refy: null, refStrength: null, createdAt: null, modifiedAt: null,
            }));
            const allOldEdges = [];
            const seenEdgeIds = new Set();
            action.affected.forEach(a => {
              (a.oldEdges ?? []).forEach(e => {
                if (!seenEdgeIds.has(e.id)) { seenEdgeIds.add(e.id); allOldEdges.push(e); }
              });
            });
            if (allOldEdges.length > 0) {
              const currentEdges = get().edges;
              const existingIds = new Set(currentEdges.map(e => e.id));
              const newEdges = allOldEdges.filter(e => !existingIds.has(e.id));
              if (newEdges.length > 0) get().setEdges([...currentEdges, ...newEdges]);
            }
            set({ nodes: [...get().nodes, ...restoredNodes] });
            // 选中第一个恢复的节点并居中，让用户看到恢复结果
            const firstRestoredId = action.affected[0]?.nodeId;
            if (firstRestoredId) {
              get().clearSelection();
              get().selectNode(firstRestoredId);
              // Schematic: recompute 后坐标全变，延迟到 invokeActionLayout 居中
              if (get().resolvedProjectionInteraction.recomputesLayoutAfterTopologyChange) {
                action._centerAfterLayoutNodeId = firstRestoredId;
              } else {
                const restoredNode = get().nodes.find(n => n.id === firstRestoredId);
                if (restoredNode && typeof window !== 'undefined' && window.__applySwitchedViewport) {
                  const svgWidth = window.innerWidth;
                  const k = 1.2;
                  const tx = svgWidth / 2 - k * restoredNode.x;
                  const ty = window.innerHeight / 2 - k * restoredNode.y;
                  window.__applySwitchedViewport({ x: tx, y: ty, zoom: k });
                }
              }
            }
          }

          // hard-delete undo: 切视图到 trash 或目标 projection
          if (action.type === 'hard-delete' && action.affected.length > 0) {
            const targetProjection = action.projectionId || 'trash';
            if (targetProjection === 'trash') {
              set({ showTrash: true });
              set(s => ({ trashVersion: s.trashVersion + 1 }));
            } else {
              set({ showTrash: false });
              get().switchProjection(targetProjection);
            }
          }

          // edit undo: 恢复内容属性 + 进入 LOD-1
          if (action.type === 'edit' && action.affected.length > 0) {
            const st = get();
            action.affected.forEach(a => {
              const node = st.nodes.find(n => n.id === a.nodeId);
              if (!node) return;
              if ('oldName' in a) node.name = a.oldName;
              if ('oldType' in a) node.type = a.oldType;
              if ('oldSummary' in a) node.summary = a.oldSummary;
              if ('oldSummaryHtml' in a) node.summaryHtml = a.oldSummaryHtml;
              if ('oldConcept' in a) node.concept = a.oldConcept;
              if ('oldDetail' in a) node.detail = a.oldDetail;
              if ('oldTags' in a) node.tags = a.oldTags;
              if (typeof window !== 'undefined' && window.__invalidateCardCache) {
                window.__invalidateCardCache(a.nodeId);
              }
            });
            set({ nodes: [...st.nodes] });
            get().enterDetail(action.affected[0].nodeId);
          }

          // projection-settings undo: 重新加载 settings
          if (action.type === 'projection-settings' && action.affected.length > 0) {
            get().loadProjectionSettings();
          }

          // global-projection-settings undo: 重新加载 settings
          if (action.type === 'global-projection-settings' && action.affected.length > 0) {
            get().loadProjectionSettings();
          }

          // drag undo: 退出 focus/detail，居中到被拖拽节点
          if (action.type === 'drag' && action.draggedNodeIds?.length > 0) {
            get().exitDetail();
            const dragNodeId = action.draggedNodeIds[0];
            const dragNode = get().nodes.find(n => n.id === dragNodeId);
            if (dragNode && typeof window !== 'undefined' && window.__applySwitchedViewport) {
              const svgWidth = window.innerWidth;
              const k = 1.2;
              const tx = svgWidth / 2 - k * dragNode.x;
              const ty = window.innerHeight / 2 - k * dragNode.y;
              window.__applySwitchedViewport({ x: tx, y: ty, zoom: k });
            }
          }

          // 清理或恢复 refEditNodeId
          if (action.type === 'setRefPoint' && action.affected.length > 0) {
            // setRefPoint undo: 选中节点并重新进入 refEdit 模式
            get().selectNode(action.affected[0].nodeId);
            get().setRefEditNode(action.affected[0].nodeId);
          } else {
            // 其他操作 undo: 退出 ref point 编辑
            get().setRefEditNode(null);
          }

          // 恢复操作前的 alpha（有 layoutEffect 的 action 由 executor invokeActionLayout 统一处理）
          if (!action.layoutEffect) {
            const restoredAlpha = action.alpha ?? 0;
            if (restoredAlpha > 0.005 && get().resolvedProjectionInteraction.usesForceSimulation) {
              window.__forceActions?.restart(get().nodes, restoredAlpha);
            } else {
              window.__forceAlpha = 0;
            }
          }
          _schedulePersist();
          // undo 时 manual-geometry 应恢复操作前的 alpha，而非操作后的 forceAlpha
          return action.layoutEffect === 'manual-geometry'
            ? { ...action, forceAlpha: action.alpha ?? 0.3 }
            : action;
        },
        onError: (err) => {
          console.error('[undo] executor failed:', err);
          // 后端失败，栈不变，前端状态不变
        },
      });
    };
    validateAndEnqueue();
  },

  /**
   * ── redo：通过 executor 串行执行 ──
   *
   * 流程和窗口复原规则与 undo 相同，见 undo 上方注释。
   */
  redo: () => {
    const state = get();
    if (state.redoStack.length === 0) return;
    const action = state.redoStack[state.redoStack.length - 1];

    const validateAndEnqueue = async () => {
      const actionProjectionId = action.projectionId;
      const curProjectionId = get().currentProjectionId;
      const isCurrentTrash = get().showTrash;
      const actionIsTrash = actionProjectionId === 'trash';
      const needProjectionSwitch = (actionProjectionId && actionProjectionId !== 'trash' && actionProjectionId !== curProjectionId)
        || (actionIsTrash && !isCurrentTrash)
        || (!actionIsTrash && isCurrentTrash);

      if (!needProjectionSwitch && !state._suppressValidation) {
        const result = get()._validateAction(action, get().nodes, false);
        if (!result.ok) {
          const choice = await get()._showValidationDialog(result.message, result.missing);
          if (choice === 'cancel') return;
          if (choice === 'confirmAndForget') {
            const sure = await get()._showConfirmDialog(
              '⚠️ 确认并不再提醒',
              '此后本页面内所有校验警告将不再弹出，直接执行跳过缺失部分。如果数据有问题，可能会造成不可逆的损坏。确认吗？'
            );
            if (sure) set({ _suppressValidation: true });
          }
        }
      }

      enqueue({
        id: 'redo',
        execute: async () => {
          const fetches = [];

          if (needProjectionSwitch) {
            if (!isCurrentTrash) {
              const curViewport = get().viewport;
              const newMap = { ...get().viewportMap, [curProjectionId]: curViewport };
              set({ viewportMap: newMap });
              saveViewportMap(newMap);
            }
            if (!actionIsTrash) {
              const cached = get()._projectionsCache.find(p => p.id === actionProjectionId);
              set({
                showTrash: false,
                currentProjectionId: actionProjectionId,
                resolvedProjectionInteraction: resolveProjectionInteraction(cached?.layout_type, cached?.layout_family),
                projectionSettings: { layout_type: cached?.layout_type ?? 'manual', layout_family: cached?.layout_family ?? null },
                refEditNodeId: null,  // 切投影时清理 ref point 编辑状态
              });
              saveProjection(actionProjectionId);
              const [nodesData, edgesData] = await Promise.all([
                fetch(`/api/nodes?projectionId=${encodeURIComponent(actionProjectionId)}`).then(r => r.json()),
                fetch(`/api/edges?projectionId=${encodeURIComponent(actionProjectionId)}`).then(r => r.json()),
              ]);
              action._switchedNodes = nodesData;
              action._switchedEdges = edgesData;
            } else {
              set({ showTrash: true });
            }
          }

          // PATCH 坐标/属性
          const body = {};
          if (action.type !== 'connection' && action.forceRedoState && action.forceRedoState.length > 0) body.nodes = action.forceRedoState;
          if (action.affected.length > 0) {
            body.affected = action.affected.map(a => {
              const patch = { nodeId: a.nodeId };
              if ('oldWeight' in a) patch.weight = a.newWeight;
              if ('oldMobility' in a) patch.mobility = a.newMobility;
              if ('oldRefStrength' in a) patch.refStrength = a.newRefStrength;
              if ('oldRefx' in a) { patch.refx = a.newRefx; patch.refy = a.newRefy; }
              return patch;
            });
          }
          if (Object.keys(body).length > 0 && !(Array.isArray(body.nodes) && body.nodes.length === 0 && (!body.affected || body.affected.length === 0))) {
            body.projectionId = get().currentProjectionId;
            fetches.push(fetch('/api/nodes/batch/layout', {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            }));
          }

          // create redo: POST 重建节点
          if (action.type === 'create' && action.affected.length > 0) {
            const a = action.affected[0];
            fetches.push(fetch('/api/nodes', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                id: a.nodeId, name: a.newName, type: a.newType, summary: a.newSummary, summaryHtml: a.newSummaryHtml,
                concept: a.newConcept, detail: a.newDetail, tags: a.newTags,
                x: a.newX, y: a.newY, mobility: a.newMobility, weight: a.newWeight,
                refx: a.newRefx, refy: a.newRefy, refStrength: a.newRefStrength,
                projectionId: get().currentProjectionId,
              }),
            }));
          }

          // projection-create redo: 重新 POST 重建 projection。
          // 服务端会分配新 id，必须写回 affected[0].projectionId，后续 undo 才能 DELETE 正确的目标。
          if (action.type === 'projection-create' && action.affected.length > 0) {
            const a = action.affected[0];
            const recreateRes = await fetch('/api/projections', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(a.requestBody),
            });
            if (!recreateRes.ok) {
              console.error('[redo] projection-create re-POST failed:', recreateRes.status);
              return recreateRes;
            }
            const recreated = await recreateRes.json();
            a.projectionId = recreated.id;
          }

          // projection-archive redo: PATCH 应用新 archived 状态
          if (action.type === 'projection-archive' && action.affected.length > 0) {
            const a = action.affected[0];
            fetches.push(fetch(`/api/projections/${encodeURIComponent(a.projectionId)}`, {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ archived: a.newArchived }),
            }));
          }

          // connection redo: replay the same stable node/layout/edge IDs in one transaction.
          if (action.type === 'connection' && action.connection) {
            const replayResponse = await fetch('/api/connections/replay', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ connection: action.connection, projectionId: get().currentProjectionId }),
            });
            if (!replayResponse.ok) {
              console.error('[store] connection replay rejected:', {
                status: replayResponse.status,
                connection: action.connection,
                response: await replayResponse.clone().json().catch(() => null),
              });
              return replayResponse;
            }
            if (action.forceRedoState?.length > 0) {
              fetches.push(fetch('/api/nodes/batch/layout', {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ nodes: action.forceRedoState, projectionId: get().currentProjectionId }),
              }));
            } else {
              fetches.push(Promise.resolve(replayResponse));
            }
          }

          if (action.type === 'edge-edit') {
            const nextEdge = action.affected[0]?.nextEdge;
            if (nextEdge) fetches.push(fetch(`/api/edges/${encodeURIComponent(nextEdge.id)}`, {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...nextEdge, projectionId: get().currentProjectionId }),
            }));
          }
if (action.type === 'edge-delete') {
            const edge = action.affected[0]?.edge;
            if (edge) fetches.push(fetch(`/api/edges/${encodeURIComponent(edge.id)}?projectionId=${encodeURIComponent(get().currentProjectionId)}`, { method: 'DELETE' }));
          }

          // reparent redo: swap edges forward (delete oldEdge, recreate newEdge)
          if (action.type === 'reparent' && action.affected.length > 0) {
            const a = action.affected[0];
            fetches.push(fetch('/api/edges/swap', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                deleteEdgeId: a.oldEdge?.id ?? null,
                createEdge: a.newEdge,
                projectionId: get().currentProjectionId,
              }),
            }));
          }

          // reorder redo: PATCH new order values
          if (action.type === 'reorder' && action.affected.length > 0) {
            fetches.push(fetch('/api/nodes/batch/layout', {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                affected: action.affected.map(a => ({ nodeId: a.nodeId, order: a.newOrder })),
                projectionId: get().currentProjectionId,
              }),
            }));
          }

          // delete redo: 批量删除节点。先记录坐标用于居中，再发请求。
          if (action.type === 'delete' && action.affected.length > 0) {
            const targetIds = [...new Set(action.affected.map(a => a.nodeId))];
            // 记录第一个被删节点的坐标，onSuccess 中先居中再删
            const firstTarget = get().nodes.find(n => n.id === targetIds[0]);
            action._deleteCenterCoords = firstTarget ? { x: firstTarget.x, y: firstTarget.y } : null;
            fetches.push(fetch('/api/nodes/batch/delete', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ nodeIds: targetIds, projectionId: get().currentProjectionId }),
            }));
          }

          // hard-delete redo: 永久删除
          if (action.type === 'hard-delete' && action.affected.length > 0) {
            const targetIds = action.affected.map(a => a.nodeId);
            fetches.push(fetch('/api/nodes/batch/hard-delete', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ nodeIds: targetIds }),
            }));
          }

          // edit redo: PATCH 节点内容
          if (action.type === 'edit' && action.affected.length > 0) {
            action.affected.forEach(a => {
              const contentBody = {};
              if ('newName' in a) contentBody.name = a.newName;
              if ('newType' in a) contentBody.type = a.newType;
              if ('newSummary' in a) contentBody.summary = a.newSummary;
              if ('newSummaryHtml' in a) contentBody.summaryHtml = a.newSummaryHtml;
              if ('newConcept' in a) contentBody.concept = a.newConcept;
              if ('newDetail' in a) contentBody.detail = a.newDetail;
              if ('newTags' in a) contentBody.tags = a.newTags;
              if (Object.keys(contentBody).length > 0) {
                fetches.push(fetch(`/api/nodes/${a.nodeId}`, {
                  method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(contentBody),
                }));
              }
            });
          }

          // set-type redo: PATCH 应用各节点的新 type
          if (action.type === 'set-type' && action.affected.length > 0) {
            action.affected.forEach(a => {
              fetches.push(fetch(`/api/nodes/${a.nodeId}`, {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ type: a.newType }),
              }));
            });
          }

          // projection-settings redo
          if (action.type === 'projection-settings' && action.affected.length > 0) {
            const a = action.affected[0];
            const settingsBody = a.operation === 'setParent'
              ? { operation: 'setParent', parentId: a.newParentId }
              : a.newLocalOverride === undefined
                ? { operation: 'clearOverride', path: a.path }
                : { operation: 'setOverride', path: a.path, value: a.newLocalOverride };
            fetches.push(fetch(`/api/projections/${encodeURIComponent(a.projectionId)}/settings`, {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settingsBody),
            }));
          }

          // global-projection-settings redo
          if (action.type === 'global-projection-settings' && action.affected.length > 0) {
            const a = action.affected[0];
            fetches.push(fetch('/api/projection-settings/global', {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: a.path, value: a.newValue }),
            }));
          }

          const results = await Promise.all(fetches);
          return results.length > 0 ? results[results.length - 1] : { ok: true, json: () => Promise.resolve(null) };
        },
        onSuccess: () => {
          // 退出 focus/detail mode，让用户看到 graph 变化
          // edit 操作会自己进入 LOD-1，不提前退出 detail
          if (get().focusNodeId) get().exitFocus();
          if (get().detailNodeId && action.type !== 'edit') {
            get().exitDetail();
          }
          set({
            redoStack: get().redoStack.slice(0, -1),
            undoStack: [...get().undoStack, action],
            undoRedoVersion: get().undoRedoVersion + 1,
          });

          if (needProjectionSwitch && !actionIsTrash && action._switchedNodes) {
            const nodesData = action._switchedNodes;
            const edgesData = action._switchedEdges;
            const positioned = prepareNodes(nodesData);
            const linkedEdges = linkEdges(edgesData, positioned);
            if (get().resolvedProjectionInteraction.usesForceSimulation) {
              window.__forceActions?.init(positioned, linkedEdges, window.innerWidth / 2, window.innerHeight / 2);
              const alreadyConverged = get().projectionConverged[actionProjectionId];
              window.__forceActions?.restart(positioned, alreadyConverged ? 0 : 0.3);
            }
            set({ nodes: positioned, edges: edgesData });
            const targetViewport = get().viewportMap[actionProjectionId];
            if (targetViewport && typeof window !== 'undefined' && window.__applySwitchedViewport) {
              window.__applySwitchedViewport(targetViewport);
            }
            delete action._switchedNodes;
            delete action._switchedEdges;
          }

          if (action.type !== 'connection' && action.forceRedoState && get().resolvedProjectionInteraction.usesForceSimulation) {
            window.__forceActions?.stop();
            get()._applyForceFullState(action.forceRedoState);
          }
          if (action.affected.length > 0) get()._applyAffected(action.affected, false);

          // create redo: 加入节点到 store
          if (action.type === 'create' && action.affected.length > 0) {
            const a = action.affected[0];
            const newNode = {
              id: a.nodeId, name: a.newName, type: a.newType, summary: a.newSummary, summaryHtml: a.newSummaryHtml,
              concept: a.newConcept, detail: a.newDetail, tags: a.newTags,
              x: a.newX, y: a.newY, mobility: a.newMobility, weight: a.newWeight,
              refx: a.newRefx, refy: a.newRefy, refStrength: a.newRefStrength,
            };
            set({ nodes: [...get().nodes, newNode] });
            // 选中新建的节点并居中，让用户看到创建结果
            get().clearSelection();
            get().selectNode(a.nodeId);
            if (typeof window !== 'undefined' && window.__applySwitchedViewport) {
              const svgWidth = window.innerWidth;
              const k = 1.2;
              const tx = svgWidth / 2 - k * a.newX;
              const ty = window.innerHeight / 2 - k * a.newY;
              window.__applySwitchedViewport({ x: tx, y: ty, zoom: k });
            }
          }

          // projection-create redo: 切换到重建的 projection（affected[0].projectionId 已在 execute 中更新为新 id）
          if (action.type === 'projection-create' && action.affected.length > 0) {
            get().switchProjection(action.affected[0].projectionId);
          }

          if (action.type === 'connection' && action.connection) {
            const { edge, target } = action.connection;
            let nextNodes = get().nodes;
            if (target.kind !== 'existing' && !nextNodes.some(node => node.id === target.node.id)) {
              nextNodes = [...nextNodes, { ...target.node, phase: Math.random() * Math.PI * 2 }];
              set({ nodes: nextNodes });
            }
            if (!get().edges.some(currentEdge => currentEdge.id === edge.id)) {
              const linkedEdge = {
                ...edge,
                source: nextNodes.find(node => node.id === edge.sourceId),
                target: nextNodes.find(node => node.id === edge.targetId),
              };
              set({ edges: [...get().edges, linkedEdge] });
            }
            // 重新应用卫星 weight（undo 时曾还原，redo 恢复为卫星 weight）
            const swcRedo = action.connection.satelliteWeightChange;
            if (swcRedo) {
              const swcNode = get().nodes.find(n => n.id === swcRedo.nodeId);
              if (swcNode) swcNode.weight = swcRedo.newWeight;
              set({ nodes: [...get().nodes] });
              fetch(`/api/nodes/${swcRedo.nodeId}/layout`, {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ weight: swcRedo.newWeight, projectionId: get().currentProjectionId }),
              });
            }
            if (action.forceRedoState && get().resolvedProjectionInteraction.usesForceSimulation) get()._applyForceFullState(action.forceRedoState);
            const focusId = target.kind === 'existing' ? target.nodeId : target.node.id;
            get().clearSelection();
            get().selectNode(focusId);
            // 居中到目标节点
            if (get().resolvedProjectionInteraction.recomputesLayoutAfterTopologyChange) {
              action._centerAfterLayoutNodeId = focusId;
            } else {
              const focusNode = get().nodes.find(n => n.id === focusId);
              if (focusNode && typeof window !== 'undefined' && window.__applySwitchedViewport) {
                const k = 1.2;
                window.__applySwitchedViewport({
                  x: window.innerWidth / 2 - k * focusNode.x,
                  y: window.innerHeight / 2 - k * focusNode.y,
                  zoom: k,
                });
              }
            }
          }

          if (action.type === 'edge-edit') {
            const previousEdge = action.affected[0]?.previousEdge;
            const nextEdge = action.affected[0]?.nextEdge;
            if (nextEdge) set({ edges: get().edges.map(edge => edge.id === nextEdge.id ? { ...edge, ...nextEdge } : edge) });
            // 重新应用卫星 weight（undo 时曾还原，redo 恢复为卫星 weight）
            const swcRedo = action.satelliteWeightChange;
            if (swcRedo) {
              const swcNode = get().nodes.find(n => n.id === swcRedo.nodeId);
              if (swcNode) swcNode.weight = swcRedo.newWeight;
              fetch(`/api/nodes/${swcRedo.nodeId}/layout`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ weight: swcRedo.newWeight, projectionId: get().currentProjectionId }),
              });
            }
            if (nextEdge && (previousEdge?.weight !== nextEdge.weight || previousEdge?.type !== nextEdge.type)) {
              const interaction = get().resolvedProjectionInteraction;
              if (interaction.usesForceSimulation) { window.__forceActions?.init(get().nodes, get().edges, window.innerWidth / 2, window.innerHeight / 2); window.__forceActions?.restart(get().nodes, 0.3); }
              else if (interaction.recomputesLayoutAfterTopologyChange) get().recomputeSchematicLayout();
            }
            // 居中到受影响边的中点
            if (nextEdge && typeof window !== 'undefined' && window.__applySwitchedViewport) {
              const src = get().nodes.find(n => n.id === nextEdge.sourceId);
              const tgt = get().nodes.find(n => n.id === nextEdge.targetId);
              if (src && tgt) {
                const k = 1.2;
                window.__applySwitchedViewport({ x: window.innerWidth / 2 - k * (src.x + tgt.x) / 2, y: window.innerHeight / 2 - k * (src.y + tgt.y) / 2, zoom: k });
              }
            }
          }
          if (action.type === 'edge-delete') {
            const edge = action.affected[0]?.edge;
            if (edge) {
              set({ edges: get().edges.filter(currentEdge => currentEdge.id !== edge.id) });
              const interaction = get().resolvedProjectionInteraction;
              if (interaction.usesForceSimulation) { window.__forceActions?.init(get().nodes, get().edges, window.innerWidth / 2, window.innerHeight / 2); window.__forceActions?.restart(get().nodes, 0.3); }
              else if (interaction.recomputesLayoutAfterTopologyChange) get().recomputeSchematicLayout();
              // 居中到被删边原来的中点
              if (typeof window !== 'undefined' && window.__applySwitchedViewport) {
                const src = get().nodes.find(n => n.id === edge.sourceId);
                const tgt = get().nodes.find(n => n.id === edge.targetId);
                if (src && tgt) {
                  const k = 1.2;
                  window.__applySwitchedViewport({ x: window.innerWidth / 2 - k * (src.x + tgt.x) / 2, y: window.innerHeight / 2 - k * (src.y + tgt.y) / 2, zoom: k });
                }
              }
}
          }

          // reparent redo: 更新前端边列表，居中到被 reparent 的节点
          if (action.type === 'reparent' && action.affected.length > 0) {
            const a = action.affected[0];
            let nextEdges = get().edges.filter(e => e.id !== (a.oldEdge?.id ?? '__none__'));
            const linkedNewEdge = { ...a.newEdge, source: get().nodes.find(n => n.id === a.newEdge.sourceId), target: get().nodes.find(n => n.id === a.newEdge.targetId) };
            if (!nextEdges.some(e => e.id === a.newEdge.id)) {
              nextEdges = [...nextEdges, linkedNewEdge];
            }
            set({ edges: nextEdges });
            if (get().resolvedProjectionInteraction.recomputesLayoutAfterTopologyChange) {
              action._centerAfterLayoutNodeId = a.nodeId;
            }
          }

          // delete redo: 先居中到被删节点，再从 store 移除
          if (action.type === 'delete' && action.affected.length > 0) {
            // 先居中到第一个被删节点的位置
            const coords = action._deleteCenterCoords;
            if (coords && typeof window !== 'undefined' && window.__applySwitchedViewport) {
              const svgWidth = window.innerWidth;
              const k = 1.2;
              const tx = svgWidth / 2 - k * coords.x;
              const ty = window.innerHeight / 2 - k * coords.y;
              window.__applySwitchedViewport({ x: tx, y: ty, zoom: k });
            }
            delete action._deleteCenterCoords;
            // 然后删除节点
            const targetIds = [...new Set(action.affected.map(a => a.nodeId))];
            const targetSet = new Set(targetIds);
            const remainingNodes = get().nodes.filter(n => !targetSet.has(n.id));
            const remainingEdges = get().edges.filter(e => !targetSet.has(e.sourceId) && !targetSet.has(e.targetId));
            set({ nodes: remainingNodes, edges: remainingEdges });
            get().clearSelection();
          }

          // hard-delete redo: 从 store 移除 + 切视图
          if (action.type === 'hard-delete' && action.affected.length > 0) {
            const targetProjection = action.projectionId || 'trash';
            const targetIds = action.affected.map(a => a.nodeId);
            const targetSet = new Set(targetIds);
            set({ nodes: get().nodes.filter(n => !targetSet.has(n.id)) });
            if (targetProjection === 'trash') {
              set({ showTrash: true });
              set(s => ({ trashVersion: s.trashVersion + 1 }));
            } else {
              set({ showTrash: false });
              get().switchProjection(targetProjection);
            }
          }

          // edit redo: 恢复内容属性 + 进入 LOD-1
          if (action.type === 'edit' && action.affected.length > 0) {
            const st = get();
            action.affected.forEach(a => {
              const node = st.nodes.find(n => n.id === a.nodeId);
              if (!node) return;
              if ('newName' in a) node.name = a.newName;
              if ('newType' in a) node.type = a.newType;
              if ('newSummary' in a) node.summary = a.newSummary;
              if ('newSummaryHtml' in a) node.summaryHtml = a.newSummaryHtml;
              if ('newConcept' in a) node.concept = a.newConcept;
              if ('newDetail' in a) node.detail = a.newDetail;
              if ('newTags' in a) node.tags = a.newTags;
              if (typeof window !== 'undefined' && window.__invalidateCardCache) {
                window.__invalidateCardCache(a.nodeId);
              }
            });
            set({ nodes: [...st.nodes] });
            get().enterDetail(action.affected[0].nodeId);
          }

          // projection-settings redo
          if (action.type === 'projection-settings' && action.affected.length > 0) {
            get().loadProjectionSettings();
          }

          // global-projection-settings redo
          if (action.type === 'global-projection-settings' && action.affected.length > 0) {
            get().loadProjectionSettings();
          }

          // drag redo: 退出 focus/detail，居中到被拖拽节点
          if (action.type === 'drag' && action.draggedNodeIds?.length > 0) {
            get().exitDetail();
            const dragNodeId = action.draggedNodeIds[0];
            const dragNode = get().nodes.find(n => n.id === dragNodeId);
            if (dragNode && typeof window !== 'undefined' && window.__applySwitchedViewport) {
              const svgWidth = window.innerWidth;
              const k = 1.2;
              const tx = svgWidth / 2 - k * dragNode.x;
              const ty = window.innerHeight / 2 - k * dragNode.y;
              window.__applySwitchedViewport({ x: tx, y: ty, zoom: k });
            }
          }

          // 清理或恢复 refEditNodeId
          if (action.type === 'setRefPoint' && action.affected.length > 0) {
            get().selectNode(action.affected[0].nodeId);
            get().setRefEditNode(action.affected[0].nodeId);
          } else {
            get().setRefEditNode(null);
          }

          // 有 layoutEffect 的 action 由 executor invokeActionLayout 统一处理
          if (!action.layoutEffect) {
            if (action.forceSimUnsettled && get().resolvedProjectionInteraction.usesForceSimulation) {
              window.__forceActions?.restart(get().nodes, 0.3);
            } else {
              window.__forceAlpha = 0;
            }
          }
          _schedulePersist();
          return action;
        },
        onError: (err) => {
          console.error('[redo] executor failed:', err);
        },
      });
    };
    validateAndEnqueue();
  },


  /** 从 IndexedDB 加载栈并校验节点 ID。返回 { valid, undoStack, redoStack, missing? } */
  loadFromIndexedDB: async (currentNodes) => {
    const data = await loadStacks();
    if (!data) return { valid: true, undoStack: [], redoStack: [] };
    // 直接加载栈，不做节点 ID 校验。
    // 执行时校验方案（见 summary.md）将在 undo/redo 时按需检查并弹窗。
    return { valid: true, undoStack: data.undoStack, redoStack: data.redoStack };
  },

  /** 强制恢复栈（校验失败后用户确认使用） */
  restoreStacks: (undoStack, redoStack) => set({ undoStack, redoStack }),

  /** 清空整个 undo/redo 栈（不可逆操作） */
  clearAllStacks: () => {
    set({ undoStack: [], redoStack: [], _suppressValidation: false });
    saveStacks([], []);
  },

  /** 仅清空 undo 栈 */
  clearUndoStack: () => {
    set({ undoStack: [] });
    const { redoStack } = get();
    saveStacks([], redoStack);
  },

  /** 仅清空 redo 栈 */
  clearRedoStack: () => {
    set({ redoStack: [] });
    const { undoStack } = get();
    saveStacks(undoStack, []);
  },

  /** 立即保存 viewport（用于 beforeunload） */
  saveViewportNow: () => {
    const { viewport } = useStore.getState();
    saveViewport(viewport);
  },

  /** 从 IndexedDB 加载并恢复 viewport */
  loadViewportFromDB: async () => {
    const data = await loadViewport();
    if (Number.isFinite(data?.x) && Number.isFinite(data?.y) && Number.isFinite(data?.zoom)) {
      return data;
    }
    if (data) await clearViewport();
    return null;
  },

  /** 从 IndexedDB 加载并恢复当前 projection */
  loadProjectionFromDB: async () => {
    const [projData, convergedData] = await Promise.all([
      loadProjection(),
      loadProjectionConverged(),
    ]);
    const patch = {};
    if (projData && typeof projData === 'string') {
      patch.currentProjectionId = projData;
    }
    if (convergedData && typeof convergedData === 'object') {
      patch.projectionConverged = convergedData;
    }
    if (Object.keys(patch).length > 0) set(patch);
    return patch.currentProjectionId ?? null;
  },

  /** 从 IndexedDB 加载 per-projection viewport map */
  loadViewportMapFromDB: async () => {
    const data = await loadViewportMap();
    if (data && typeof data === 'object') {
      set({ viewportMap: data });
      return data;
    }
    return null;
  },

  /** MRU：把 projection id 移到最前、去重、限长，并持久化。switchProjection 时调用。 */
  _touchProjectionMRU: (id) => {
    if (!id) return;
    const next = [id, ...(get().projectionMRU || []).filter(x => x !== id)].slice(0, 50);
    set({ projectionMRU: next });
    saveProjectionMRU(next);
  },

  /** 从 IndexedDB 加载 projection MRU 顺序 */
  loadProjectionMRUFromDB: async () => {
    const data = await loadProjectionMRU();
    if (Array.isArray(data)) {
      set({ projectionMRU: data });
      return data;
    }
    return null;
  },

  /** 从 IndexedDB 加载 showTrash 状态 */
  loadShowTrashFromDB: async () => {
    const data = await loadShowTrash();
    if (data === true) {
      set({ showTrash: true });
      return true;
    }
    return false;
  },

  /** 从 IndexedDB 加载 UI settings，与应用层默认值合并（只覆盖已保存的字段） */
  loadSettingsFromDB: async () => {
    const data = await loadSettings();
    if (data && typeof data === 'object') {
      set((state) => ({
        settings: { ...state.settings, ...data },
      }));
      return data;
    }
    return null;
  },

  /** 进入Focus前调用：保存alpha+viewport+全量节点坐标到store并持久化到IndexedDB */
  savePreFocusSnapshot: (alpha, viewport, nodeCoords) => {
    const snapshot = { alpha, viewport, nodeCoords };
    set({ _preFocusSnapshot: snapshot });
    // 异步持久化，不阻塞enterFocus
    savePreFocusSnapshot(snapshot);
  },

  /** 从 IndexedDB 加载 preFocusSnapshot（初始化时调用） */
  loadPreFocusSnapshotFromDB: async () => {
    const data = await loadPreFocusSnapshot();
    if (data && typeof data.alpha === 'number' && data.viewport && Array.isArray(data.nodeCoords)) {
      set({ _preFocusSnapshot: data });
      return data;
    }
    return null;
  },
}));

// State Action 是 layout 后续行为的唯一真理。
// executor 在 onSuccess 完成状态迁移后调用此 invoker，store 决定当前 track 的布局行为。
registerActionLayoutInvoker((action) => useStore.getState().invokeActionLayout(action));
