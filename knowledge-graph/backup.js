/**
 * backup.js — Neo4j 知识图谱备份与恢复模块
 *
 * 备份策略：
 *   全量导出 Neo4j 中所有 Label 节点 + 所有关系类型到一个 JSON 文件。
 *   恢复时先清空数据库，再按备份重建全部节点和关系。
 *
 * 备份文件格式（v1）：
 * {
 *   version: 1,
 *   createdAt: ISO string,
 *   nodeCount: number,
 *   edgeCount: number,
 *   data: {
 *     Node: [...],          // :Node 节点
 *     NodeLayout: [...],    // :NodeLayout 节点
 *     NodeType: [...],      // :NodeType 节点
 *     Tag: [...],           // :Tag 节点
 *     Projection: [...],    // :Projection 节点
 *     GraphConfig: [...],   // 图级配置节点
 *     RELATES: [...],       // 边关系
 *     RENDERS: [...],       // NodeLayout -> Node
 *     APPEARS_IN: [...],    // NodeLayout -> Projection
 *     OF_TYPE: [...],       // Node -> NodeType
 *     TAGGED: [...]         // Node -> Tag
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');

const BACKUP_DIR = path.join(__dirname, 'backups');
const BACKUP_VERSION = 1;

// ── Neo4j 类型 → 原生 JS 类型 深度转换 ──────────────────────────────────
// 处理两种场景：
//   1. 导出时：Neo4j driver 返回的对象（有 toNumber/toStandardDate 方法）
//   2. 恢复旧备份时：JSON.parse 后的已序列化坏数据（纯 {low,high} 对象）
function neo4jToPlain(value) {
  if (value === null || value === undefined) return value;

  // Neo4j Integer（driver 对象） → number
  if (typeof value.toNumber === 'function') return value.toNumber();

  // Neo4j temporal（driver 对象，有 toStandardDate） → ISO string
  if (typeof value.toStandardDate === 'function') {
    return value.toStandardDate().toISOString();
  }

  // 已序列化的 Neo4j Integer：{low: number, high: number}
  // 用于恢复旧备份文件中嵌套的 temporal 字段
  if (typeof value === 'object' && value.constructor === Object
      && typeof value.low === 'number' && typeof value.high === 'number'
      && Object.keys(value).length === 2) {
    return value.high * 0x100000000 + value.low;
  }

  // 已序列化的 Neo4j DateTime/Date：包含 year/month/day/hour 等 {low,high} 字段
  if (typeof value === 'object' && value.constructor === Object
      && value.year && value.month && value.day
      && typeof value.year === 'object' && typeof value.year.low === 'number') {
    const y = value.year.low;
    const mo = value.month.low;
    const d = value.day.low;
    const h = value.hour ? value.hour.low : 0;
    const mi = value.minute ? value.minute.low : 0;
    const s = value.second ? value.second.low : 0;
    const ms = value.nanosecond ? Math.round(value.nanosecond.low / 1e6) : 0;
    return new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms)).toISOString();
  }

  // Array → 递归
  if (Array.isArray(value)) return value.map(neo4jToPlain);

  // Plain object → 递归
  if (typeof value === 'object' && value.constructor === Object) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = neo4jToPlain(v);
    }
    return out;
  }

  return value;
}

// ── 确保备份目录存在 ────────────────────────────────────────────────────
function ensureBackupDir() {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }
}

// ── 导出：从 Neo4j 全量读取所有数据 ────────────────────────────────────
async function createBackup(driver, { auto = false } = {}) {
  const session = driver.session();
  try {
    const data = {};

    // 1. 导出所有带 Label 的节点
    const labels = ['Node', 'NodeLayout', 'NodeType', 'Tag', 'Projection', 'GraphConfig'];
    for (const label of labels) {
      const result = await session.run(`MATCH (n:${label}) RETURN n`);
      data[label] = result.records.map(r => neo4jToPlain(r.get('n').properties));
    }

    // 2. 导出所有关系
    const relTypes = [
      { type: 'RELATES',    startLabel: 'Node',      endLabel: 'Node' },
      { type: 'RENDERS',    startLabel: 'NodeLayout', endLabel: 'Node' },
      { type: 'APPEARS_IN', startLabel: 'NodeLayout', endLabel: 'Projection' },
      { type: 'OF_TYPE',    startLabel: 'Node',      endLabel: 'NodeType' },
      { type: 'TAGGED',     startLabel: 'Node',      endLabel: 'Tag' },
    ];

    for (const rel of relTypes) {
      const result = await session.run(`
        MATCH (a:${rel.startLabel})-[r:${rel.type}]->(b:${rel.endLabel})
        RETURN a.id AS startId, b.id AS endId, properties(r) AS props
      `);
      data[rel.type] = result.records.map(r => ({
        startId: r.get('startId'),
        endId: r.get('endId'),
        props: neo4jToPlain(r.get('props') || {}),
      }));
    }

    // 3. 统计
    const nodeCount = labels.reduce((sum, l) => sum + (data[l]?.length || 0), 0);
    const edgeCount = relTypes.reduce((sum, r) => sum + (data[r.type]?.length || 0), 0);

    return {
      version: BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      auto,
      nodeCount,
      edgeCount,
      data,
    };
  } finally {
    await session.close();
  }
}

// ── 保存备份到文件 ──────────────────────────────────────────────────────
function saveBackupToFile(backupData) {
  ensureBackupDir();
  const timestamp = backupData.createdAt.replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
  const filename = `backup_${timestamp}.json`;
  const filepath = path.join(BACKUP_DIR, filename);
  fs.writeFileSync(filepath, JSON.stringify(backupData, null, 2), 'utf-8');
  return { filename, filepath };
}

// ── 列出所有备份 ────────────────────────────────────────────────────────
function listBackups() {
  ensureBackupDir();
  const files = fs.readdirSync(BACKUP_DIR)
    .filter(f => f.startsWith('backup_') && f.endsWith('.json'))
    .sort()
    .reverse(); // 最新的在前

  return files.map(f => {
    const filepath = path.join(BACKUP_DIR, f);
    const stat = fs.statSync(filepath);
    // 读取备份头部以获取 auto 标记（只读前 200 字符，避免大文件全量解析）
    let auto = false;
    try {
      const fd = fs.openSync(filepath, 'r');
      const buf = Buffer.alloc(200);
      fs.readSync(fd, buf, 0, 200, 0);
      fs.closeSync(fd);
      const head = buf.toString('utf-8');
      const m = head.match(/"auto"\s*:\s*(true|false)/);
      if (m) auto = m[1] === 'true';
    } catch (_) {}
    return {
      filename: f,
      size: stat.size,
      createdAt: stat.mtime.toISOString(),
      auto,
    };
  });
}

// ── 阶梯式 Rotation：清理旧的自动备份 ──────────────────────────────────
// 保留策略：
//   最近 24 小时 → 保留所有
//   最近 7 天    → 每天保留 1 个（当天最新的）
//   更早的        → 每周保留 1 个（该周最新的）
// 手动备份（auto=false）永远不删。
function rotateBackups() {
  ensureBackupDir();
  const now = Date.now();
  const HOUR = 3600_000;
  const DAY = 86400_000;

  // 收集所有自动备份，按时间排序（最新在前）
  const files = listBackups()
    .filter(b => b.auto)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  if (files.length <= 1) return; // 0 或 1 个不删

  const toDelete = [];

  // 标记哪些要保留
  const keep = new Set();
  keep.add(files[0].filename); // 最新的永远保留

  for (const f of files) {
    const age = now - new Date(f.createdAt).getTime();

    if (age < 24 * HOUR) {
      // 最近 24 小时：全部保留
      keep.add(f.filename);
    } else if (age < 7 * DAY) {
      // 最近 7 天：每天保留 1 个（按日期分组，保留每天最新的）
      const dateKey = f.createdAt.slice(0, 10); // YYYY-MM-DD
      const dayKey = `day:${dateKey}`;
      if (!keep.has(dayKey)) {
        keep.add(dayKey);
        keep.add(f.filename);
      }
    } else {
      // 更早：每周保留 1 个（按年周分组）
      const d = new Date(f.createdAt);
      const weekKey = `week:${d.getFullYear()}-W${String(Math.floor((d - new Date(d.getFullYear(), 0, 1)) / (7 * DAY)) + 1).padStart(2, '0')}`;
      if (!keep.has(weekKey)) {
        keep.add(weekKey);
        keep.add(f.filename);
      }
    }
  }

  // 删除不在 keep 集合中的自动备份
  for (const f of files) {
    if (!keep.has(f.filename)) {
      toDelete.push(f);
    }
  }

  for (const f of toDelete) {
    try {
      const filepath = path.join(BACKUP_DIR, f.filename);
      fs.unlinkSync(filepath);
    } catch (err) {
      console.error(`[backup] Failed to delete ${f.filename}:`, err.message);
    }
  }

  return { deleted: toDelete.length };
}

// ── 读取备份文件内容 ────────────────────────────────────────────────────
function readBackup(filename) {
  const filepath = path.join(BACKUP_DIR, filename);
  if (!fs.existsSync(filepath)) {
    throw new Error(`Backup not found: ${filename}`);
  }
  return JSON.parse(fs.readFileSync(filepath, 'utf-8'));
}

// ── 删除备份文件 ────────────────────────────────────────────────────────
function deleteBackup(filename) {
  const filepath = path.join(BACKUP_DIR, filename);
  if (!fs.existsSync(filepath)) {
    throw new Error(`Backup not found: ${filename}`);
  }
  fs.unlinkSync(filepath);
}

// ── 恢复：清空数据库 → 从备份重建 ─────────────────────────────────────
// 备份文件可能由旧版本创建，包含未转换的 Neo4j temporal/Integer 对象，
// 因此恢复时对所有数据再过一遍 neo4jToPlain 做防御性 normalize。
async function restoreBackup(driver, backupData) {
  const session = driver.session();
  try {
    const { data } = backupData;

    // 1. 清空整个数据库（在事务中执行）
    await session.run('MATCH (n) DETACH DELETE n');

    // 2. 按 Label 批量重建节点
    const labelOrder = ['GraphConfig', 'Projection', 'NodeType', 'Tag', 'Node', 'NodeLayout'];
    for (const label of labelOrder) {
      const nodes = data[label] || [];
      if (nodes.length === 0) continue;

      // 分批写入，避免单次查询过大
      const BATCH = 100;
      for (let i = 0; i < nodes.length; i += BATCH) {
        const batch = nodes.slice(i, i + BATCH).map(neo4jToPlain);
        await session.run(
          `UNWIND $nodes AS props CREATE (n:${label}) SET n = props`,
          { nodes: batch }
        );
      }
    }

    // 3. 重建关系
    const relDefs = [
      { key: 'RELATES',    cypher: `(a:Node)-[r:RELATES]->(b:Node)` },
      { key: 'RENDERS',    cypher: `(a:NodeLayout)-[r:RENDERS]->(b:Node)` },
      { key: 'APPEARS_IN', cypher: `(a:NodeLayout)-[r:APPEARS_IN]->(b:Projection)` },
      { key: 'OF_TYPE',    cypher: `(a:Node)-[r:OF_TYPE]->(b:NodeType)` },
      { key: 'TAGGED',     cypher: `(a:Node)-[r:TAGGED]->(b:Tag)` },
    ];

    for (const rel of relDefs) {
      const rels = data[rel.key] || [];
      if (rels.length === 0) continue;

      const BATCH = 100;
      for (let i = 0; i < rels.length; i += BATCH) {
        const batch = rels.slice(i, i + BATCH).map(r => ({
          startId: r.startId,
          endId: r.endId,
          props: neo4jToPlain(r.props || {}),
        }));
        await session.run(
          `UNWIND $rels AS rel
           MATCH (a {id: rel.startId}), (b {id: rel.endId})
           CREATE (a)-[r:${rel.key}]->(b)
           SET r = rel.props`,
          { rels: batch }
        );
      }
    }

    // 4. 验证恢复结果
    const countResult = await session.run('MATCH (n) RETURN count(n) AS count');
    const totalCount = countResult.records[0].get('count').toNumber();

    return {
      success: true,
      restored: {
        nodes: (data.Node?.length || 0) + (data.NodeLayout?.length || 0) +
               (data.NodeType?.length || 0) + (data.Tag?.length || 0) +
                (data.Projection?.length || 0) + (data.GraphConfig?.length || 0),
        edges: (data.RELATES?.length || 0) + (data.RENDERS?.length || 0) +
               (data.APPEARS_IN?.length || 0) + (data.OF_TYPE?.length || 0) +
               (data.TAGGED?.length || 0),
        totalNodesInDb: totalCount,
      },
    };
  } finally {
    await session.close();
  }
}

module.exports = {
  createBackup,
  saveBackupToFile,
  listBackups,
  readBackup,
  deleteBackup,
  restoreBackup,
  rotateBackups,
  BACKUP_DIR,
};
