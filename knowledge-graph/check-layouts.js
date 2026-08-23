const {driver} = require('./db');
driver.session().run(`
  MATCH (nl:NodeLayout)-[:RENDERS]->(n:Node)
  MATCH (nl)-[:APPEARS_IN]->(p:Projection)
  RETURN n.id as nodeId, n.name as name, p.id as projId, nl.x as x, nl.y as y
  ORDER BY p.id, n.name
`).then(r => {
  r.records.forEach(rec => {
    const x = rec.get('x');
    const y = rec.get('y');
  });
  driver.close();
}).catch(e => { console.error(e.message); driver.close(); });
