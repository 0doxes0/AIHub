require('dotenv').config();
const neo4j = require('neo4j-driver');

const PROJECTION_ID = 'performance-1k-5k';
const PROJECTION_NAME = 'Performance · 1k nodes / 5k edges';
const NODE_PREFIX = `${PROJECTION_ID}:node:`;
const NODE_COUNT = 1000;
const EDGE_COUNT = 5000;
const CLUSTER_COUNT = 20;
const NODES_PER_CLUSTER = NODE_COUNT / CLUSTER_COUNT;
const HUB_COUNT = 10;
const SEED = 0x5eed1234;

const driver = neo4j.driver(
  process.env.NEO4J_URI,
  neo4j.auth.basic(process.env.NEO4J_USER, process.env.NEO4J_PASSWORD),
);

function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function buildNodes(random) {
  const types = ['system', 'mechanic', 'concept', 'reference'];
  const nodes = [];

  for (let index = 0; index < NODE_COUNT; index += 1) {
    const cluster = Math.floor(index / NODES_PER_CLUSTER);
    const clusterAngle = (cluster / CLUSTER_COUNT) * Math.PI * 2;
    const clusterRadius = 2600;
    const clusterX = Math.cos(clusterAngle) * clusterRadius;
    const clusterY = Math.sin(clusterAngle) * clusterRadius;
    const localAngle = random() * Math.PI * 2;
    const localRadius = 160 + Math.sqrt(random()) * 760;
    const isHub = index < HUB_COUNT;
    // A truncated rank distribution leaves many low-weight nodes without
    // creating near-zero visual points that only add render cost.
    const rank = index + 1;
    const weight = isHub
      ? 2.4 - index * 0.08
      : Math.max(0.35, Math.min(1.7, 0.35 + 1.35 / Math.pow(rank / HUB_COUNT, 0.42)));
    const type = types[cluster % types.length];

    nodes.push({
      id: `${NODE_PREFIX}${index}`,
      name: isHub ? `Backbone ${index + 1}` : `Cluster ${String(cluster + 1).padStart(2, '0')} · Node ${String(index % NODES_PER_CLUSTER + 1).padStart(2, '0')}`,
      type,
      summary: isHub
        ? `Backbone node ${index + 1} links multiple performance-test communities.`
        : `Synthetic performance-test node ${index + 1} in community ${cluster + 1}.`,
      summaryHtml: '',
      concept: '',
      detail: '',
      tags: `performance-test,cluster-${cluster + 1}${isHub ? ',backbone' : ''}`,
      cluster,
      x: clusterX + Math.cos(localAngle) * localRadius,
      y: clusterY + Math.sin(localAngle) * localRadius,
      weight,
      mobility: isHub ? 'fixed' : 'adaptive',
    });
  }

  return nodes;
}

function buildEdges(nodes, random) {
  const edges = [];
  const edgeKeys = new Set();
  const types = ['RELATES', 'SUPPORTS', 'INFLUENCES', 'REFERENCES'];
  const addEdge = (sourceIndex, targetIndex, type) => {
    if (sourceIndex === targetIndex) return false;
    const key = `${sourceIndex}:${targetIndex}`;
    if (edgeKeys.has(key)) return false;
    edgeKeys.add(key);
    edges.push({
      id: `${PROJECTION_ID}:edge:${edges.length}`,
      sourceId: nodes[sourceIndex].id,
      targetId: nodes[targetIndex].id,
      type,
      comment: '',
      weight: 1,
    });
    return true;
  };

  for (let hub = 0; hub < HUB_COUNT; hub += 1) {
    addEdge(hub, (hub + 1) % HUB_COUNT, 'SUPPORTS');
  }
  for (let cluster = 0; cluster < CLUSTER_COUNT; cluster += 1) {
    addEdge(cluster % HUB_COUNT, cluster * NODES_PER_CLUSTER + 1, 'INFLUENCES');
  }

  while (edges.length < EDGE_COUNT) {
    const sourceIndex = Math.floor(random() * NODE_COUNT);
    const sourceCluster = nodes[sourceIndex].cluster;
    const mode = random();
    let targetIndex;
    if (mode < 0.78) {
      targetIndex = sourceCluster * NODES_PER_CLUSTER + Math.floor(random() * NODES_PER_CLUSTER);
    } else if (mode < 0.92) {
      const offset = random() < 0.5 ? 1 : CLUSTER_COUNT - 1;
      const nearbyCluster = (sourceCluster + offset) % CLUSTER_COUNT;
      targetIndex = nearbyCluster * NODES_PER_CLUSTER + Math.floor(random() * NODES_PER_CLUSTER);
    } else {
      targetIndex = Math.floor(random() * HUB_COUNT);
    }
    addEdge(sourceIndex, targetIndex, types[Math.floor(random() * types.length)]);
  }

  return edges;
}

async function seedPerformanceProjection() {
  const random = createRandom(SEED);
  const nodes = buildNodes(random);
  const edges = buildEdges(nodes, random);
  const session = driver.session();

  try {
    await session.executeWrite(async tx => {
      await tx.run(
        `MATCH (a:Node)-[edge:RELATES {projectionId: $projectionId}]->(b:Node)
         DELETE edge`,
        { projectionId: PROJECTION_ID },
      );
      await tx.run(
        `MATCH (projection:Projection {id: $projectionId})
         OPTIONAL MATCH (projection)<-[:APPEARS_IN]-(layout:NodeLayout)
         DETACH DELETE layout, projection`,
        { projectionId: PROJECTION_ID },
      );
      await tx.run(
        `MATCH (node:Node)
         WHERE node.id STARTS WITH $nodePrefix
         DETACH DELETE node`,
        { nodePrefix: NODE_PREFIX },
      );

      await tx.run(
        `CREATE (projection:Projection {
           id: $projectionId,
           name: $projectionName,
           createdAt: datetime(),
            layout_type: 'manual',
            settings_parent_id: 'global',
           settings_overrides: '{}'
         })`,
        { projectionId: PROJECTION_ID, projectionName: PROJECTION_NAME },
      );
      await tx.run(
        `UNWIND $nodes AS input
         CREATE (node:Node {
           id: input.id, name: input.name, type: input.type,
           summary: input.summary, summaryHtml: input.summaryHtml,
           concept: input.concept, detail: input.detail, tags: input.tags,
           createdAt: datetime(), modifiedAt: datetime(),
           firstProjectionId: $projectionId, origin: 'performance-seed'
         })
         CREATE (layout:NodeLayout {
           id: randomUUID(), x: input.x, y: input.y,
           weight: input.weight, mobility: input.mobility,
           refx: null, refy: null, refStrength: null
         })
         CREATE (layout)-[:RENDERS]->(node)
         WITH node, layout
         MATCH (projection:Projection {id: $projectionId})
         CREATE (layout)-[:APPEARS_IN]->(projection)`,
        { nodes, projectionId: PROJECTION_ID },
      );
      await tx.run(
        `UNWIND $edges AS input
         MATCH (source:Node {id: input.sourceId}), (target:Node {id: input.targetId})
         CREATE (source)-[:RELATES {
           id: input.id, type: input.type, comment: input.comment,
           weight: input.weight, projectionId: $projectionId
         }]->(target)`,
        { edges, projectionId: PROJECTION_ID },
      );
    });

    console.log(`Seeded ${PROJECTION_ID}: ${nodes.length} nodes, ${edges.length} edges.`);
  } finally {
    await session.close();
    await driver.close();
  }
}

seedPerformanceProjection().catch(error => {
  console.error('Failed to seed performance projection:', error);
  process.exitCode = 1;
});
