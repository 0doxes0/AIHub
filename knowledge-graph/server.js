const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
require('dotenv').config();
const { driver, verifyConnection } = require('./db');
const {
  createBackup, saveBackupToFile, listBackups, readBackup, deleteBackup, restoreBackup,
  rotateBackups,
} = require('./backup');

const app = express();
app.use(cors());
// 全量布局 snapshot 会随节点数量增长；必须显式覆盖 Express 默认的 100kb JSON body limit。
app.use(express.json({ limit: '2mb' }));

// ─── Projection settings inheritance ───────────────────────────────────────
// Projection.layout_type is deliberately excluded from this data. It is an
// immutable projection identity, not an inherited configuration value.
const GLOBAL_PROJECTION_SETTINGS_ID = 'global';
const DEFAULT_PROJECTION_SETTINGS_BASE = Object.freeze({
  chargeStrength: -3000,
  linkDistance: 350,
  centerStrength: 0.01,
  alphaDecay: 0.008,
  convergenceAlpha: 0.01,
  nodeLodZoom: 1,
  // 常态化 LOD2 摘要舱：开启后 LOD2 节点的摘要舱常驻显示，无需 hover。
  constantLod2Summary: false,
  arrowSize: 1,
  edgeWeight: 1.2,
  chevronDensity: 1,
  edgeAlpha: 0.055,
  edgeAnimate: false,
  edgeAnimSpeed: 0.4,
  edgeStyle: 'solid',
  showEdgeLabel: false,
  edgeLabelOpacity: 1,
  showEdgeArrows: false,
  centerArrow: false,
  direction: 'LR',
  spacing: 80,
  algo: 'tree',
  relTypeMapping: {},
  satelliteSpacing: 120,
  satelliteDirection: 'radial',
  satelliteWeight: 0.3,
  defaultConnectionType: 'RELATES',
  selectivity: 1,
  bias: 0.3,
  multiplier: 0.7,
  defaultMobility: 'adaptive',
  defaultRefStrength: 0.3,
});
const PROJECTION_SETTINGS_KEYS = new Set(Object.keys(DEFAULT_PROJECTION_SETTINGS_BASE));

// layout_family 是 schematic projection 的不可变身份（与 layout_type 同级），
// 创建时指定，不进入 settings 继承链。
// 此白名单即布局引擎（src/layout/schematic.js）已实现的布局族。
const KNOWN_LAYOUT_FAMILIES = Object.freeze(['hierarchy']);

function parseSettingsJson(value, fallback = {}) {
  if (!value) return { ...fallback };
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { ...fallback };
  } catch (_) {
    return { ...fallback };
  }
}

function assertProjectionSettingsKey(path) {
  return typeof path === 'string' && PROJECTION_SETTINGS_KEYS.has(path);
}

function projectionRecordToConfig(record) {
  return {
    id: record.get('id'),
    name: record.get('name'),
    // description 不一定被所有查询 RETURN；同 archived 的安全取值模式。
    description: record.keys.includes('description') ? (record.get('description') ?? '') : '',
    createdAt: record.get('createdAt'),
    layout_type: record.get('layout_type') ?? 'manual',
    layout_family: record.get('layout_family') ?? null,
    // archived 不一定被所有返回 projection 的查询 RETURN（如 POST 创建就不返回它）；
    // Neo4j record.get() 对 RETURN 子句里缺失的 key 会抛错，故先查 keys，缺失即视为未归档。
    archived: record.keys.includes('archived') ? (record.get('archived') ?? false) : false,
    settings_parent_id: record.get('settings_parent_id') ?? GLOBAL_PROJECTION_SETTINGS_ID,
    settings_overrides: parseSettingsJson(record.get('settings_overrides')),
  };
}

async function readGlobalProjectionSettings(session) {
  const result = await session.run(
    `MATCH (c:GraphConfig {id: $id})
     RETURN c.projection_settings_base AS settings`,
    { id: GLOBAL_PROJECTION_SETTINGS_ID }
  );
  if (result.records.length === 0) return { ...DEFAULT_PROJECTION_SETTINGS_BASE };
  return { ...DEFAULT_PROJECTION_SETTINGS_BASE, ...parseSettingsJson(result.records[0].get('settings')) };
}

async function readProjectionSettingsGraph(session) {
  const result = await session.run(
    `MATCH (p:Projection)
      RETURN p.id AS id, p.name AS name, p.description AS description, p.createdAt AS createdAt, p.layout_type AS layout_type,
             p.layout_family AS layout_family,
             p.settings_parent_id AS settings_parent_id, p.settings_overrides AS settings_overrides`
  );
  return new Map(result.records.map(record => {
    const projection = projectionRecordToConfig(record);
    return [projection.id, projection];
  }));
}

function resolveProjectionSettings(projectionId, globalBase, projections) {
  const target = projections.get(projectionId);
  if (!target) throw new Error('projection not found');

  const lineage = [];
  const seen = new Set();
  let current = target;
  while (current) {
    if (seen.has(current.id)) throw new Error('settings inheritance cycle detected');
    seen.add(current.id);
    lineage.unshift(current);
    const parentId = current.settings_parent_id ?? GLOBAL_PROJECTION_SETTINGS_ID;
    if (parentId === GLOBAL_PROJECTION_SETTINGS_ID) break;
    current = projections.get(parentId);
    if (!current) throw new Error(`settings parent not found: ${parentId}`);
  }

  const resolved = { ...globalBase };
  const provenance = Object.fromEntries(Object.keys(globalBase).map(key => [key, {
    kind: 'global', id: GLOBAL_PROJECTION_SETTINGS_ID, name: 'Global',
  }]));
  const chain = [{ kind: 'global', id: GLOBAL_PROJECTION_SETTINGS_ID, name: 'Global' }];

  lineage.forEach(projection => {
    chain.push({ kind: 'projection', id: projection.id, name: projection.name });
    Object.entries(projection.settings_overrides).forEach(([key, value]) => {
      if (!PROJECTION_SETTINGS_KEYS.has(key)) return;
      resolved[key] = value;
      provenance[key] = { kind: 'projection', id: projection.id, name: projection.name };
    });
  });

  return { target, resolved, provenance, chain };
}

async function getProjectionSettingsPayload(session, projectionId) {
  // Neo4j sessions permit only one direct query at a time. These reads are
  // deliberately sequential even though they are logically independent.
  const globalBase = await readGlobalProjectionSettings(session);
  const projections = await readProjectionSettingsGraph(session);
  const { target, resolved, provenance, chain } = resolveProjectionSettings(projectionId, globalBase, projections);
  const parentId = target.settings_parent_id ?? GLOBAL_PROJECTION_SETTINGS_ID;
  const parent = parentId === GLOBAL_PROJECTION_SETTINGS_ID
    ? { kind: 'global', id: GLOBAL_PROJECTION_SETTINGS_ID, name: 'Global' }
    : (() => {
      const found = projections.get(parentId);
      return { kind: 'projection', id: found.id, name: found.name };
    })();
  return {
    projection: { id: target.id, name: target.name, description: target.description ?? '', layout_type: target.layout_type, layout_family: target.layout_family ?? null },
    parent,
    localOverrides: target.settings_overrides,
    resolved,
    chain,
    provenance,
  };
}

// ─── 备份锁：备份/恢复期间排队写操作 ──────────────────────────────────
const LOCK_TIMEOUT = 15000; // 15 秒超时
const backupLock = {
  locked: false,
  queue: [], // { req, res, next, timer }
};

function drainQueue() {
  const pending = backupLock.queue.splice(0);
  for (const entry of pending) {
    clearTimeout(entry.timer);
    entry.next(); // 放行请求，继续执行原路由
  }
}

function lockBackup() {
  backupLock.locked = true;
}

function unlockBackup() {
  backupLock.locked = false;
  drainQueue();
}

// 中间件：写操作在备份期间排队等待
app.use((req, res, next) => {
  const isWrite = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method);
  if (!isWrite || !backupLock.locked) return next();
  // 排队等待
  const timer = setTimeout(() => {
    // 超时：从队列中移除自己并返回 503
    const idx = backupLock.queue.findIndex(e => e.timer === timer);
    if (idx !== -1) backupLock.queue.splice(idx, 1);
    res.status(503).json({ error: '备份/恢复进行中，请稍后再试' });
  }, LOCK_TIMEOUT);
  backupLock.queue.push({ req, res, next, timer });
});

// mobility 字段语义（重要，容易误解）：
//   'fixed'     = 力学锁定位置（其他节点绕它排布），但用户 Alt+拖拽 仍然可以拖动。
//                 名称 "fixed" 指的是在力学模拟中的行为，不是 "用户不能拖"。
//   'adaptive'  = 力学中自由移动，用户可拖。默认值。
//   'preference' = 受 refx/refy 软引力影响，用户可拖。
//
// 创建节点（同时创建NodeLayout并关联到default Projection）
// 支持可选id/layoutId：redo时传入旧ID保持ID不变，正常创建时不传则自动生成
app.post('/nodes', async (req, res) => {
  const { id, layoutId: reqLayoutId, name, type, summary, summaryHtml, concept, detail, tags, x, y, mobility, weight, refx, refy, refStrength, projectionId: reqProjectionId, createdAt: reqCreatedAt, firstProjectionId: reqFirstProjectionId, deletedAt: reqDeletedAt, lastDeletedProjectionId: reqLastDeletedProjectionId } = req.body;
  const session = driver.session();
  try {
    const nodeId = id || crypto.randomUUID();
    const targetProjection = reqProjectionId || 'default';

    // ── Trash 恢复 ──
    // 当 projectionId='trash' 时，只重建 Node 本身，不创建 NodeLayout。
    // 原因：Trash 的定义就是"没有 NodeLayout 的节点"，如果创建了 NodeLayout，
    // 节点会从 Trash 消失（出现在某个 Projection 的画布上）。
    // 恢复时保留所有原始 metadata（createdAt, firstProjectionId, deletedAt, lastDeletedProjectionId）。
    if (targetProjection === 'trash') {
      const result = await session.run(
        `MERGE (n:Node {id: $nodeId})
         ON CREATE SET n.name = $name, n.type = $type, n.summary = $summary, n.summaryHtml = $summaryHtml,
                       n.concept = $concept, n.detail = $detail, n.tags = $tags,
                       n.createdAt = $createdAt, n.modifiedAt = datetime(),
                       n.firstProjectionId = $firstProjectionId,
                       n.deletedAt = $deletedAt, n.lastDeletedProjectionId = $lastDeletedProjectionId
         ON MATCH SET n.name = $name, n.type = $type, n.summary = $summary, n.summaryHtml = $summaryHtml,
                      n.concept = $concept, n.detail = $detail, n.tags = $tags,
                      n.modifiedAt = datetime(),
                      n.createdAt = $createdAt,
                      n.firstProjectionId = $firstProjectionId,
                      n.deletedAt = $deletedAt, n.lastDeletedProjectionId = $lastDeletedProjectionId
         RETURN n`,
        {
          nodeId,
          name: name ?? '', type: type ?? '', summary: summary ?? '', summaryHtml: summaryHtml ?? '',
          concept: concept ?? '', detail: detail ?? '', tags: tags ?? '',
          createdAt: reqCreatedAt || new Date().toISOString(),
          firstProjectionId: reqFirstProjectionId || 'default',
          deletedAt: reqDeletedAt || null,
          lastDeletedProjectionId: reqLastDeletedProjectionId || null,
        }
      );
      const node = result.records[0].get('n').properties;
      res.json({ id: node.id, name: node.name, type: node.type, summary: node.summary, summaryHtml: node.summaryHtml });
      return;
    }

    // ── 读取 projection 默认设置（defaultMobility / defaultRefStrength）──
    let projDefaultMobility = 'adaptive';
    let projDefaultRefStrength = 0.3;
    try {
      const { resolved } = await getProjectionSettingsPayload(session, targetProjection);
      projDefaultMobility = resolved.defaultMobility ?? 'adaptive';
      projDefaultRefStrength = resolved.defaultRefStrength ?? 0.3;
    } catch (_) {
      // projection 不存在或设置读取失败——使用硬编码默认值
    }

    const effectiveMobility = mobility ?? projDefaultMobility;
    const nodeX = x ?? 0;
    const nodeY = y ?? 0;
    // preference 节点：ref 自动设为初始位置（出生点即引力 home）
    const effectiveRefx = refx !== undefined ? refx : (effectiveMobility === 'preference' ? nodeX : null);
    const effectiveRefy = refy !== undefined ? refy : (effectiveMobility === 'preference' ? nodeY : null);
    const effectiveRefStrength = refStrength !== undefined ? refStrength : (effectiveMobility === 'preference' ? projDefaultRefStrength : null);

    const layoutId = reqLayoutId || crypto.randomUUID();
    const result = await session.run(
      `       MERGE (n:Node {id: $nodeId})
       ON CREATE SET n.name = $name, n.type = $type, n.summary = $summary, n.summaryHtml = $summaryHtml,
                     n.concept = $concept, n.detail = $detail, n.tags = $tags,
                     n.createdAt = datetime(), n.modifiedAt = datetime(),
                     n.firstProjectionId = $projectionId
       ON MATCH SET n.name = $name, n.type = $type, n.summary = $summary, n.summaryHtml = $summaryHtml,
                    n.concept = $concept, n.detail = $detail, n.tags = $tags,
                    n.modifiedAt = datetime(),
                    n.deletedAt = null, n.lastDeletedProjectionId = null
       CREATE (nl:NodeLayout {
          id: $layoutId, x: $x, y: $y,
          weight: $weight, mobility: $mobility,
          refx: $refx, refy: $refy, refStrength: $refStrength,
          order: null
        })
       CREATE (nl)-[:RENDERS]->(n)
       WITH n, nl
       MATCH (p:Projection {id: $projectionId})
       CREATE (nl)-[:APPEARS_IN]->(p)
       RETURN n, nl`,
      {
        nodeId, layoutId,
        name: name ?? '',
        type: type ?? '',
        summary: summary ?? '',
        summaryHtml: summaryHtml ?? '',
        concept: concept ?? '',
        detail: detail ?? '',
        tags: tags ?? '',
        x: nodeX,
        y: nodeY,
        mobility: effectiveMobility,
        weight: weight ?? 0.6,
        refx: effectiveRefx,
        refy: effectiveRefy,
        refStrength: effectiveRefStrength,
        projectionId: targetProjection,
      }
    );
    const node = result.records[0].get('n').properties;
    const layout = result.records[0].get('nl').properties;
    // 返回合并格式，和GET /api/nodes一致
    res.json({
      id: node.id,
      name: node.name,
      type: node.type,
      summary: node.summary,
      summaryHtml: node.summaryHtml,
      concept: node.concept,
      tags: node.tags,
      createdAt: node.createdAt,
      modifiedAt: node.modifiedAt,
      layoutId: layout.id,
      x: layout.x,
      y: layout.y,
      refx: layout.refx ?? null,
      refy: layout.refy ?? null,
      mobility: layout.mobility ?? 'adaptive',
      weight: layout.weight ?? 0.6,
    });
  } finally {
    await session.close();
  }
});

// 读取所有节点（不含detail字段，减少传输量），走NodeLayout->Node路径，合并返回布局和内容字段
app.get('/nodes', async (req, res) => {
  const { projectionId } = req.query;
  const session = driver.session();
  try {
    let result;
    if (projectionId === 'trash') {
      // ── Trash 查询 ──
      // Trash 不是一个真正的 Projection，而是"没有任何 NodeLayout 指向的节点"的集合。
      // 判断标准：不存在 (:NodeLayout)-[:RENDERS]->(n) 关系。
      // 因此 Trash 查询不走 NodeLayout 路径，直接查 Node 本身。
      // 排除 origin:'filesystem' 节点（数据驱动的 session/project/branch 节点，
      // 它们也符合"无 NodeLayout"的条件，但不是垃圾，不能出现在 trash 视图里）。
      result = await session.run(
        `MATCH (n:Node)
         WHERE NOT EXISTS { MATCH (n)<-[:RENDERS]-(:NodeLayout) }
           AND (n.origin IS NULL OR n.origin <> 'filesystem')
          RETURN n.id, n.name, n.type, n.summary, n.summaryHtml, n.concept, n.tags,
                 n.createdAt, n.modifiedAt, n.deletedAt, n.lastDeletedProjectionId, n.firstProjectionId,
                 null as layoutId, null as _x, null as _y,
                 null as _refx, null as _refy, null as _mobility, null as _weight, null as _order`
      );
    } else if (projectionId) {
      // 获取特定projection中的节点
      result = await session.run(
        `MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node)
         MATCH (nl)-[:APPEARS_IN]->(p:Projection {id: $projectionId})
         RETURN n.id, n.name, n.type, n.summary, n.summaryHtml, n.concept, n.tags, n.createdAt, n.modifiedAt,
                n.deletedAt, n.lastDeletedProjectionId, n.firstProjectionId,
                nl.id as layoutId, nl.x as _x, nl.y as _y,
                nl.refx as _refx, nl.refy as _refy, nl.mobility as _mobility, nl.weight as _weight,
                nl.order as _order`,
        { projectionId }
      );
    } else {
      // 获取所有节点（全局，包含 trash）
      result = await session.run(
        `MATCH (n:Node)
         RETURN n.id, n.name, n.type, n.summary, n.summaryHtml, n.concept, n.tags,
                n.createdAt, n.modifiedAt, n.deletedAt, n.lastDeletedProjectionId, n.firstProjectionId,
                null as layoutId, null as _x, null as _y,
                null as _refx, null as _refy, null as _mobility, null as _weight, null as _order`
      );
    }
    const nodes = result.records.map(r => {
      // Neo4j Integer → number 转换（Cypher 字面量 0 会被存为 Integer 对象）
      const toNum = (v) => {
        if (v === null || v === undefined) return null;
        if (typeof v === 'number') return v;
        if (typeof v.toNumber === 'function') return v.toNumber();
        return v;
      };
      // Neo4j DateTime → ISO string 转换
      const toDate = (v) => {
        if (v === null || v === undefined) return null;
        if (typeof v === 'string') return v;
        if (typeof v.toISOString === 'function') return v.toISOString();
        if (typeof v.toString === 'function') {
          const s = v.toString();
          // Neo4j DateTime.toString() returns ISO-like string
          const d = new Date(s);
          if (!isNaN(d.getTime())) return d.toISOString();
        }
        return null;
      };
      return {
        id: r.get('n.id'),
        name: r.get('n.name'),
        type: r.get('n.type'),
        summary: r.get('n.summary'),
        summaryHtml: r.get('n.summaryHtml'),
        concept: r.get('n.concept'),
        tags: r.get('n.tags'),
        createdAt: toDate(r.get('n.createdAt')),
        modifiedAt: toDate(r.get('n.modifiedAt')),
        deletedAt: toDate(r.get('n.deletedAt')),
        lastDeletedProjectionId: r.get('n.lastDeletedProjectionId') ?? null,
        firstProjectionId: r.get('n.firstProjectionId') ?? null,
        // projection-specific fields (may be null for trash/global query)
        layoutId: r.get('layoutId') ?? null,
        x: toNum(r.get('_x')),
        y: toNum(r.get('_y')),
        refx: toNum(r.get('_refx')),
        refy: toNum(r.get('_refy')),
        mobility: r.get('_mobility') ?? null,
        weight: r.get('_weight') ?? null,
        order: toNum(r.get('_order')),
      };
    });
    res.json(nodes);
  } finally {
    await session.close();
  }
});

// 搜索全局节点（按名称/类型/标签模糊匹配）
// 可选 projectionId：传则只搜该投影内的节点，不传搜全部
app.get('/nodes/search', async (req, res) => {
  const { q, projectionId } = req.query;
  if (!q || q.trim().length < 1) {
    return res.json([]);
  }
  const session = driver.session();
  try {
    let query, params;
    if (projectionId) {
      query = `
        MATCH (n:Node)<-[:RENDERS]-(nl:NodeLayout)-[:APPEARS_IN]->(p:Projection {id: $projectionId})
        WHERE n.name CONTAINS $query OR n.type CONTAINS $query OR n.tags CONTAINS $query OR n.summary CONTAINS $query
        RETURN n.id, n.name, n.type, n.summary, n.tags
        ORDER BY n.name
        LIMIT 15
      `;
      params = { query: q.trim(), projectionId };
    } else {
      query = `
        MATCH (n:Node)
        WHERE n.name CONTAINS $query OR n.type CONTAINS $query OR n.tags CONTAINS $query OR n.summary CONTAINS $query
        RETURN n.id, n.name, n.type, n.summary, n.tags
        ORDER BY n.name
        LIMIT 10
      `;
      params = { query: q.trim() };
    }
    const result = await session.run(query, params);
    const nodes = result.records.map(r => ({
      id: r.get('n.id'),
      name: r.get('n.name'),
      type: r.get('n.type'),
      summary: r.get('n.summary'),
      tags: r.get('n.tags'),
    }));
    res.json(nodes);
  } finally {
    await session.close();
  }
});

// 召唤已有节点到当前projection（创建新的NodeLayout关联）
app.post('/nodes/summon', async (req, res) => {
  const { nodeId, projectionId, x, y } = req.body;
  if (!nodeId || !projectionId) {
    return res.status(400).json({ error: 'nodeId and projectionId required' });
  }
  const session = driver.session();
  try {
    // 检查节点是否存在
    const nodeCheck = await session.run(
      `MATCH (n:Node {id: $nodeId}) RETURN n`,
      { nodeId }
    );
    if (nodeCheck.records.length === 0) {
      return res.status(404).json({ error: 'node not found' });
    }

    // 检查节点是否已经在该projection中
    const existingLayout = await session.run(
      `MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: $nodeId})
       MATCH (nl)-[:APPEARS_IN]->(p:Projection {id: $projectionId})
       RETURN nl`,
      { nodeId, projectionId }
    );
    if (existingLayout.records.length > 0) {
      return res.status(409).json({ error: 'node already in this projection' });
    }

    // 读取 projection 默认设置
    let summonDefaultMobility = 'adaptive';
    let summonDefaultRefStrength = 0.3;
    try {
      const { resolved } = await getProjectionSettingsPayload(session, projectionId);
      summonDefaultMobility = resolved.defaultMobility ?? 'adaptive';
      summonDefaultRefStrength = resolved.defaultRefStrength ?? 0.3;
    } catch (_) {}

    const summonX = x ?? 0;
    const summonY = y ?? 0;
    // 创建新的NodeLayout并关联到projection
    const layoutId = crypto.randomUUID();
    const result = await session.run(
      `MATCH (n:Node {id: $nodeId}), (p:Projection {id: $projectionId})
       // 如果节点在回收站中，将其释放
       SET n.deletedAt = null, n.lastDeletedProjectionId = null
       CREATE (nl:NodeLayout {
         id: $layoutId, x: $x, y: $y,
         weight: 0.6, mobility: $mobility,
         refx: $refx, refy: $refy, refStrength: $refStrength,
         order: null
       })
       CREATE (nl)-[:RENDERS]->(n)
       CREATE (nl)-[:APPEARS_IN]->(p)
       RETURN nl`,
      { nodeId, projectionId, layoutId, x: summonX, y: summonY, mobility: summonDefaultMobility, refx: summonDefaultMobility === 'preference' ? summonX : null, refy: summonDefaultMobility === 'preference' ? summonY : null, refStrength: summonDefaultMobility === 'preference' ? summonDefaultRefStrength : null }
    );
    const layout = result.records[0].get('nl').properties;
    res.json({
      layoutId: layout.id,
      x: layout.x,
      y: layout.y,
      weight: layout.weight,
      mobility: layout.mobility,
    });
  } finally {
    await session.close();
  }
});

// 获取单个节点完整数据（EditModal打开时fetch）
app.get('/nodes/:id', async (req, res) => {
  const { id } = req.params;
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (n:Node {id: $id}) RETURN n`,
      { id }
    );
    if (result.records.length === 0) return res.status(404).json({ error: 'node not found' });
    const node = result.records[0].get('n').properties;
    res.json(node);
  } finally {
    await session.close();
  }
});

// 批量删除节点（原子操作）：在一个事务内删除所有目标节点的NodeLayout，
// 每个节点如果这是最后一个instance则自动移到trash projection。
// 返回 { deleted: number, movedToTrash: string[] }
app.post('/nodes/batch/delete', async (req, res) => {
  const { nodeIds, projectionId } = req.body;
  if (!Array.isArray(nodeIds) || nodeIds.length === 0) {
    return res.status(400).json({ error: 'nodeIds array required' });
  }
  if (!projectionId) {
    return res.status(400).json({ error: 'projectionId required' });
  }
  const session = driver.session();
  try {
    // 去重：避免 UNWIND 对重复 nodeId 产生重复标记
    const uniqueNodeIds = [...new Set(nodeIds)];
      const result = await session.executeWrite(async tx => {
        // [DEBUG] 删除边前统计
        const edgeBefore = await tx.run(
          `MATCH (a:Node)-[r:RELATES {projectionId: $projectionId}]->(b:Node)
           WHERE a.id IN $nodeIds OR b.id IN $nodeIds
           RETURN count(r) AS cnt`,
          { nodeIds: uniqueNodeIds, projectionId }
        );
        const edgeBeforeCount = edgeBefore.records[0].get('cnt').toNumber();
        console.log(`[batch/delete] BEFORE delete edges: ${edgeBeforeCount} edges involving target nodes`);

        // 1. 删除所有目标节点在当前projection下的NodeLayout
        await tx.run(
          `UNWIND $nodeIds AS nid
           MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: nid})
           MATCH (nl)-[:APPEARS_IN]->(p:Projection {id: $projectionId})
           DETACH DELETE nl`,
          { nodeIds: uniqueNodeIds, projectionId }
        );

        // 1.5 删除该projection下与被删节点相关的边
        // 先查出要删的边列表
        const edgesToDelete = await tx.run(
          `UNWIND $nodeIds AS nid
           MATCH (a:Node {id: nid})-[r:RELATES {projectionId: $projectionId}]->(b:Node)
           RETURN r.id AS edgeId, a.id AS sourceId, b.id AS targetId, r.type AS type`,
          { nodeIds: uniqueNodeIds, projectionId }
        );
        const deletedEdgeList = edgesToDelete.records.map(r => ({
          id: r.get('edgeId'),
          sourceId: r.get('sourceId'),
          targetId: r.get('targetId'),
          type: r.get('type'),
        }));
        console.log(`[batch/delete] Deleting ${deletedEdgeList.length} edges:`, JSON.stringify(deletedEdgeList));

        const edgeDeleteResult = await tx.run(
          `UNWIND $nodeIds AS nid
           MATCH (a:Node {id: nid})-[r:RELATES {projectionId: $projectionId}]->(b:Node)
           DELETE r
           RETURN count(r) AS deleted`,
          { nodeIds: uniqueNodeIds, projectionId }
        );
        const deletedEdges = edgeDeleteResult.records[0].get('deleted').toNumber();

        // 删除后查剩余边
        const remainingEdges = await tx.run(
          `MATCH (a:Node)-[r:RELATES {projectionId: $projectionId}]->(b:Node)
          RETURN r.id AS edgeId, a.id AS sourceId, b.id AS targetId, r.type AS type
          ORDER BY a.id, b.id`,
          { projectionId }  // ← 这一行漏了
        );

        const remainingEdgeList = remainingEdges.records.map(r => ({
          id: r.get('edgeId'),
          sourceId: r.get('sourceId'),
          targetId: r.get('targetId'),
          type: r.get('type'),
        }));
        console.log(`[batch/delete] After delete, ${remainingEdgeList.length} edges remaining:`, JSON.stringify(remainingEdgeList));

      // 2. 对每个节点检查是否还有剩余NodeLayout，没有则标记为 trash（通过 metadata）
      const toTrashResult = await tx.run(
        `UNWIND $nodeIds AS nid
         OPTIONAL MATCH (n:Node {id: nid})
         WITH n, nid
         WHERE n IS NOT NULL
         OPTIONAL MATCH (nl:NodeLayout)-[:RENDERS]->(n)
         WITH n, nid, count(nl) AS remainingLayouts
         WHERE remainingLayouts = 0
         RETURN n.id AS nid`,
        { nodeIds: uniqueNodeIds }
      );
      const toTrashIds = toTrashResult.records.map(r => r.get('nid'));
      // 标记 trash：设置 deletedAt 和 lastDeletedProjectionId
      if (toTrashIds.length > 0) {
        await tx.run(
          `UNWIND $toTrashIds AS nid
           MATCH (n:Node {id: nid})
           SET n.deletedAt = datetime(),
               n.lastDeletedProjectionId = $projectionId`,
          { toTrashIds, projectionId }
        );
      }
      // 返回哪些节点进入了回收站（基于 deletedAt 标记）
      const trashResult = await tx.run(
        `UNWIND $nodeIds AS nid
         MATCH (n:Node {id: nid})
         WHERE n.deletedAt IS NOT NULL
         RETURN n.id AS nid`,
        { nodeIds: uniqueNodeIds }
      );
      const movedToTrash = trashResult.records.map(r => r.get('nid'));
      return { deleted: nodeIds.length, movedToTrash };
    });
    res.json(result);
  } catch (err) {
    console.error('[batch/delete]', err);
    res.status(500).json({ error: err.message });
  } finally {
    await session.close();
  }
});

// 从回收站永久删除节点（Node 本体 + 所有关联）
app.post('/nodes/batch/hard-delete', async (req, res) => {
  const { nodeIds } = req.body;
  if (!Array.isArray(nodeIds) || nodeIds.length === 0) {
    return res.status(400).json({ error: 'nodeIds array required' });
  }
  const session = driver.session();
  try {
    const uniqueIds = [...new Set(nodeIds)];
    const result = await session.run(
      `UNWIND $nodeIds AS nid
       MATCH (n:Node {id: nid})
       DETACH DELETE n
       RETURN count(n) AS deleted`,
      { nodeIds: uniqueIds }
    );
    const deleted = result.records[0].get('deleted').toNumber();
    res.json({ deleted });
  } finally {
    await session.close();
  }
});

// 删除节点的NodeLayout（仅当前projection），Node本身保留
// 如果这是最后一个instance，自动移到trash projection
app.delete('/nodes/:id', async (req, res) => {
  const { id } = req.params;
  const { projectionId } = req.query;
  const session = driver.session();
  try {
    if (projectionId) {
      // 只删除当前projection的NodeLayout
      await session.run(
        `MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: $id})
         MATCH (nl)-[:APPEARS_IN]->(p:Projection {id: $projectionId})
         DETACH DELETE nl`,
        { id, projectionId }
      );
      // 检查是否还有其他NodeLayout
      const remaining = await session.run(
        `MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: $id})
         MATCH (nl)-[:APPEARS_IN]->(p:Projection)
         RETURN count(nl) as cnt, collect(p.id) as projIds`,
        { id }
      );
      const cnt = remaining.records[0].get('cnt').toNumber();
      if (cnt === 0) {
        // 最后一个instance，标记为 trash
        await session.run(
          `MATCH (n:Node {id: $id})
           SET n.deletedAt = datetime(),
               n.lastDeletedProjectionId = $projectionId`,
          { id, projectionId }
        );
        res.json({ deleted: true, movedToTrash: true });
      } else {
        res.json({ deleted: true, movedToTrash: false });
      }
    } else {
      // 没有projectionId，删除所有NodeLayout和Node本身（兼容旧行为）
      await session.run(
        `MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: $id})
         DETACH DELETE nl, n`,
        { id }
      );
      res.json({ deleted: true, movedToTrash: false });
    }
  } finally {
    await session.close();
  }
});

// 按需获取单个节点的detail字段（LOD-1详情卡片触发）
app.get('/nodes/:id/detail', async (req, res) => {
  const { id } = req.params;
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (n:Node {id: $id}) RETURN n.detail as detail`,
      { id }
    );
    if (result.records.length === 0) return res.status(404).json({ error: 'node not found' });
    res.json({ detail: result.records[0].get('detail') ?? '' });
  } finally {
    await session.close();
  }
});

// 批量更新NodeLayout属性（undo/redo用）— 按projectionId过滤
app.patch('/nodes/batch/layout', async (req, res) => {
  const { nodes, affected, projectionId } = req.body;
  const hasNodes = Array.isArray(nodes) && nodes.length > 0;
  const hasAffected = Array.isArray(affected) && affected.length > 0;
  if (!hasNodes && !hasAffected) {
    return res.status(400).json({ error: 'nodes or affected array required' });
  }
  const session = driver.session();
  try {
    let totalUpdated = 0;
    // 批量更新全量坐标+属性（按projection过滤）
    if (hasNodes) {
      let query, params;
      if (projectionId) {
        query = `UNWIND $nodes AS node
                 MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: node.id})
                 MATCH (nl)-[:APPEARS_IN]->(p:Projection {id: $projectionId})
                 SET nl.x = node.x,
                     nl.y = node.y,
                     nl.refx = node.refx,
                     nl.refy = node.refy,
                     nl.mobility = node.mobility,
                     nl.weight = node.weight,
                     nl.refStrength = node.refStrength
                 RETURN count(nl) as updated`;
        params = { nodes, projectionId };
      } else {
        query = `UNWIND $nodes AS node
                 MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: node.id})
                 SET nl.x = node.x,
                     nl.y = node.y,
                     nl.refx = node.refx,
                     nl.refy = node.refy,
                     nl.mobility = node.mobility,
                     nl.weight = node.weight,
                     nl.refStrength = node.refStrength
                 RETURN count(nl) as updated`;
        params = { nodes };
      }
      const result = await session.run(query, params);
      totalUpdated += result.records[0].get('updated').toNumber();
    }
    // 批量更新affected属性（按projection过滤）
    if (hasAffected) {
      let query, params;
      if (projectionId) {
        query = `UNWIND $affected AS a
                 MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: a.nodeId})
                 MATCH (nl)-[:APPEARS_IN]->(p:Projection {id: $projectionId})
                 SET nl += a.props
                 RETURN count(nl) as updated`;
        params = {
          affected: affected.map(a => {
            const props = {};
            if (a.weight !== undefined) props.weight = a.weight;
            if (a.mobility !== undefined) props.mobility = a.mobility;
            if (a.refStrength !== undefined) props.refStrength = a.refStrength;
            if (a.refx !== undefined) { props.refx = a.refx; props.refy = a.refy; }
            if (a.order !== undefined) props.order = a.order;
            return { nodeId: a.nodeId, props };
          }),
          projectionId,
        };
      } else {
        query = `UNWIND $affected AS a
                 MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: a.nodeId})
                 SET nl += a.props
                 RETURN count(nl) as updated`;
        params = {
          affected: affected.map(a => {
            const props = {};
            if (a.weight !== undefined) props.weight = a.weight;
            if (a.mobility !== undefined) props.mobility = a.mobility;
            if (a.refStrength !== undefined) props.refStrength = a.refStrength;
            if (a.refx !== undefined) { props.refx = a.refx; props.refy = a.refy; }
            if (a.order !== undefined) props.order = a.order;
            return { nodeId: a.nodeId, props };
          }),
        };
      }
      const result = await session.run(query, params);
      totalUpdated += result.records[0].get('updated').toNumber();
    }
    res.json({ updated: totalUpdated });
  } finally {
    await session.close();
  }
});

// 更新Node内容属性 + Type/Tags关系
app.patch('/nodes/:id', async (req, res) => {
  const { id } = req.params;
  const { name, summary, summaryHtml, concept, detail, type, tags } = req.body;
  const session = driver.session();
  try {
    // 在一个事务中完成：更新属性 + 重建Type关系 + 重建Tags关系
    const result = await session.executeWrite(async tx => {
      // 1. 更新Node基本属性
      const setClauses = ['n.modifiedAt = datetime()'];
      const params = { id };
      if (name !== undefined)    { setClauses.push('n.name = $name');       params.name = name; }
      if (summary !== undefined) { setClauses.push('n.summary = $summary'); params.summary = summary; }
      if (summaryHtml !== undefined) { setClauses.push('n.summaryHtml = $summaryHtml'); params.summaryHtml = summaryHtml; }
      if (concept !== undefined) { setClauses.push('n.concept = $concept'); params.concept = concept; }
      if (detail !== undefined)  { setClauses.push('n.detail = $detail');   params.detail = detail; }
      if (type !== undefined)    { setClauses.push('n.type = $type');       params.type = type; }
      if (tags !== undefined)    { setClauses.push('n.tags = $tags');       params.tags = tags; }

      await tx.run(
        `MATCH (n:Node {id: $id}) SET ${setClauses.join(', ')}`,
        params
      );

      // 2. 重建Type关系：删除旧的[:OF_TYPE]，创建新的
      if (type !== undefined) {
        await tx.run(
          `MATCH (n:Node {id: $id})-[r:OF_TYPE]->(:NodeType) DELETE r`,
          { id }
        );
        if (type && type.trim().length > 0) {
          await tx.run(
            `MATCH (n:Node {id: $id})
             MERGE (nt:NodeType {name: $type})
             ON CREATE SET nt.color = '#7b8cff'
             CREATE (n)-[:OF_TYPE]->(nt)`,
            { id, type: type.trim() }
          );
        }
      }

      // 3. 重建Tags关系：删除旧的[:TAGGED]，创建新的
      if (tags !== undefined) {
        await tx.run(
          `MATCH (n:Node {id: $id})-[r:TAGGED]->(:Tag) DELETE r`,
          { id }
        );
        const tagList = tags
          ? tags.split(',').map(t => t.trim()).filter(Boolean)
          : [];
        for (const tag of tagList) {
          await tx.run(
            `MATCH (n:Node {id: $id})
             MERGE (t:Tag {name: $tag})
             CREATE (n)-[:TAGGED]->(t)`,
            { id, tag }
          );
        }
      }

      // 返回更新后的节点
      const nodeResult = await tx.run(
        `MATCH (n:Node {id: $id}) RETURN n`,
        { id }
      );
      return nodeResult.records[0]?.get('n').properties ?? null;
    });

    if (!result) return res.status(404).json({ error: 'node not found' });
    res.json(result);
  } catch (err) {
    console.error('[PATCH /nodes/:id]', err);
    res.status(500).json({ error: err.message });
  } finally {
    await session.close();
  }
});

// 更新NodeLayout属性（位置、mobility、weight等）
// 更新NodeLayout属性（位置、mobility、weight等）— 按projectionId过滤
app.patch('/nodes/:id/layout', async (req, res) => {
  const { id } = req.params;
  const { projectionId, x, y, refx, refy, mobility, weight, refStrength, order } = req.body;
  const session = driver.session();
  try {
    const setClauses = [];
    const params = { nodeId: id };
    if (x !== undefined)        { setClauses.push('nl.x = $x');               params.x = x; }
    if (y !== undefined)        { setClauses.push('nl.y = $y');               params.y = y; }
    if (refx !== undefined)     { setClauses.push('nl.refx = $refx');         params.refx = refx; }
    if (refy !== undefined)     { setClauses.push('nl.refy = $refy');         params.refy = refy; }
    if (mobility !== undefined) { setClauses.push('nl.mobility = $mobility'); params.mobility = mobility; }
    if (weight !== undefined)   { setClauses.push('nl.weight = $weight');     params.weight = weight; }
    if (refStrength !== undefined) { setClauses.push('nl.refStrength = $refStrength'); params.refStrength = refStrength; }
    if (order !== undefined)    { setClauses.push('nl.order = $order');       params.order = order; }

    if (setClauses.length === 0) return res.status(400).json({ error: 'no fields to update' });

    let query, queryParams;
    if (projectionId) {
      query = `MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: $nodeId})
               MATCH (nl)-[:APPEARS_IN]->(p:Projection {id: $projectionId})
               SET ${setClauses.join(', ')}
               RETURN nl`;
      queryParams = { ...params, projectionId };
    } else {
      query = `MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node {id: $nodeId})
               SET ${setClauses.join(', ')}
               RETURN nl`;
      queryParams = params;
    }
    const result = await session.run(query, queryParams);
    if (result.records.length === 0) return res.status(404).json({ error: 'node not found' });
    res.json(result.records[0].get('nl').properties);
  } finally {
    await session.close();
  }
});

// 批量恢复边（undo delete时用，传入oldEdges数组，包含projectionId）
app.post('/edges/batch', async (req, res) => {
  const { edges } = req.body;
  if (!Array.isArray(edges) || edges.length === 0) {
    return res.status(400).json({ error: 'edges array required' });
  }
  const session = driver.session();
  try {
    console.log(`[edges/batch] received ${edges.length} edges:`, edges.map(e => `${e.sourceId}→${e.targetId} proj=${e.projectionId}`).join(', '));
    // [DEBUG] 检查每个sourceId/targetId在Neo4j中的实例数
    const allIds = [...new Set(edges.flatMap(e => [e.sourceId, e.targetId]))];
    const dupCheck = await session.run(
      `UNWIND $ids AS id
       MATCH (n:Node {id: id})
       RETURN id, count(n) AS instances`,
      { ids: allIds }
    );
    for (const rec of dupCheck.records) {
      const id = rec.get('id');
      const instances = rec.get('instances').toNumber();
      if (instances > 1) {
        console.log(`[edges/batch] WARNING: Node ${id} has ${instances} instances in Neo4j`);
      }
    }
    const result = await session.run(
      `UNWIND $edges AS edge
       MATCH (a:Node {id: edge.sourceId})
       WITH a, edge
       MATCH (b:Node {id: edge.targetId})
       WITH a, b, edge
       // 幂等：同 (sourceId, targetId, projectionId) 下已存在则跳过
       OPTIONAL MATCH (a)-[existing:RELATES {projectionId: edge.projectionId}]->(b)
       WITH a, b, edge, existing
       WHERE existing IS NULL
        CREATE (a)-[r:RELATES {id: edge.id, type: edge.type, comment: edge.comment, weight: edge.weight, tags: edge.tags, renderLabel: edge.renderLabel, projectionId: edge.projectionId}]->(b)
       RETURN count(r) as created`,
      {
        edges: edges.map(e => ({
          sourceId: e.sourceId,
          targetId: e.targetId,
          id: e.id || crypto.randomUUID(),
          type: e.type || 'RELATES',
          comment: e.comment || '',
          weight: e.weight ?? 1.0,
          tags: e.tags || '',
          renderLabel: e.renderLabel || '',
          projectionId: e.projectionId || 'default',
        })),
      }
    );
    const created = result.records[0].get('created').toNumber();
    console.log(`[edges/batch] Created ${created} edges`);

    res.json({ created: result.records[0].get('created').toNumber() });
  } finally {
    await session.close();
  }
});

// ═══════════════════════════════════════════════════════════════════
// 核心架构原则：关系只在投影中。
// 裸节点是数据（id, name, type, summary, origin 等），它们之间没有 inherent 关系。
// 所有关系都有 projectionId，隶属于某个投影。两个节点只有在同一投影上下文中才有关系。
// 同一个节点在不同投影中可以有不同的关系拓扑。
// ═══════════════════════════════════════════════════════════════════
// Neo4j Integer 会被 JSON 序列化成 { low, high }。关系 action 必须保存 plain
// numbers，否则持久化后的 action 在 replay 时会把对象写回 Neo4j property。
function normalizeNeoNumber(value) {
  if (typeof value === 'number') return value;
  if (value && typeof value.toNumber === 'function') return value.toNumber();
  if (value && Number.isInteger(value.low) && Number.isInteger(value.high)) {
    return value.high * 4294967296 + (value.low >>> 0);
  }
  return value;
}

function serializeConnectionEdge(edge, sourceId, targetId) {
  return {
    ...edge.properties,
    weight: normalizeNeoNumber(edge.properties.weight),
    tags: edge.properties.tags ?? '',
    renderLabel: edge.properties.renderLabel ?? '',
    comment: edge.properties.comment ?? '',
    sourceId,
    targetId,
  };
}

// 一个用户连接动作的原子提交。target.kind:
// existing = 当前projection已有节点；create = 新裸节点+layout；summon = 已有裸节点的新layout。
app.post('/connections', async (req, res) => {
  const { sourceId, target, projectionId } = req.body;
  if (!sourceId || !projectionId || !target?.kind) {
    return res.status(400).json({ error: 'sourceId, projectionId and target.kind required' });
  }
  if (!['existing', 'create', 'summon'].includes(target.kind)) {
    return res.status(400).json({ error: 'unsupported connection target kind' });
  }

  const session = driver.session();
  try {
    const result = await session.executeWrite(async tx => {
      const { resolved: projectionSettings } = await getProjectionSettingsPayload(tx, projectionId);
      const defaultConnectionType = typeof projectionSettings.defaultConnectionType === 'string'
        && projectionSettings.defaultConnectionType.trim()
        ? projectionSettings.defaultConnectionType.trim()
        : 'RELATES';
      const sourceCheck = await tx.run(
        `MATCH (source:Node {id: $sourceId})<-[:RENDERS]-(:NodeLayout)-[:APPEARS_IN]->(:Projection {id: $projectionId})
         RETURN source`,
        { sourceId, projectionId },
      );
      if (sourceCheck.records.length === 0) throw new Error('source node is not in projection');

      let targetNode = null;
      let actionTarget;
      if (target.kind === 'existing') {
        const targetCheck = await tx.run(
          `MATCH (target:Node {id: $nodeId})<-[:RENDERS]-(:NodeLayout)-[:APPEARS_IN]->(:Projection {id: $projectionId})
           RETURN target`,
          { nodeId: target.nodeId, projectionId },
        );
        if (targetCheck.records.length === 0) throw new Error('target node is not in projection');
        actionTarget = { kind: 'existing', nodeId: target.nodeId };
      } else if (target.kind === 'create') {
        const nodeId = crypto.randomUUID();
        const layoutId = crypto.randomUUID();
        const createMobility = projectionSettings.defaultMobility ?? 'adaptive';
        const createRefStrength = projectionSettings.defaultRefStrength ?? 0.3;
        const createX = target.x ?? 0;
        const createY = target.y ?? 0;
        // 卫星默认 weight：当新建节点作为卫星（defaultConnectionType 映射为 satellite，
        // 此时 source 是母节点、新建的 target 是卫星）时，使用 satelliteWeight 而非普通默认 0.6。
        // satellite-reverse 时新建的 target 是母节点，不适用。
        const createEdgeSemantic = projectionSettings.relTypeMapping?.[defaultConnectionType] ?? 'ignore';
        const createWeight = createEdgeSemantic === 'satellite'
          ? (projectionSettings.satelliteWeight ?? 0.3)
          : 0.6;
        // preference 节点：ref 自动设为初始位置
        const created = await tx.run(
          `MATCH (p:Projection {id: $projectionId})
           CREATE (n:Node {
             id: $nodeId, name: $name, type: $type, summary: $summary, summaryHtml: '',
             concept: $concept, detail: '', tags: '', createdAt: datetime(), modifiedAt: datetime(),
             firstProjectionId: $projectionId
           })
           CREATE (nl:NodeLayout {id: $layoutId, x: $x, y: $y, weight: $weight, mobility: $mobility, refx: $refx, refy: $refy, refStrength: $refStrength, order: null})
           CREATE (nl)-[:RENDERS]->(n)
           CREATE (nl)-[:APPEARS_IN]->(p)
           RETURN n, nl`,
           { nodeId, layoutId, projectionId, name: target.name ?? '', type: target.type ?? '', summary: target.summary ?? '', concept: target.concept ?? '', x: createX, y: createY, weight: createWeight, mobility: createMobility, refx: createMobility === 'preference' ? createX : null, refy: createMobility === 'preference' ? createY : null, refStrength: createMobility === 'preference' ? createRefStrength : null },
        );
        const record = created.records[0];
        const node = record.get('n').properties;
        const layout = record.get('nl').properties;
        targetNode = { id: node.id, name: node.name, type: node.type, summary: node.summary, summaryHtml: node.summaryHtml, concept: node.concept, tags: node.tags, layoutId: layout.id, x: layout.x, y: layout.y, refx: layout.refx ?? null, refy: layout.refy ?? null, mobility: layout.mobility ?? 'adaptive', weight: layout.weight ?? 0.6 };
        actionTarget = { kind: 'create', node: targetNode };
      } else {
        const layoutId = crypto.randomUUID();
        const summonMobility = projectionSettings.defaultMobility ?? 'adaptive';
        const summonRefStrength = projectionSettings.defaultRefStrength ?? 0.3;
        const summonX = target.x ?? 0;
        const summonY = target.y ?? 0;
        const summoned = await tx.run(
          `MATCH (n:Node {id: $nodeId}), (p:Projection {id: $projectionId})
           WHERE NOT EXISTS { MATCH (n)<-[:RENDERS]-(:NodeLayout)-[:APPEARS_IN]->(p) }
           SET n.deletedAt = null, n.lastDeletedProjectionId = null
           CREATE (nl:NodeLayout {id: $layoutId, x: $x, y: $y, weight: 0.6, mobility: $mobility, refx: $refx, refy: $refy, refStrength: $refStrength, order: null})
           CREATE (nl)-[:RENDERS]->(n)
           CREATE (nl)-[:APPEARS_IN]->(p)
           RETURN n, nl`,
          { nodeId: target.nodeId, projectionId, layoutId, x: summonX, y: summonY, mobility: summonMobility, refx: summonMobility === 'preference' ? summonX : null, refy: summonMobility === 'preference' ? summonY : null, refStrength: summonMobility === 'preference' ? summonRefStrength : null },
        );
        if (summoned.records.length === 0) throw new Error('target cannot be summoned into projection');
        const record = summoned.records[0];
        const node = record.get('n').properties;
        const layout = record.get('nl').properties;
        targetNode = { id: node.id, name: node.name, type: node.type, summary: node.summary, summaryHtml: node.summaryHtml, concept: node.concept, tags: node.tags, layoutId: layout.id, x: layout.x, y: layout.y, refx: layout.refx ?? null, refy: layout.refy ?? null, mobility: layout.mobility ?? 'adaptive', weight: layout.weight ?? 0.6 };
        actionTarget = { kind: 'summon', node: targetNode };
      }

      const targetId = actionTarget.nodeId ?? actionTarget.node.id;
      const edgeResult = await tx.run(
        `MATCH (source:Node {id: $sourceId}), (target:Node {id: $targetId})
          MERGE (source)-[edge:RELATES {projectionId: $projectionId}]->(target)
          ON CREATE SET edge.id = randomUUID(), edge.type = $defaultConnectionType, edge.comment = '', edge.weight = 1, edge.tags = '', edge.renderLabel = ''
          RETURN edge, source.id AS sourceId, target.id AS targetId`,
        { sourceId, targetId, projectionId, defaultConnectionType },
      );
      const edgeRecord = edgeResult.records[0];
      const edge = serializeConnectionEdge(edgeRecord.get('edge'), edgeRecord.get('sourceId'), edgeRecord.get('targetId'));
      const created = target.kind !== 'existing' || edgeResult.summary.counters.updates().relationshipsCreated > 0;
      return { created, edge, target: actionTarget, targetNode };
    });
    res.json(result);
  } catch (err) {
    res.status(409).json({ error: err.message });
  } finally {
    await session.close();
  }
});

// Undo a connection action in one transaction. Newly created/summoned targets lose only this projection instance.
app.post('/connections/revert', async (req, res) => {
  const { connection, projectionId } = req.body;
  if (!connection?.edge?.id || !connection?.target?.kind || !projectionId) return res.status(400).json({ error: 'connection and projectionId required' });
  const session = driver.session();
  try {
    await session.executeWrite(async tx => {
      await tx.run(
        `MATCH (:Node)-[edge:RELATES {id: $edgeId, projectionId: $projectionId}]->(:Node) DELETE edge`,
        { edgeId: connection.edge.id, projectionId },
      );
      if (connection.target.kind !== 'existing') {
        await tx.run(
          `MATCH (nl:NodeLayout {id: $layoutId})-[:RENDERS]->(node:Node)
           DETACH DELETE nl
           WITH node
           WHERE NOT EXISTS { MATCH (node)<-[:RENDERS]-(:NodeLayout) }
           SET node.deletedAt = datetime(), node.lastDeletedProjectionId = $projectionId`,
          { layoutId: connection.target.node.layoutId, projectionId },
        );
      }
    });
    res.json({ reverted: true });
  } catch (err) {
    res.status(409).json({ error: err.message });
  } finally {
    await session.close();
  }
});

// Redo a connection action with its original stable node/layout/edge IDs.
app.post('/connections/replay', async (req, res) => {
  const { connection, projectionId } = req.body;
  if (!connection?.edge || !connection?.target?.kind || !projectionId) return res.status(400).json({ error: 'connection and projectionId required' });
  const session = driver.session();
  try {
    const result = await session.executeWrite(async tx => {
      const target = connection.target;
      let targetNode = null;
      if (target.kind !== 'existing') {
        const node = target.node;
        const recreated = await tx.run(
          `MATCH (p:Projection {id: $projectionId})
           MERGE (n:Node {id: $nodeId})
           ON CREATE SET n.name = $name, n.type = $type, n.summary = $summary, n.summaryHtml = $summaryHtml, n.concept = $concept, n.detail = '', n.tags = $tags, n.createdAt = datetime(), n.firstProjectionId = $projectionId
           SET n.deletedAt = null, n.lastDeletedProjectionId = null, n.modifiedAt = datetime()
           CREATE (nl:NodeLayout {id: $layoutId, x: $x, y: $y, weight: $weight, mobility: $mobility, refx: $refx, refy: $refy, refStrength: null, order: null})
           CREATE (nl)-[:RENDERS]->(n)
           CREATE (nl)-[:APPEARS_IN]->(p)
           RETURN n, nl`,
          { projectionId, nodeId: node.id, layoutId: node.layoutId, name: node.name ?? '', type: node.type ?? '', summary: node.summary ?? '', summaryHtml: node.summaryHtml ?? '', concept: node.concept ?? '', tags: node.tags ?? '', x: node.x ?? 0, y: node.y ?? 0, weight: node.weight ?? 0.6, mobility: node.mobility ?? 'adaptive', refx: node.refx ?? null, refy: node.refy ?? null },
        );
        const record = recreated.records[0];
        const restoredNode = record.get('n').properties;
        const layout = record.get('nl').properties;
        targetNode = { ...node, id: restoredNode.id, layoutId: layout.id, x: layout.x, y: layout.y, weight: layout.weight, mobility: layout.mobility, refx: layout.refx ?? null, refy: layout.refy ?? null };
      }
      const targetId = target.kind === 'existing' ? target.nodeId : target.node.id;
      const edgeResult = await tx.run(
        `MATCH (source:Node {id: $sourceId}), (target:Node {id: $targetId})
         MERGE (source)-[edge:RELATES {projectionId: $projectionId}]->(target)
          ON CREATE SET edge.id = $edgeId, edge.type = $type, edge.comment = $comment, edge.weight = $weight, edge.tags = $tags, edge.renderLabel = $renderLabel
         RETURN edge, source.id AS sourceId, target.id AS targetId`,
        { sourceId: connection.edge.sourceId, targetId, projectionId, edgeId: connection.edge.id, type: connection.edge.type ?? 'RELATES', comment: connection.edge.comment ?? '', weight: normalizeNeoNumber(connection.edge.weight ?? 1), tags: connection.edge.tags ?? '', renderLabel: connection.edge.renderLabel ?? '' },
      );
      const record = edgeResult.records[0];
      return { edge: serializeConnectionEdge(record.get('edge'), record.get('sourceId'), record.get('targetId')), targetNode };
    });
    res.json(result);
  } catch (err) {
    res.status(409).json({ error: err.message });
  } finally {
    await session.close();
  }
});

// 写入边（projectionId必传，默认'default'）
app.post('/edges', async (req, res) => {
  const { sourceId, targetId, type, comment, weight, tags, renderLabel, projectionId } = req.body;
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (a:Node {id: $sourceId}), (b:Node {id: $targetId})
       MERGE (a)-[r:RELATES {projectionId: $projectionId}]->(b)
        ON CREATE SET r.id = randomUUID(), r.type = $type, r.comment = $comment, r.weight = $weight, r.tags = $tags, r.renderLabel = $renderLabel
       RETURN r, a.id as sourceId, b.id as targetId`,
       { sourceId, targetId, type: type || 'RELATES', comment: comment || '', weight: weight ?? 1, tags: tags || '', renderLabel: renderLabel || '', projectionId: projectionId || 'default' }
    );
    const record = result.records[0];
    res.json({
      ...record.get('r').properties,
      sourceId: record.get('sourceId'),
      targetId: record.get('targetId'),
    });
  } finally {
    await session.close();
  }
});

// Return every relation type known to the graph. Types already used in the
// requested Projection are listed first for connection-default selectors.
app.get('/edge-types', async (req, res) => {
  const { projectionId } = req.query;
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH ()-[r:RELATES]->()
       WHERE r.type IS NOT NULL AND trim(r.type) <> ''
       WITH DISTINCT trim(r.type) AS name
       OPTIONAL MATCH ()-[projectionEdge:RELATES {projectionId: $projectionId}]->()
       WHERE projectionEdge.type = name
       WITH name, count(projectionEdge) AS currentProjectionCount
       RETURN name
       ORDER BY CASE WHEN currentProjectionCount > 0 THEN 0 ELSE 1 END, name`,
      { projectionId: projectionId ?? null },
    );
    res.json(result.records.map(record => record.get('name')));
  } finally {
    await session.close();
  }
});

// 清理重复边：对每个 (sourceId, targetId, projectionId) 三元组，只保留一条，删除其余
app.post('/edges/dedup', async (req, res) => {
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (a:Node)-[r:RELATES]->(b:Node)
       WITH a.id AS sourceId, b.id AS targetId, r.projectionId AS projId, collect(r) AS rels
       WHERE size(rels) > 1
       // 保留第一条，删除其余
       FOREACH (r IN tail(rels) | DELETE r)
       RETURN count(*) AS dedupedPairs, sum(size(rels) - 1) AS deletedEdges`
    );
    const record = result.records[0];
    const dedupedPairs = record.get('dedupedPairs').toNumber();
    const deletedEdges = record.get('deletedEdges').toNumber();
    res.json({ dedupedPairs, deletedEdges });
  } finally {
    await session.close();
  }
});

// 删除边（需要指定projectionId，避免误删其他projection的边）
app.delete('/edges/:id', async (req, res) => {
  const { id } = req.params;
  const { projectionId } = req.query;
  const session = driver.session();
  try {
    let query, params;
    if (projectionId) {
      query = `MATCH (a:Node)-[r:RELATES {id: $id, projectionId: $projectionId}]->(b:Node) DELETE r RETURN count(*) AS deleted`;
      params = { id, projectionId };
    } else {
      // 没有projectionId时，删除所有匹配id的边（兼容全局操作）
      query = `MATCH (a:Node)-[r:RELATES {id: $id}]->(b:Node) DELETE r RETURN count(*) AS deleted`;
      params = { id };
    }
    const result = await session.run(query, params);
    const deleted = result.records[0]?.get('deleted')?.toNumber() ?? 0;
    if (deleted === 0) return res.status(404).json({ error: 'edge not found' });
    res.json({ deleted: true });
  } finally {
    await session.close();
  }
});

// 更新边的可编辑属性；端点、ID和Projection归属不能通过此接口修改。
app.patch('/edges/:id', async (req, res) => {
  const { id } = req.params;
  const { projectionId, type, weight, tags, renderLabel, comment } = req.body;
  if (!projectionId) return res.status(400).json({ error: 'projectionId required' });
  const session = driver.session();
  try {
    const assignments = [];
    const params = { id, projectionId };
    if (type !== undefined) { assignments.push('r.type = $type'); params.type = type; }
    if (weight !== undefined) { assignments.push('r.weight = $weight'); params.weight = weight; }
    if (tags !== undefined) { assignments.push('r.tags = $tags'); params.tags = tags; }
    if (renderLabel !== undefined) { assignments.push('r.renderLabel = $renderLabel'); params.renderLabel = renderLabel; }
    if (comment !== undefined) { assignments.push('r.comment = $comment'); params.comment = comment; }
    if (assignments.length === 0) return res.status(400).json({ error: 'no fields to update' });
    const result = await session.run(`MATCH (a:Node)-[r:RELATES {id: $id, projectionId: $projectionId}]->(b:Node) SET ${assignments.join(', ')} RETURN r, a.id AS sourceId, b.id AS targetId`, params);
    if (result.records.length === 0) return res.status(404).json({ error: 'edge not found' });
    const record = result.records[0];
    res.json(serializeConnectionEdge(record.get('r'), record.get('sourceId'), record.get('targetId')));
} finally {
    await session.close();
  }
});

// ─── Hierarchy reparent ─────────────────────────────────────────────────────
// Atomically move a node's parent edge from old parent to new parent.
// Frontend provides oldEdgeId (it knows the parent edge from the layout engine).
// If oldEdgeId is null/omitted, the node is a root — only the new edge is created.
app.post('/edges/reparent', async (req, res) => {
  const { nodeId, newParentId, oldEdgeId, projectionId } = req.body;
  if (!nodeId || !newParentId || !projectionId) {
    return res.status(400).json({ error: 'nodeId, newParentId and projectionId required' });
  }
  const session = driver.session();
  try {
    const result = await session.executeWrite(async tx => {
      let oldEdge = null;
      let oldParentId = null;

      // 1. Read and delete old parent edge (if provided)
      if (oldEdgeId) {
        const oldEdgeResult = await tx.run(
          `MATCH (a:Node)-[r:RELATES {id: $oldEdgeId, projectionId: $projectionId}]->(b:Node)
           WHERE b.id = $nodeId
           RETURN r, a.id AS sourceId, b.id AS targetId`,
          { oldEdgeId, projectionId, nodeId },
        );
        if (oldEdgeResult.records.length === 0) throw new Error('old parent edge not found');
        const rec = oldEdgeResult.records[0];
        oldEdge = serializeConnectionEdge(rec.get('r'), rec.get('sourceId'), rec.get('targetId'));
        oldParentId = oldEdge.sourceId;
        await tx.run(
          `MATCH (:Node)-[r:RELATES {id: $oldEdgeId, projectionId: $projectionId}]->(:Node) DELETE r`,
          { oldEdgeId, projectionId },
        );
      }

      // 2. Cycle detection: newParentId must not be a descendant of nodeId
      const cycleCheck = await tx.run(
        `MATCH path = (n:Node {id: $nodeId})-[:RELATES*]->(np:Node {id: $newParentId})
         WHERE ALL(r IN relationships(path) WHERE r.projectionId = $projectionId)
         RETURN count(path) AS pathCount`,
        { nodeId, newParentId, projectionId },
      );
      const raw = cycleCheck.records[0]?.get('pathCount');
      const pathCount = typeof raw === 'number' ? raw : (raw?.toNumber?.() ?? 0);
      if (pathCount > 0) throw new Error('cycle detected: new parent is a descendant of the node');

      // 3. Create new edge, preserving type and properties from old edge
      const edgeType = oldEdge?.type ?? 'RELATES';
      const newEdgeResult = await tx.run(
        `MATCH (source:Node {id: $newParentId}), (target:Node {id: $nodeId})
         CREATE (source)-[edge:RELATES {projectionId: $projectionId}]->(target)
         SET edge.id = randomUUID(), edge.type = $type, edge.comment = $comment,
             edge.weight = $weight, edge.tags = $tags, edge.renderLabel = $renderLabel
         RETURN edge, source.id AS sourceId, target.id AS targetId`,
        {
          newParentId, nodeId, projectionId,
          type: edgeType,
          comment: oldEdge?.comment ?? '',
          weight: oldEdge?.weight ?? 1,
          tags: oldEdge?.tags ?? '',
          renderLabel: oldEdge?.renderLabel ?? '',
        },
      );
      const newRec = newEdgeResult.records[0];
      const newEdge = serializeConnectionEdge(newRec.get('edge'), newRec.get('sourceId'), newRec.get('targetId'));

      return { oldEdge, newEdge, oldParentId, newParentId };
    });
    res.json(result);
  } catch (err) {
    res.status(409).json({ error: err.message });
  } finally {
    await session.close();
  }
});

// Atomic edge swap for reparent undo/redo: delete one edge, create another with
// a specified stable id and properties. deleteEdgeId may be null (root undo:
// only the created edge is removed).
app.post('/edges/swap', async (req, res) => {
  const { deleteEdgeId, createEdge, projectionId } = req.body;
  if (!createEdge?.sourceId || !createEdge?.targetId || !projectionId) {
    return res.status(400).json({ error: 'createEdge.sourceId, createEdge.targetId and projectionId required' });
  }
  const session = driver.session();
  try {
    const result = await session.executeWrite(async tx => {
      if (deleteEdgeId) {
        await tx.run(
          `MATCH (:Node)-[r:RELATES {id: $deleteEdgeId, projectionId: $projectionId}]->(:Node) DELETE r`,
          { deleteEdgeId, projectionId },
        );
      }
      const createResult = await tx.run(
        `MATCH (source:Node {id: $sourceId}), (target:Node {id: $targetId})
         MERGE (source)-[edge:RELATES {projectionId: $projectionId}]->(target)
         ON CREATE SET edge.id = $edgeId, edge.type = $type, edge.comment = $comment,
                       edge.weight = $weight, edge.tags = $tags, edge.renderLabel = $renderLabel
         RETURN edge, source.id AS sourceId, target.id AS targetId`,
        {
          sourceId: createEdge.sourceId,
          targetId: createEdge.targetId,
          projectionId,
          edgeId: createEdge.id ?? crypto.randomUUID(),
          type: createEdge.type ?? 'RELATES',
          comment: createEdge.comment ?? '',
          weight: createEdge.weight ?? 1,
          tags: createEdge.tags ?? '',
          renderLabel: createEdge.renderLabel ?? '',
        },
      );
      const rec = createResult.records[0];
      return { edge: serializeConnectionEdge(rec.get('edge'), rec.get('sourceId'), rec.get('targetId')) };
    });
    res.json(result);
  } catch (err) {
    res.status(409).json({ error: err.message });
  } finally {
    await session.close();
  }
});

// Return every edge tag known to the graph, derived from the tags actually in
// use on RELATES edges (read-time derive — no separate EdgeTag vocabulary is
// maintained). Tags used in the requested Projection are listed first, mirroring
// the /edge-types convention. Edge tags are separate from node tags because they
// drive topology filtering.
app.get('/edge-tags', async (req, res) => {
  const { projectionId } = req.query;
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH ()-[r:RELATES]->()
       WHERE r.tags IS NOT NULL AND trim(r.tags) <> ''
       UNWIND split(r.tags, ',') AS rawTag
       WITH DISTINCT trim(rawTag) AS name
       WHERE name <> ''
       OPTIONAL MATCH ()-[projectionEdge:RELATES {projectionId: $projectionId}]->()
       WHERE projectionEdge.tags IS NOT NULL
         AND name IN [t IN split(projectionEdge.tags, ',') | trim(t)]
       WITH name, count(projectionEdge) AS currentProjectionCount
       RETURN name
       ORDER BY CASE WHEN currentProjectionCount > 0 THEN 0 ELSE 1 END, name`,
      { projectionId: projectionId ?? null },
    );
    res.json(result.records.map(record => record.get('name')));
  } finally { await session.close(); }
});

// 获取所有NodeType（名称+颜色+引用数，autocomplete候选）。
// instanceCount 统计经 [:OF_TYPE] 引用该类型的节点数，与 DELETE /node-types/:name
// 的引用守卫同源：前端据此为 count===0 的类型显示删除按钮，保证"显示可删"与"实际可删"一致。
app.get('/node-types', async (req, res) => {
  const { projectionId } = req.query;
  const session = driver.session();
  try {
    // 当提供 projectionId 时，按该 projection 内各 type 的节点数量降序排列，
    // 使当前工作区常用的 type 出现在选择器顶部。无 projectionId 时保持字母序。
    const query = projectionId
      ? `MATCH (nt:NodeType)
         OPTIONAL MATCH (n:Node)-[:OF_TYPE]->(nt)
         OPTIONAL MATCH (n)<-[:RENDERS]-(nl:NodeLayout)-[:APPEARS_IN]->(:Projection {id: $projectionId})
         RETURN nt.name as name, nt.color as color,
                count(DISTINCT n) as instanceCount,
                count(nl) as projectionCount
         ORDER BY projectionCount DESC, nt.name ASC`
      : `MATCH (nt:NodeType)
         OPTIONAL MATCH (n:Node)-[:OF_TYPE]->(nt)
         RETURN nt.name as name, nt.color as color, count(n) as instanceCount,
                0 as projectionCount
         ORDER BY nt.name ASC`;
    const result = await session.run(query, { projectionId: projectionId || null });
    const types = result.records.map(r => ({
      name: r.get('name'),
      color: r.get('color'),
      instanceCount: r.get('instanceCount').toNumber(),
      projectionCount: r.get('projectionCount').toNumber(),
    }));
    res.json(types);
  } finally {
    await session.close();
  }
});

// 创建新NodeType
app.post('/node-types', async (req, res) => {
  const { name, color } = req.body;
  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return res.status(400).json({ error: 'name is required' });
  }
  const session = driver.session();
  try {
    const result = await session.run(
      `MERGE (nt:NodeType {name: $name}) ON CREATE SET nt.color = $color ON MATCH SET nt.color = $color RETURN nt.name as name, nt.color as color`,
      { name: name.trim(), color: color || '#7b8cff' }
    );
    const record = result.records[0];
    res.json({ name: record.get('name'), color: record.get('color') });
  } finally {
    await session.close();
  }
});

// 修改NodeType名称或颜色
app.patch('/node-types/:name', async (req, res) => {
  const { name: oldName } = req.params;
  const { name: newName, color } = req.body;
  const session = driver.session();
  try {
    // 先检查是否存在
    const exists = await session.run(`MATCH (nt:NodeType {name: $oldName}) RETURN nt`, { oldName });
    if (exists.records.length === 0) {
      return res.status(404).json({ error: 'NodeType not found' });
    }
    const setClauses = [];
    const params = { oldName };
    if (newName !== undefined) { setClauses.push('nt.name = $newName'); params.newName = newName.trim(); }
    if (color !== undefined) { setClauses.push('nt.color = $color'); params.color = color; }
    if (setClauses.length === 0) return res.status(400).json({ error: 'no fields to update' });
    const result = await session.run(
      `MATCH (nt:NodeType {name: $oldName}) SET ${setClauses.join(', ')} RETURN nt.name as name, nt.color as color`,
      params
    );
    const record = result.records[0];
    res.json({ name: record.get('name'), color: record.get('color') });
  } finally {
    await session.close();
  }
});

// 删除NodeType（仅当没有节点引用时）
app.delete('/node-types/:name', async (req, res) => {
  const { name } = req.params;
  const session = driver.session();
  try {
    // 检查是否有节点引用此Type
    const refCheck = await session.run(
      `MATCH (n:Node)-[:OF_TYPE]->(nt:NodeType {name: $name}) RETURN count(n) as refCount`,
      { name }
    );
    const refCount = refCheck.records[0].get('refCount').toNumber();
    if (refCount > 0) {
      return res.status(409).json({ error: `Cannot delete: ${refCount} node(s) still reference this type` });
    }
    await session.run(`MATCH (nt:NodeType {name: $name}) DELETE nt`, { name });
    res.json({ deleted: true });
  } finally {
    await session.close();
  }
});

// 获取所有Tag名称（autocomplete候选）
app.get('/tags', async (req, res) => {
  const session = driver.session();
  try {
    const result = await session.run(`MATCH (t:Tag) RETURN t.name as name ORDER BY t.name`);
    const tags = result.records.map(r => r.get('name'));
    res.json(tags);
  } finally {
    await session.close();
  }
});

// 创建新Tag（MERGE保证幂等）
app.post('/tags', async (req, res) => {
  const { name } = req.body;
  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return res.status(400).json({ error: 'name is required' });
  }
  const session = driver.session();
  try {
    const result = await session.run(
      `MERGE (t:Tag {name: $name}) RETURN t.name as name`,
      { name: name.trim() }
    );
    res.json({ name: result.records[0].get('name') });
  } finally {
    await session.close();
  }
});

// ─── Projection CRUD ────────────────────────────────────────────────────────

// 获取所有Projection
app.get('/projections', async (req, res) => {
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (p:Projection) RETURN p.id as id, p.name as name, p.description as description, p.createdAt as createdAt,
              p.layout_type as layout_type,
              p.layout_family as layout_family,
              p.archived as archived,
              p.settings_parent_id as settings_parent_id,
              p.settings_overrides as settings_overrides
       ORDER BY p.createdAt`
    );
    const projections = result.records.map(projectionRecordToConfig);
    res.json(projections);
  } finally {
    await session.close();
  }
});

// Update Projection metadata. layout_type and layout_family are immutable after
// creation; inherited projection settings are updated only through
// /projections/:id/settings below. Mutable metadata: `name`（重命名）,
// `description`（概述/上下文）and `archived`（归档/恢复）；default projection 不可归档。
app.patch('/projections/:id', async (req, res) => {
  const { id } = req.params;
  const { layout_type, layout_family, archived, name, description } = req.body;
  if (layout_type !== undefined || layout_family !== undefined) {
    return res.status(400).json({ error: 'layout_type and layout_family are immutable after projection creation' });
  }
  if (archived === undefined && name === undefined && description === undefined) {
    return res.status(400).json({ error: 'no mutable fields provided; use /projections/:id/settings for settings changes' });
  }
  const setClauses = ['p.modifiedAt = datetime()'];
  const params = { id };
  if (archived !== undefined) {
    if (typeof archived !== 'boolean') {
      return res.status(400).json({ error: 'archived must be a boolean' });
    }
    if (id === 'default' && archived) {
      return res.status(400).json({ error: 'Cannot archive default projection' });
    }
    setClauses.push('p.archived = $archived');
    params.archived = archived;
  }
  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ error: 'name must be a non-empty string' });
    }
    setClauses.push('p.name = $name');
    params.name = name.trim();
  }
  if (description !== undefined) {
    if (typeof description !== 'string') {
      return res.status(400).json({ error: 'description must be a string' });
    }
    setClauses.push('p.description = $description');
    params.description = description.trim();
  }
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (p:Projection {id: $id})
       SET ${setClauses.join(', ')}
       RETURN p.id as id, p.name as name, p.description as description, p.createdAt as createdAt, p.layout_type as layout_type,
              p.layout_family as layout_family, p.archived as archived,
              p.settings_parent_id as settings_parent_id, p.settings_overrides as settings_overrides`,
      params
    );
    if (result.records.length === 0) return res.status(404).json({ error: 'projection not found' });
    res.json(projectionRecordToConfig(result.records[0]));
  } finally {
    await session.close();
  }
});

// Read the persistent Global Projection Settings Base. It is the hard root of
// every inheritance chain, separate from browser-local application settings.
app.get('/projection-settings/global', async (req, res) => {
  const session = driver.session();
  try {
    res.json({ id: GLOBAL_PROJECTION_SETTINGS_ID, settings: await readGlobalProjectionSettings(session) });
  } finally {
    await session.close();
  }
});

app.patch('/projection-settings/global', async (req, res) => {
  const { path, value } = req.body;
  if (!assertProjectionSettingsKey(path)) {
    return res.status(400).json({ error: 'unknown projection settings field' });
  }
  const session = driver.session();
  try {
    const current = await readGlobalProjectionSettings(session);
    const settings = { ...current, [path]: value };
    await session.run(
      `MERGE (c:GraphConfig {id: $id})
       SET c.projection_settings_base = $settings, c.modifiedAt = datetime()`,
      { id: GLOBAL_PROJECTION_SETTINGS_ID, settings: JSON.stringify(settings) }
    );
    res.json({ id: GLOBAL_PROJECTION_SETTINGS_ID, settings });
  } finally {
    await session.close();
  }
});

// Read raw local state and the server-resolved result for one Projection.
app.get('/projections/:id/settings', async (req, res) => {
  const session = driver.session();
  try {
    res.json(await getProjectionSettingsPayload(session, req.params.id));
  } catch (err) {
    res.status(err.message === 'projection not found' ? 404 : 409).json({ error: err.message });
  } finally {
    await session.close();
  }
});

// Projection settings writes are intent-based so inherited values are never
// accidentally materialized as local overrides.
app.patch('/projections/:id/settings', async (req, res) => {
  const { id } = req.params;
  const { operation, path, value, parentId } = req.body;
  const session = driver.session();
  try {
    const projections = await readProjectionSettingsGraph(session);
    const target = projections.get(id);
    if (!target) return res.status(404).json({ error: 'projection not found' });

    if (operation === 'setOverride' || operation === 'clearOverride') {
      if (!assertProjectionSettingsKey(path)) {
        return res.status(400).json({ error: 'unknown projection settings field' });
      }
      const nextOverrides = { ...target.settings_overrides };
      if (operation === 'setOverride') nextOverrides[path] = value;
      else delete nextOverrides[path];
      await session.run(
        `MATCH (p:Projection {id: $id})
         SET p.settings_overrides = $overrides, p.modifiedAt = datetime()`,
        { id, overrides: JSON.stringify(nextOverrides) }
      );
    } else if (operation === 'setParent') {
      if (parentId !== GLOBAL_PROJECTION_SETTINGS_ID && !projections.has(parentId)) {
        return res.status(400).json({ error: 'settings parent not found' });
      }
      if (parentId === id) return res.status(400).json({ error: 'a projection cannot inherit from itself' });

      // Follow the proposed parent chain. Reaching the target would form a cycle.
      const seen = new Set();
      let cursorId = parentId;
      while (cursorId !== GLOBAL_PROJECTION_SETTINGS_ID) {
        if (cursorId === id) return res.status(400).json({ error: 'settings inheritance cycle detected' });
        if (seen.has(cursorId)) return res.status(409).json({ error: 'existing settings inheritance cycle detected' });
        seen.add(cursorId);
        const cursor = projections.get(cursorId);
        if (!cursor) return res.status(400).json({ error: 'settings parent not found' });
        cursorId = cursor.settings_parent_id ?? GLOBAL_PROJECTION_SETTINGS_ID;
      }
      await session.run(
        `MATCH (p:Projection {id: $id})
         SET p.settings_parent_id = $parentId, p.modifiedAt = datetime()`,
        { id, parentId }
      );
    } else {
      return res.status(400).json({ error: 'unknown settings operation' });
    }

    res.json(await getProjectionSettingsPayload(session, id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    await session.close();
  }
});

// 创建新Projection
// layout_type 与 layout_family 是 projection 的不可变身份，只能在创建时指定
// （见 PATCH /projections/:id 的守卫）。
app.post('/projections', async (req, res) => {
  const { name, description, layout_type, layout_family, settings_overrides } = req.body;
  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return res.status(400).json({ error: 'name is required' });
  }
  if (layout_type !== 'manual' && layout_type !== 'schematic') {
    return res.status(400).json({ error: 'layout_type must be manual or schematic' });
  }
  const layoutType = layout_type;
  let family = null;
  if (layoutType === 'schematic') {
    if (!KNOWN_LAYOUT_FAMILIES.includes(layout_family)) {
      return res.status(400).json({ error: `schematic projection requires a known layout_family (${KNOWN_LAYOUT_FAMILIES.join('/')})` });
    }
    family = layout_family;
  } else if (layout_family !== undefined && layout_family !== null) {
    return res.status(400).json({ error: 'layout_family requires layout_type=schematic' });
  }
  // 可继承设置的初始值（如创建时选定的 direction/algo），逐 key 校验
  const seedOverrides = {};
  if (settings_overrides !== undefined) {
    if (settings_overrides === null || typeof settings_overrides !== 'object' || Array.isArray(settings_overrides)) {
      return res.status(400).json({ error: 'settings_overrides must be an object' });
    }
    for (const [key, value] of Object.entries(settings_overrides)) {
      if (!assertProjectionSettingsKey(key)) {
        return res.status(400).json({ error: `unknown projection settings field: ${key}` });
      }
      seedOverrides[key] = value;
    }
  }
  let id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  // 纯中日文等非 ASCII 名称会产生空 ID，此时使用随机标识符避免 corrupted projection
  if (!id) id = `proj-${crypto.randomBytes(8).toString('hex')}`;
  const session = driver.session();
  try {
    // 检查ID是否已存在
    const exists = await session.run(
      `MATCH (p:Projection {id: $id}) RETURN p`,
      { id }
    );
    if (exists.records.length > 0) {
      return res.status(409).json({ error: 'Projection with similar name already exists' });
    }
    const result = await session.run(
      `CREATE (p:Projection {id: $id, name: $name, description: $description, createdAt: datetime(), layout_type: $layoutType,
         layout_family: $family,
         settings_parent_id: $parentId, settings_overrides: $overrides})
       RETURN p.id as id, p.name as name, p.description as description, p.createdAt as createdAt, p.layout_type as layout_type,
              p.layout_family as layout_family,
              p.settings_parent_id as settings_parent_id, p.settings_overrides as settings_overrides`,
      { id, name: name.trim(), description: (description ?? '').trim(), layoutType, family, overrides: JSON.stringify(seedOverrides), parentId: GLOBAL_PROJECTION_SETTINGS_ID }
    );
    res.json(projectionRecordToConfig(result.records[0]));
  } finally {
    await session.close();
  }
});

// 删除Projection（不能删除default）
app.delete('/projections/:id', async (req, res) => {
  const { id } = req.params;
  if (id === 'default') {
    return res.status(400).json({ error: 'Cannot delete default projection' });
  }
  const session = driver.session();
  try {
    const targetResult = await session.run(
      `MATCH (p:Projection {id: $id}) RETURN p.settings_parent_id AS parentId`,
      { id }
    );
    if (targetResult.records.length === 0) return res.status(404).json({ error: 'projection not found' });
    const replacementParentId = targetResult.records[0].get('parentId') ?? GLOBAL_PROJECTION_SETTINGS_ID;
    // Preserve children by reconnecting them to the deleted Projection's own parent.
    await session.run(
      `MATCH (child:Projection {settings_parent_id: $id})
       SET child.settings_parent_id = $replacementParentId, child.modifiedAt = datetime()`,
      { id, replacementParentId }
    );
    // 删除投影节点及其所有关系
    await session.run(
      `MATCH (p:Projection {id: $id})
       DETACH DELETE p`,
      { id }
    );
    // 该投影下的边会被保留（因为边通过projectionId属性关联，不是关系）
    res.json({ deleted: true });
  } finally {
    await session.close();
  }
});

// 读取边：带projectionId查询该projection的边，不带则返回所有边（全局图用）
app.get('/edges', async (req, res) => {
  const { projectionId } = req.query;
  const session = driver.session();
  try {
    let query, params;
    if (projectionId) {
      query = `MATCH (a:Node)-[r:RELATES {projectionId: $projectionId}]->(b:Node)
               RETURN r, a.id as sourceId, b.id as targetId`;
      params = { projectionId };
    } else {
      query = `MATCH (a:Node)-[r:RELATES]->(b:Node)
               RETURN r, a.id as sourceId, b.id as targetId`;
      params = {};
    }
    const result = await session.run(query, params);
    // [DEBUG] 输出边总数和重复统计，排查刷新后边变粗的问题
    const edgeCount = result.records.length;
    const pairCounts = {};
    result.records.forEach(rec => {
      const sid = rec.get('sourceId');
      const tid = rec.get('targetId');
      const key = `${sid}->${tid}`;
      pairCounts[key] = (pairCounts[key] || 0) + 1;
    });
    const duplicates = Object.entries(pairCounts).filter(([, c]) => c > 1);
    console.log(`[DEBUG] edges: total=${edgeCount}, unique_pairs=${Object.keys(pairCounts).length}, duplicates=${duplicates.length}`);
    if (duplicates.length > 0) {
      console.log('[DEBUG] duplicate pairs:', duplicates.slice(0, 10).map(([k, c]) => `${k} x${c}`).join(', '));
    }
    const edges = result.records.map(rec => ({
      ...rec.get('r').properties,
      // weight 可能是 Neo4j Integer（{low,high}），必须 normalize 成 plain number，
      // 否则前端 Number(edge.weight) 得 NaN（与 serializeConnectionEdge 保持一致）。
      weight: normalizeNeoNumber(rec.get('r').properties.weight),
      sourceId: rec.get('sourceId'),
      targetId: rec.get('targetId'),
    }));
    // 统计重复边（用 logPairCounts/logDuplicates 避免和已有的 DEBUG 统计变量名冲突）
    const logPairCounts = {};
    edges.forEach(e => {
      const key = `${e.sourceId}→${e.targetId} (proj=${e.projectionId})`;
      logPairCounts[key] = (logPairCounts[key] || 0) + 1;
    });
    const logDuplicates = Object.entries(logPairCounts).filter(([, c]) => c > 1);
    if (logDuplicates.length > 0) {
      console.log(`[edges/GET] total=${edges.length}, duplicates=${logDuplicates.length}:`, logDuplicates.map(([k, c]) => `${k} x${c}`).join(' | '));
    } else {
      console.log(`[edges/GET] total=${edges.length}, no duplicates`);
    }
    res.json(edges);
  } finally {
    await session.close();
  }
});


// ─── Search API (AI/Preloader 专用，与前端 CRUD 分离) ─────────────────────
// 设计意图：为 AI 消费者提供 LOD 式的知识检索路径：
//   /search/projections → 概览有哪些视图
//   /search/projections/:id/overview → 某个视图的完整骨架（节点摘要 + 边）
//   /search/nodes/:id → 展开单个节点的完整内容 + 一跳邻居

// 1. Projection 概览：AI 的第一步——"有哪些视图，各有多大，分别是关于什么的"
app.get('/search/projections', async (req, res) => {
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (p:Projection)
       WHERE p.archived IS NULL OR p.archived = false
       OPTIONAL MATCH (nl:NodeLayout)-[:APPEARS_IN]->(p)
       RETURN p.id as id, p.name as name, p.description as description, p.layout_type as layout_type,
              p.createdAt as createdAt,
              count(nl) as nodeCount
       ORDER BY createdAt`
    );
    const projections = result.records.map(r => ({
      id: r.get('id'),
      name: r.get('name'),
      description: r.get('description') ?? '',
      layout_type: r.get('layout_type') ?? null,
      nodeCount: r.get('nodeCount').toNumber(),
    }));
    res.json(projections);
  } finally {
    await session.close();
  }
});

// 2. Projection 骨架：AI 的第二步——"这个 projection 里有什么，怎么连的"
//    返回所有节点的轻量索引（含 detail_length）+ 所有边
app.get('/search/projections/:id/overview', async (req, res) => {
  const { id } = req.params;
  const session = driver.session();
  try {
    // 验证 projection 存在，同时取 name/description 供 AI 上下文
    const projCheck = await session.run(
      `MATCH (p:Projection {id: $id}) RETURN p.id, p.name, p.description`, { id }
    );
    if (projCheck.records.length === 0) {
      return res.status(404).json({ error: 'projection not found' });
    }
    const projName = projCheck.records[0].get('p.name') ?? '';
    const projDescription = projCheck.records[0].get('p.description') ?? '';

    // 节点：轻量字段 + detail_length
    const nodesResult = await session.run(
      `MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node)
       MATCH (nl)-[:APPEARS_IN]->(p:Projection {id: $id})
       RETURN n.id as id, n.name as name, n.type as type,
              n.summary as summary, n.tags as tags,
              coalesce(size(n.detail), 0) as detail_length`,
      { id }
    );
    const nodes = nodesResult.records.map(r => ({
      id: r.get('id'),
      name: r.get('name'),
      type: r.get('type') ?? null,
      summary: r.get('summary') ?? '',
      tags: r.get('tags') ?? '',
      detail_length: r.get('detail_length').toNumber(),
    }));

    // 边：用节点名字表达关系，AI 不需要 UUID
    const edgesResult = await session.run(
      `MATCH (a:Node)-[r:RELATES {projectionId: $id}]->(b:Node)
       RETURN a.name as source, b.name as target, r.type as type`,
      { id }
    );
    const edges = edgesResult.records.map(r => ({
      source: r.get('source'),
      target: r.get('target'),
      type: r.get('type') ?? 'RELATES',
    }));

    res.json({ projection: { id, name: projName, description: projDescription }, nodes, edges });
  } finally {
    await session.close();
  }
});

// 3. 节点详情：AI 的第三步——"展开这个节点的完整内容"
//    返回完整字段 + detail + 一跳邻居（含方向和所属 projection）
app.get('/search/nodes/:id', async (req, res) => {
  const { id } = req.params;
  const session = driver.session();
  try {
    // 节点本体
    const nodeResult = await session.run(
      `MATCH (n:Node {id: $id})
       RETURN n.id as id, n.name as name, n.type as type,
              n.summary as summary, n.concept as concept,
              n.tags as tags, n.detail as detail,
              coalesce(size(n.detail), 0) as detail_length`,
      { id }
    );
    if (nodeResult.records.length === 0) {
      return res.status(404).json({ error: 'node not found' });
    }
    const r = nodeResult.records[0];
    const node = {
      id: r.get('id'),
      name: r.get('name'),
      type: r.get('type') ?? null,
      summary: r.get('summary') ?? '',
      concept: r.get('concept') ?? '',
      tags: r.get('tags') ?? '',
      detail: r.get('detail') ?? '',
      detail_length: r.get('detail_length').toNumber(),
    };

    // 一跳邻居（双向）——用名字，不用 ID
    const connResult = await session.run(
      `MATCH (n:Node {id: $id})-[r:RELATES]-(other:Node)
       RETURN other.name as target,
              r.type as edgeType, r.projectionId as projectionId,
              CASE WHEN startNode(r).id = $id THEN 'outgoing' ELSE 'incoming' END as direction`,
      { id }
    );
    const connections = connResult.records.map(cr => ({
      target: cr.get('target'),
      edgeType: cr.get('edgeType') ?? 'RELATES',
      projectionId: cr.get('projectionId') ?? null,
      direction: cr.get('direction'),
    }));

    res.json({ ...node, connections });
  } finally {
    await session.close();
  }
});

// ─── 备份 API ────────────────────────────────────────────────────────────

// 创建备份：全量导出 Neo4j 数据到 JSON 文件
// body.auto = true 时标记为自动备份，创建后执行 rotation 清理
// 备份期间锁定写操作，写操作自动排队等待
app.post('/backup', async (req, res) => {
  lockBackup();
  try {
    const auto = req.body?.auto === true;
    const backupData = await createBackup(driver, { auto });
    const { filename } = saveBackupToFile(backupData);
    // 自动备份创建后执行 rotation
    let rotated = null;
    if (auto) {
      rotated = rotateBackups();
      if (rotated && rotated.deleted > 0) {
      }
    }
    res.json({
      filename,
      nodeCount: backupData.nodeCount,
      edgeCount: backupData.edgeCount,
      createdAt: backupData.createdAt,
      auto,
      rotated: rotated?.deleted ?? 0,
    });
  } catch (err) {
    console.error('[backup] Create failed:', err);
    res.status(500).json({ error: err.message });
  } finally {
    unlockBackup();
  }
});

// 列出所有备份
app.get('/backup', (req, res) => {
  try {
    const backups = listBackups();
    res.json(backups);
  } catch (err) {
    console.error('[backup] List failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// 获取单个备份的元信息（不含完整数据，避免大文件传输）
app.get('/backup/:filename', (req, res) => {
  try {
    const data = readBackup(req.params.filename);
    const nodeLabels = ['Node', 'NodeLayout', 'NodeType', 'Tag', 'Projection'];
    const relTypes = ['RELATES', 'RENDERS', 'APPEARS_IN', 'OF_TYPE', 'TAGGED'];
    const labels = {};
    const relCounts = {};
    for (const l of nodeLabels) {
      if (data.data[l]) labels[l] = data.data[l].length;
    }
    for (const r of relTypes) {
      if (data.data[r]) relCounts[r] = data.data[r].length;
    }
    res.json({
      version: data.version,
      createdAt: data.createdAt,
      nodeCount: data.nodeCount,
      edgeCount: data.edgeCount,
      labels,
      relCounts,
    });
  } catch (err) {
    console.error('[backup] Read failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// 下载备份文件（完整 JSON）
app.get('/backup/:filename/download', (req, res) => {
  try {
    const data = readBackup(req.params.filename);
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.filename}"`);
    res.json(data);
  } catch (err) {
    console.error('[backup] Download failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// 从备份恢复：清空数据库 → 从备份重建（恢复期间锁定写操作）
app.post('/backup/:filename/restore', async (req, res) => {
  lockBackup();
  try {
    const backupData = readBackup(req.params.filename);
    const result = await restoreBackup(driver, backupData);
    res.json(result);
  } catch (err) {
    console.error('[backup] Restore failed:', err);
    res.status(500).json({ error: err.message });
  } finally {
    unlockBackup();
  }
});

// 删除备份
app.delete('/backup/:filename', (req, res) => {
  try {
    deleteBackup(req.params.filename);
    res.json({ deleted: true });
  } catch (err) {
    console.error('[backup] Delete failed:', err);
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, async () => {
  await verifyConnection();

  // 启动时自动备份（锁定写操作直到备份完成）
  lockBackup();
  try {
    const backupData = await createBackup(driver, { auto: true });
    const { filename } = saveBackupToFile(backupData);
    const rotated = rotateBackups();
    if (rotated && rotated.deleted > 0) {
    }
  } catch (err) {
    console.error('[backup] Startup auto backup failed:', err.message);
  } finally {
    unlockBackup();
  }
});
