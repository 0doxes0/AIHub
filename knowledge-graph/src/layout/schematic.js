// src/layout/schematic.js
// 纯函数布局引擎：输入 (nodes, edges, family, params)，输出 [{id, x, y}]
// 不涉及 DOM、Worker、异步操作

import * as d3 from 'd3';

const DEFAULT_PARAMS = {
  direction: 'LR',
  spacing: 80,
  algo: 'tree',
  relTypeMapping: {},
  satelliteSpacing: 120,
  satelliteDirection: 'radial',
};

/**
 * 入口：根据 family 分派到具体布局算法
 * @param {Array} nodes  - [{id, x, y, ...}]
 * @param {Array} edges  - [{sourceId, targetId, type, ...}]
 * @param {string} family - 'hierarchy'
 * @param {Object} params - { direction, spacing, algo, relTypeMapping, satelliteSpacing, satelliteDirection }
 * @returns {Array<{id, x, y}>}
 */
export function computeLayout(nodes, edges, family, params = {}) {
  if (!family || nodes.length === 0) return [];
  const p = { ...DEFAULT_PARAMS, ...params };
  switch (family) {
    case 'hierarchy': return hierarchyLayout(nodes, edges, p);
    default: return [];
  }
}

// ─── 语义分类辅助 ─────────────────────────────────────────────────────────────

/** 判断 relTypeMapping 语义是否为卫星关系 */
function isSatelliteSemantic(semantic) {
  return semantic === 'satellite' || semantic === 'satellite-reverse';
}

/** 判断 relTypeMapping 语义是否参与主树布局 */
function isTreeSemantic(semantic) {
  return semantic === 'parent-child' || semantic === 'reverse';
}

// ─── hierarchy 布局 ─────────────────────────────────────────────────────────

function hierarchyLayout(nodes, edges, params) {
  const { direction, spacing, algo, relTypeMapping, satelliteSpacing, satelliteDirection } = params;
  const nodeMap = Object.fromEntries(nodes.map(n => [n.id, n]));

  // ── Pass 1: 识别卫星关系，收集卫星节点 ID ──
  // 卫星节点不参与主树 stratify，在主树布局完成后围绕母节点定位。
  // Best-effort：同一 child 只取第一个 satellite parent（后续重复忽略）。
  const satelliteMap = {};   // parentId → [childId, ...]
  const satelliteNodeIds = new Set();

  for (const e of edges) {
    if (e.sourceId === e.targetId) continue;
    const semantic = relTypeMapping?.[e.type] ?? 'ignore';
    if (!isSatelliteSemantic(semantic)) continue;

    let parentId, childId;
    if (semantic === 'satellite-reverse') {
      // reverse: target 是母节点，source 是卫星
      parentId = e.targetId;
      childId = e.sourceId;
    } else {
      // normal: source 是母节点，target 是卫星
      parentId = e.sourceId;
      childId = e.targetId;
    }

    // Best-effort: 每个卫星节点只允许一个母节点
    if (satelliteNodeIds.has(childId)) continue;
    // 卫星节点不能作为其他卫星的母节点（嵌套卫星非法）
    if (satelliteNodeIds.has(parentId)) continue;
    // 如果 childId 已经作为某个卫星的 parent 存在，跳过
    if (satelliteMap[childId]) continue;

    if (!satelliteMap[parentId]) satelliteMap[parentId] = [];
    satelliteMap[parentId].push(childId);
    satelliteNodeIds.add(childId);
  }

  // ── Pass 2: 构建主树 parentMap（排除卫星节点）──
  const parentMap = {};  // childId → parentId
  const targetIds = new Set();
  for (const e of edges) {
    if (e.sourceId === e.targetId) continue;
    const semantic = relTypeMapping?.[e.type] ?? 'ignore';
    if (semantic === 'ignore' || semantic === 'render_only') continue;
    if (isSatelliteSemantic(semantic)) continue;

    let parentId, childId;
    if (semantic === 'reverse') {
      parentId = e.targetId;
      childId = e.sourceId;
    } else {
      parentId = e.sourceId;
      childId = e.targetId;
    }
    // 卫星节点不参与主树
    if (satelliteNodeIds.has(childId)) continue;
    if (parentMap[childId] === undefined) {
      parentMap[childId] = parentId;
    }
    targetIds.add(childId);
  }

  // ── 检测环：DFS 找后向边 ──
  const visiting = new Set();
  const visited = new Set();
  function detectCycle(nodeId) {
    if (visited.has(nodeId)) return false;
    if (visiting.has(nodeId)) return true;
    visiting.add(nodeId);
    const children = Object.entries(parentMap)
      .filter(([, p]) => p === nodeId)
      .map(([c]) => c);
    for (const c of children) {
      if (detectCycle(c)) {
        delete parentMap[c];
      }
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
    return false;
  }
  const allChildIds = new Set(Object.keys(parentMap));
  const allIds = new Set([...Object.keys(parentMap), ...Object.values(parentMap)]);
  for (const id of allIds) {
    if (!allChildIds.has(id)) detectCycle(id);
  }

  // ── 查找所有根节点（没有 parent 的节点，排除卫星）──
  const rootIds = nodes
    .filter(n => !parentMap[n.id] && !targetIds.has(n.id) && !satelliteNodeIds.has(n.id))
    .map(n => n.id);

  if (rootIds.length === 0 && nodes.length > 0) {
    // 全是卫星或全环：取第一个非卫星节点当根
    const nonSatellite = nodes.find(n => !satelliteNodeIds.has(n.id));
    if (nonSatellite) rootIds.push(nonSatellite.id);
  }

  // ── 收集所有可达节点（排除游离节点和卫星）──
  const reachable = new Set();
  function collect(nodeId) {
    if (reachable.has(nodeId)) return;
    reachable.add(nodeId);
    const children = Object.entries(parentMap)
      .filter(([, p]) => p === nodeId)
      .map(([c]) => c);
    for (const c of children) collect(c);
  }
  for (const rid of rootIds) collect(rid);

  // 游离节点：没有 parent 也没有 children，且不是卫星
  const isolatedIds = nodes
    .filter(n => !reachable.has(n.id) && !satelliteNodeIds.has(n.id))
    .map(n => n.id);

  // ── 为 d3.stratify 准备数据 ──
  const stratifyData = nodes
    .filter(n => reachable.has(n.id))
    .map(n => ({
      id: n.id,
      parentId: parentMap[n.id] || null,
    }));

  let results = [];

  if (stratifyData.length === 0) {
    // 全是游离节点或卫星，主树无内容
    results = nodes
      .filter(n => !satelliteNodeIds.has(n.id))
      .map(n => ({ id: n.id, x: n.x ?? 0, y: n.y ?? 0 }));
  } else {
    // 如果只有一个根，直接 stratify；否则用合成根
    let root;
    if (rootIds.length === 1) {
      root = d3.stratify()
        .id(d => d.id)
        .parentId(d => d.parentId)(stratifyData);
    } else {
      stratifyData.unshift({ id: '__root__', parentId: null });
      for (const rid of rootIds) {
        stratifyData.push({ id: `__${rid}__`, parentId: '__root__' });
        const node = stratifyData.find(d => d.id === rid);
        if (node) node.parentId = `__${rid}__`;
      }
      root = d3.stratify()
        .id(d => d.id)
        .parentId(d => d.parentId)(stratifyData);
    }

    // 按 NodeLayout.order 排序同级节点（null 排在有显式 order 的之后，null 之间保持原序）
    root.sort((a, b) => {
      const oa = nodeMap[a.data.id]?.order;
      const ob = nodeMap[b.data.id]?.order;
      if (oa != null && ob != null) return oa - ob;
      if (oa != null) return -1;
      if (ob != null) return 1;
      return 0;
    });

    // 运行布局算法
    const layoutFn = algo === 'cluster' ? d3.cluster() : d3.tree();
    layoutFn.nodeSize([spacing * 3, spacing * 4]);
    layoutFn(root);

    // 坐标变换
    const allPositions = [];
    root.each(d => {
      if (d.data.id === '__root__' || d.data.id.startsWith('__') && d.data.id.endsWith('__')) return;
      allPositions.push({ id: d.data.id, dx: d.x, dy: d.y, node: d });
    });

    const xMin = Math.min(...allPositions.map(p => p.dx));
    const xMax = Math.max(...allPositions.map(p => p.dx));

    results = allPositions.map(p => {
      let x, y;
      switch (direction) {
        case 'TB': x = p.dx; y = p.dy; break;
        case 'BT': x = p.dx; y = -p.dy; break;
        case 'LR': x = p.dy; y = p.dx; break;
        case 'RL': x = -p.dy; y = p.dx; break;
        case 'radial': {
          const range = xMax - xMin || 1;
          const angle = ((p.dx - xMin) / (range + spacing * 6)) * 2 * Math.PI - Math.PI / 2;
          const r = p.dy;
          x = r * Math.cos(angle);
          y = r * Math.sin(angle);
          break;
        }
        default: x = p.dx; y = p.dy;
      }
      return { id: p.id, x, y };
    });
  }

  // 游离节点放在原点
  for (const id of isolatedIds) {
    results.push({ id, x: 0, y: 0 });
  }

  // ── 卫星定位：围绕母节点排列 ──
  // 在主树坐标确定后，对每个有卫星的母节点计算卫星偏移。
  // 方向由 satelliteDirection 决定，默认 radial（12 点钟起始，顺时针）。
  // 线性方向按插入顺序（order）排列。
  const satDir = satelliteDirection || 'radial';
  const satSpacing = satelliteSpacing || 120;
  const posMap = Object.fromEntries(results.map(p => [p.id, p]));

  for (const [parentId, children] of Object.entries(satelliteMap)) {
    const parentPos = posMap[parentId];
    if (!parentPos) {
      // 母节点不在布局结果中（可能是游离节点或不存在）——卫星放原点
      for (const childId of children) {
        results.push({ id: childId, x: 0, y: 0 });
      }
      continue;
    }

    // 按 NodeLayout.order 排序卫星（null 排后，保持原序）
    children.sort((a, b) => {
      const oa = nodeMap[a]?.order;
      const ob = nodeMap[b]?.order;
      if (oa != null && ob != null) return oa - ob;
      if (oa != null) return -1;
      if (ob != null) return 1;
      return 0;
    });

    const count = children.length;
    children.forEach((childId, index) => {
      let offsetX = 0, offsetY = 0;

      switch (satDir) {
        case 'radial': {
          // 12 点钟起始（-π/2），顺时针均分
          const angle = -Math.PI / 2 + (2 * Math.PI * index) / count;
          offsetX = satSpacing * Math.cos(angle);
          offsetY = satSpacing * Math.sin(angle);
          break;
        }
        case 'LR': {
          // 母节点右侧，垂直均分
          const totalHeight = (count - 1) * satSpacing;
          offsetX = satSpacing;
          offsetY = -totalHeight / 2 + index * satSpacing;
          break;
        }
        case 'RL': {
          // 母节点左侧，垂直均分
          const totalHeight = (count - 1) * satSpacing;
          offsetX = -satSpacing;
          offsetY = -totalHeight / 2 + index * satSpacing;
          break;
        }
        case 'TB': {
          // 母节点下方，水平均分
          const totalWidth = (count - 1) * satSpacing;
          offsetX = -totalWidth / 2 + index * satSpacing;
          offsetY = satSpacing;
          break;
        }
        case 'BT': {
          // 母节点上方，水平均分
          const totalWidth = (count - 1) * satSpacing;
          offsetX = -totalWidth / 2 + index * satSpacing;
          offsetY = -satSpacing;
          break;
        }
        default: {
          // fallback: radial
          const angle = -Math.PI / 2 + (2 * Math.PI * index) / count;
          offsetX = satSpacing * Math.cos(angle);
          offsetY = satSpacing * Math.sin(angle);
        }
      }

      results.push({ id: childId, x: parentPos.x + offsetX, y: parentPos.y + offsetY });
    });
  }

  return results;
}

// ─── hierarchy 交互辅助（供 App.jsx 拖动 reparent 使用）─────────────────────

/**
 * 构建 parent→children 映射，复用 hierarchyLayout 的 relTypeMapping 语义。
 * 卫星边不参与主树映射（卫星不可被 reparent）。
 * @param {Array} edges
 * @param {Object} relTypeMapping
 * @returns {{ childrenMap: Object<string, string[]>, parentOf: Object<string, string> }}
 */
function buildHierarchyMaps(edges, relTypeMapping) {
  const childrenMap = {};  // parentId → [childId, ...]
  const parentOf = {};     // childId → parentId
  for (const e of edges) {
    if (e.sourceId === e.targetId) continue;
    const semantic = relTypeMapping?.[e.type] ?? 'ignore';
    if (semantic === 'ignore' || semantic === 'render_only') continue;
    // 卫星边不参与主树 reparent 逻辑
    if (isSatelliteSemantic(semantic)) continue;
    let parentId, childId;
    if (semantic === 'reverse') {
      parentId = e.targetId;
      childId = e.sourceId;
    } else {
      parentId = e.sourceId;
      childId = e.targetId;
    }
    // 与 hierarchyLayout 一致：每个 child 只取第一个 parent
    if (parentOf[childId] !== undefined) continue;
    parentOf[childId] = parentId;
    if (!childrenMap[parentId]) childrenMap[parentId] = [];
    childrenMap[parentId].push(childId);
  }
  return { childrenMap, parentOf };
}

/**
 * 计算以 nodeId 为根的子树所有节点 ID（含自身）。
 * 不包含卫星子节点（卫星不属于主树子树）。
 * @param {string} nodeId
 * @param {Array} edges - [{sourceId, targetId, type, ...}]
 * @param {Object} relTypeMapping
 * @returns {Set<string>}
 */
export function getSubtreeIds(nodeId, edges, relTypeMapping) {
  const { childrenMap } = buildHierarchyMaps(edges, relTypeMapping);
  const subtree = new Set();
  const queue = [nodeId];
  while (queue.length > 0) {
    const id = queue.shift();
    if (subtree.has(id)) continue;
    subtree.add(id);
    for (const c of (childrenMap[id] ?? [])) {
      if (!subtree.has(c)) queue.push(c);
    }
  }
  return subtree;
}

/**
 * 找到 nodeId 的 parent 边（hierarchy 语义下）。
 * 卫星边不视为 parent 边。
 * 返回边对象或 null（根节点无 parent 边）。
 * @param {string} nodeId
 * @param {Array} edges
 * @param {Object} relTypeMapping
 * @returns {Object|null} 边对象 {id, sourceId, targetId, type, ...}
 */
export function getParentEdge(nodeId, edges, relTypeMapping) {
  for (const e of edges) {
    if (e.sourceId === e.targetId) continue;
    const semantic = relTypeMapping?.[e.type] ?? 'ignore';
    if (semantic === 'ignore' || semantic === 'render_only') continue;
    if (isSatelliteSemantic(semantic)) continue;
    const childId = semantic === 'reverse' ? e.sourceId : e.targetId;
    if (childId === nodeId) return e;
  }
  return null;
}

/**
 * 找到 nodeId 的卫星 parent 边（satellite 语义下）。
 * 返回边对象或 null（该节点不是卫星）。
 * @param {string} nodeId
 * @param {Array} edges
 * @param {Object} relTypeMapping
 * @returns {Object|null} 边对象 {id, sourceId, targetId, type, ...}
 */
export function getSatelliteParentEdge(nodeId, edges, relTypeMapping) {
  for (const e of edges) {
    if (e.sourceId === e.targetId) continue;
    const semantic = relTypeMapping?.[e.type] ?? 'ignore';
    if (!isSatelliteSemantic(semantic)) continue;
    const childId = semantic === 'satellite-reverse' ? e.sourceId : e.targetId;
    if (childId === nodeId) return e;
  }
  return null;
}

/**
 * 检查给定 edges + relTypeMapping 下是否存在布局约束违规。
 * 供 UI 层在用户修改映射表、创建连接、编辑边类型时调用。
 *
 * 违规类型：
 * 1. 卫星节点同时有主树布局连接（parent-child/reverse）
 * 2. 同一节点被多个母节点声明为卫星
 * 3. 卫星节点作为其他卫星的母节点（嵌套）
 * 4. 有子节点的节点被声明为卫星（子节点将脱离主树）
 * 5. 同一节点被多个 parent-child 边声明为 child（多 parent）
 *
 * @param {Array} edges
 * @param {Object} relTypeMapping
 * @param {Function} [nameResolver] - (nodeId) => string，用于在警告中显示节点名
 * @returns {string[]} 违规描述列表（空数组 = 无违规）
 */
export function validateSatelliteConstraints(edges, relTypeMapping, nameResolver) {
  const warnings = [];
  const name = (id) => (nameResolver ? (nameResolver(id) || id) : id);
  const satelliteParents = {};  // childId → [parentId, ...]
  const satelliteNodeIds = new Set();
  const satelliteAsParent = new Set();
  const treeParents = {};  // childId → [parentId, ...]（主树 parent-child）

  // 收集卫星关系 + 主树 parent 关系
  for (const e of edges) {
    if (e.sourceId === e.targetId) continue;
    const semantic = relTypeMapping?.[e.type] ?? 'ignore';

    if (isSatelliteSemantic(semantic)) {
      let parentId, childId;
      if (semantic === 'satellite-reverse') {
        parentId = e.targetId;
        childId = e.sourceId;
      } else {
        parentId = e.sourceId;
        childId = e.targetId;
      }
      if (!satelliteParents[childId]) satelliteParents[childId] = [];
      satelliteParents[childId].push(parentId);
      satelliteNodeIds.add(childId);
    } else if (isTreeSemantic(semantic)) {
      let parentId, childId;
      if (semantic === 'reverse') {
        parentId = e.targetId;
        childId = e.sourceId;
      } else {
        parentId = e.sourceId;
        childId = e.targetId;
      }
      if (!treeParents[childId]) treeParents[childId] = [];
      treeParents[childId].push(parentId);
    }
  }

  // 收集主树中每个节点的 children（用于检测违规 4）
  const treeChildrenOf = {};  // parentId → [childId, ...]
  for (const [childId, parents] of Object.entries(treeParents)) {
    for (const parentId of parents) {
      if (!treeChildrenOf[parentId]) treeChildrenOf[parentId] = [];
      treeChildrenOf[parentId].push(childId);
    }
  }

  // 检查违规 5：多 parent（同一 child 被多条 parent-child 边指向）
  for (const [childId, parents] of Object.entries(treeParents)) {
    if (parents.length > 1) {
      const parentNames = parents.map(p => `「${name(p)}」`).join('、');
      warnings.push(`「${name(childId)}」有多个 parent（${parentNames}），hierarchy 仅第一个生效`);
    }
  }

  // 检查违规 2：多卫星母节点
  for (const [childId, parents] of Object.entries(satelliteParents)) {
    if (parents.length > 1) {
      const parentNames = parents.map(p => `「${name(p)}」`).join('、');
      warnings.push(`「${name(childId)}」被多个母节点声明为卫星（${parentNames}），仅第一个生效`);
    }
  }

  // 检查违规 1：卫星节点有主树连接
  for (const childId of satelliteNodeIds) {
    if (treeParents[childId] && treeParents[childId].length > 0) {
      warnings.push(`「${name(childId)}」既是卫星又有主树布局连接（主树连接将被忽略）`);
    }
  }

  // 检查违规 3：嵌套卫星（卫星作为母节点）
  for (const e of edges) {
    if (e.sourceId === e.targetId) continue;
    const semantic = relTypeMapping?.[e.type] ?? 'ignore';
    if (!isSatelliteSemantic(semantic)) continue;

    let parentId;
    if (semantic === 'satellite-reverse') {
      parentId = e.targetId;
    } else {
      parentId = e.sourceId;
    }
    if (satelliteNodeIds.has(parentId)) {
      satelliteAsParent.add(parentId);
    }
  }
  for (const nodeId of satelliteAsParent) {
    warnings.push(`「${name(nodeId)}」是卫星但同时作为其他卫星的母节点（嵌套卫星将被忽略）`);
  }

  // 检查违规 4：有子节点的节点被声明为卫星（子节点将脱离主树成为新根）
  for (const childId of satelliteNodeIds) {
    const children = treeChildrenOf[childId];
    if (children && children.length > 0) {
      const childNames = children.map(c => `「${name(c)}」`).join('、');
      warnings.push(`「${name(childId)}」有子节点（${childNames}）但被声明为卫星，子节点将脱离主树`);
    }
  }

  return warnings;
}

// ─── 同级节点查询（供 Sidebar 排序 UI 使用）─────────────────────────────────

/**
 * 获取 nodeId 的同级节点组（sibling group）。
 * 统一处理三种情况：
 *   - 卫星节点 → 同母节点的所有卫星
 *   - 主树节点 → 同 parent 的所有 children
 *   - 根节点   → 所有根节点互为 sibling
 *
 * @param {string} nodeId
 * @param {Array} edges - [{sourceId, targetId, type, ...}]
 * @param {Object} relTypeMapping
 * @param {Array} nodes - [{id, name, order, ...}]（用于返回名称和 order）
 * @returns {{ parentId: string|null, kind: 'tree'|'satellite'|'root', siblings: Array<{id, name, order}> }}
 *   siblings 按 order 排序（null 排后，保持原序）。
 *   如果 nodeId 不在任何关系中，返回空 siblings。
 */
export function getSiblingGroup(nodeId, edges, relTypeMapping, nodes) {
  const nodeMap = Object.fromEntries(nodes.map(n => [n.id, n]));

  // ── 检查是否为卫星 ──
  const satEdge = getSatelliteParentEdge(nodeId, edges, relTypeMapping);
  if (satEdge) {
    const semantic = relTypeMapping?.[satEdge.type] ?? 'ignore';
    const motherId = semantic === 'satellite-reverse' ? satEdge.targetId : satEdge.sourceId;
    // 收集同母所有卫星
    const siblings = [];
    for (const e of edges) {
      if (e.sourceId === e.targetId) continue;
      const s = relTypeMapping?.[e.type] ?? 'ignore';
      if (!isSatelliteSemantic(s)) continue;
      const mId = s === 'satellite-reverse' ? e.targetId : e.sourceId;
      if (mId !== motherId) continue;
      const childId = s === 'satellite-reverse' ? e.sourceId : e.targetId;
      const n = nodeMap[childId];
      if (n) siblings.push({ id: childId, name: n.name ?? '', order: n.order ?? null });
    }
    sortSiblings(siblings);
    return { parentId: motherId, kind: 'satellite', siblings };
  }

  // ── 主树：找 parent ──
  const { childrenMap, parentOf } = buildHierarchyMaps(edges, relTypeMapping);
  const parentId = parentOf[nodeId] ?? null;

  if (parentId !== null) {
    // 有 parent：siblings = 同 parent 的所有 children
    const childIds = childrenMap[parentId] ?? [];
    const siblings = childIds.map(id => {
      const n = nodeMap[id];
      return { id, name: n?.name ?? '', order: n?.order ?? null };
    });
    sortSiblings(siblings);
    return { parentId, kind: 'tree', siblings };
  }

  // ── 根节点：siblings = 所有根 ──
  // 根 = 不在 parentOf 中、不是卫星、且被 childrenMap 引用或自身有 children 的节点
  // 更简单：所有没有 parent 且不是卫星的节点
  const satelliteIds = new Set();
  for (const e of edges) {
    if (e.sourceId === e.targetId) continue;
    const s = relTypeMapping?.[e.type] ?? 'ignore';
    if (!isSatelliteSemantic(s)) continue;
    satelliteIds.add(s === 'satellite-reverse' ? e.sourceId : e.targetId);
  }
  const rootSiblings = [];
  for (const n of nodes) {
    if (parentOf[n.id] !== undefined) continue;  // 有 parent，不是根
    if (satelliteIds.has(n.id)) continue;         // 是卫星，不是根
    // 只包含参与主树的节点（有 children 或被 childrenMap 引用）
    // 游离节点（无 parent 无 children）也视为根级 sibling
    rootSiblings.push({ id: n.id, name: n.name ?? '', order: n.order ?? null });
  }
  sortSiblings(rootSiblings);
  return { parentId: null, kind: 'root', siblings: rootSiblings };
}

/** 内部：按 order 排序 sibling 数组（null 排后，保持原序） */
function sortSiblings(siblings) {
  siblings.sort((a, b) => {
    if (a.order != null && b.order != null) return a.order - b.order;
    if (a.order != null) return -1;
    if (b.order != null) return 1;
    return 0;
  });
}
