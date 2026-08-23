const {driver} = require('./db');
const s = driver.session();
(async()=>{
  try {
    // 看 NodeLayout 和 Node 的 id 长什么样
    const r1 = await s.run('MATCH (nl:NodeLayout) RETURN nl.id as id LIMIT 3');
    const r2 = await s.run('MATCH (n:Node) RETURN n.id as id, n.name as name LIMIT 3');
    // 看 NodeLayout 有什么属性
    const r3 = await s.run('MATCH (nl:NodeLayout) RETURN keys(nl) as keys LIMIT 1');
  } catch(e) { console.error('ERROR:', e.message); }
  finally { await s.close(); process.exit(); }
})();
