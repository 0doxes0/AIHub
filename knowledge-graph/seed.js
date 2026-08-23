require('dotenv').config();
const neo4j = require('neo4j-driver');

const driver = neo4j.driver(
  process.env.NEO4J_URI,
  neo4j.auth.basic(process.env.NEO4J_USER, process.env.NEO4J_PASSWORD)
);

// Type预设颜色
const TYPE_COLORS = {
  system: '#a78bfa',
  mechanic: '#7b8cff',
  'enemy-type': '#f87171',
};

const nodes = [
  {
    id: 'combat',
    name: '战斗',
    type: 'system',
    summary: '玩家被发现或手动触发后进入的对抗状态，涵盖侦查、走位、攻击、噪音管理四个并行维度，以及驱动战场规模变化的底层机制。',
    concept: '战斗不是一个单纯的DPS检验，而是一个信息、空间和资源的动态管理问题。玩家在战斗中同时需要处理多个并行的决策层：持续收集战场信息、管理自身位置与惯性、选择输出方式、控制噪音对周边环境的影响。这四个维度相互制约，例如高频攻击提升输出但放大噪音，而噪音直接驱动热力图变化从而改变战场规模。战斗的结果不只取决于当下的胜负，还会通过热力图和注意度对后续探索产生持续影响。',
    detail: '# 战斗机制详细分析\n\n## 核心公式\n\n战斗效能可以用以下公式近似表示：\n\n$$E = \\frac{D \\times S}{N + 1}$$\n\n其中：\n- $E$ = 战斗效能\n- $D$ = 每秒伤害输出\n- $S$ = 生存能力系数\n- $N$ = 噪音等级\n\n## 代码示例\n\n以下是战斗系统的核心循环伪代码：\n\n```python\ndef combat_loop(player, enemies):\n    """战斗主循环"""\n    while player.alive and enemies:\n        # 1. 信息收集阶段\n        intel = gather_intelligence(enemies)\n        \n        # 2. 决策阶段\n        action = decide_action(player, intel)\n        \n        # 3. 执行阶段\n        result = execute_action(player, action)\n        \n        # 4. 噪音管理\n        noise_level = calculate_noise(action)\n        update_heatmap(noise_level)\n        \n        # 5. 状态更新\n        player.update_status(result)\n        enemies = filter_alive(enemies)\n    \n    return evaluate_outcome(player, enemies)\n```\n\n## 数学推导\n\n噪音衰减遵循指数规律：\n\n$$N(t) = N_0 \\cdot e^{-\\lambda t}$$\n\n其中$\\lambda$是环境衰减系数。\n\n## 策略建议\n\n### 低噪音策略\n- 优先使用**近战处决**\n- 利用`消音武器`\n- 避免同时与多个敌人交战\n\n### 高噪音策略\n- 速战速决\n- 提前规划撤退路线\n- 准备应对增援\n\n## 关键要点\n\n1. **信息优势** > 火力优势\n2. **噪音管理**是长期生存的关键\n3. **走位**比射击精度更重要\n4. **资源管理**决定持续作战能力',
    tags: 'combat,core-system,pacing',
    weight: 2.0,
  },
  {
    id: 'scouting',
    name: '持续侦查',
    type: 'mechanic',
    summary: '战斗过程中玩家主动收集动态战场信息的行为，包括敌人增援方向、敌人组成及其模块配置。',
    concept: '侦查不在战斗开始前结束，而是贯穿整个交战过程。战场是动态的，增援可能来自背后，敌人的模块组成直接影响策略选择。玩家需要在处理眼前威胁的同时保持对战场全局的感知，这要求注意力的分配和对信息优先级的判断。',
    tags: 'combat,information,awareness',
    weight: 0.6,
  },
  {
    id: 'movement',
    name: '走位',
    type: 'mechanic',
    summary: '玩家在战斗中管理自身空间位置、机体惯性和角度的核心操作，直接影响生存能力和射击精度。',
    concept: '俯视角下走位的信息密度更高，玩家能更清晰地感知自身与敌人的相对位置。走位需要同时处理多个约束：躲避蠕虫攻击、调整射击角度、管理机体惯性、确保有掩体和退路。走位表现还直接影响射击精度，这意味着移动中射击和静止射击之间存在实质性的策略取舍。',
    tags: 'combat,movement,skill',
    weight: 0.6,
  },
  {
    id: 'attack',
    name: '攻击',
    type: 'mechanic',
    summary: '玩家的近战与远程两种输出方式，各有适用场景、风险结构和策略深度。',
    concept: '近战作为永恒的fallback选项，其核心风险在于蠕虫同样倾向近身，进入近战意味着主动进入对方的威胁范围。近战的优势是无限耐久和稳定伤害，适合动作素养高的玩家。远程武器构成一个策略空间：手枪依赖暴击凹点位、冲锋枪是手枪的上替但暴击更不稳定、霰弹枪和弩有穿甲能力但资源稀缺。武器选择和技能搭配之间存在协同关系，例如近战击晕接手枪处决这条链路需要特定技能支撑。',
    tags: 'combat,weapons,strategy',
    weight: 0.6,
  },
  {
    id: 'noise',
    name: '噪音管理',
    type: 'mechanic',
    summary: '玩家通过控制战斗行为产生的噪音频率和强度来管理蠕虫的吸引范围和战场规模。',
    concept: '噪音分高频和低频两种，高频直接吸引附近蠕虫，低频影响远处蠕虫的刷出并驱动热力图变化。战斗的噪音烈度是可以被玩家主动控制的变量，干净利落的击杀与拉锯战产生的噪音量级完全不同，带来的后果也截然不同。在资源不充裕的前中期，能否控制噪音决定了战场是否会失控升级。',
    tags: 'combat,noise,heatmap,strategy',
    weight: 0.6,
  },
  {
    id: 'heatmap',
    name: '热力图',
    type: 'mechanic',
    summary: '记录蠕虫在地图各区域密度分布的动态系统，由玩家噪音驱动上升、由击杀驱动下降，决定该区域蠕虫的刷出强度。',
    concept: '热力图是蠕虫种群分布的实时场，而不是静态的预设刷怪点。它的守恒性意味着蠕虫总量有限，玩家在一个区域的持续清理会使该区域中短期内变得更安全。这个机制使得战斗行为具有地图层面的持久后果，同时也是噪音管理策略的底层依据——玩家制造的噪音不只影响当下的战斗，还会改变整个区域的长期危险程度。',
    tags: 'world-simulation,spawning,heatmap,noise',
    weight: 0.7,
  },
  {
    id: 'awareness',
    name: '注意度',
    type: 'mechanic',
    summary: '隐性的全局威胁指数，随玩家探索进展、战斗行为和剧情突破累积，决定大群是否被吸引到玩家位置。',
    concept: '注意度对玩家不透明，但它的后果是可感知的——大群的行为是其最直接的表达。注意度通过探索进展、战斗频率、对哨兵的威胁以及剧情节点增加，通过睡眠和消灭大群降低。它在机制层面充当了游戏节奏的调速器：注意度过高时玩家被迫应对大群威胁，无法自由探索；消灭大群后注意度清零带来一段安全窗口期。',
    tags: 'world-simulation,pacing,threat,stealth',
    weight: 0.7,
  },
  {
    id: 'swarm',
    name: '大群',
    type: 'enemy-type',
    summary: '以群落形式在地图间游荡的中等规模蠕虫集群，被注意度吸引，构成游戏中节奏的核心压力事件。',
    concept: '大群不依赖热力图刷出，而是作为独立实体在地图上游荡，这使得热力图清零也无法排除大群威胁。每个大群有固定且独特的战斗风格，不受普通蠕虫模组词条影响，需要针对性策略应对，参考XCOM2天选者设计。击败大群会大幅降低注意度并带来大量资源，以及一段蠕虫回避期。',
    tags: 'enemy,pacing,mid-boss,threat',
    weight: 0.7,
  },
  {
    id: 'omega',
    name: '超大集群Omega',
    type: 'enemy-type',
    summary: '全地图游荡的极端规模蠕虫集群，无法被战胜，作为持续的背景威胁存在，可被预警和回避。',
    concept: 'Omega的设计意图是looming threat而非可解决的战斗目标，规模使其在前中期完全超出玩家战斗能力范围。但规模同时带来可预测性——噪声特征明显，对讲机可以预警。Omega在重启发电机任务节点中作为需要集体应对的危机事件，在日常探索中作为迫使玩家保持低调的宏观压力。',
    tags: 'enemy,threat,narrative,pacing',
    weight: 0.8,
  },
];

const edges = [
  { sourceId: 'combat', targetId: 'scouting',  type: 'CONTAINS',      comment: '战斗的四个并行维度之一' },
  { sourceId: 'combat', targetId: 'movement',  type: 'CONTAINS',      comment: '战斗的四个并行维度之一' },
  { sourceId: 'combat', targetId: 'attack',    type: 'CONTAINS',      comment: '战斗的四个并行维度之一' },
  { sourceId: 'combat', targetId: 'noise',     type: 'CONTAINS',      comment: '战斗的四个并行维度之一' },
  { sourceId: 'combat', targetId: 'heatmap',   type: 'CONTAINS',      comment: '战斗构成的底层机制' },
  { sourceId: 'combat', targetId: 'awareness', type: 'CONTAINS',      comment: '战斗构成的底层机制' },
  { sourceId: 'combat', targetId: 'swarm',     type: 'CONTAINS',      comment: '战斗构成的底层机制' },
  { sourceId: 'combat', targetId: 'omega',     type: 'CONTAINS',      comment: '战斗构成的底层机制' },
  { sourceId: 'noise',  targetId: 'heatmap',   type: 'DRIVES',        comment: '玩家噪音是热力图变化的主要输入' },
  { sourceId: 'attack', targetId: 'noise',     type: 'AFFECTS',       comment: '武器选择直接决定噪音烈度' },
  { sourceId: 'awareness', targetId: 'swarm',  type: 'ATTRACTS',      comment: '高注意度吸引大群向玩家位置移动' },
  { sourceId: 'awareness', targetId: 'omega',  type: 'ATTRACTS',      comment: '高注意度增加Omega出现概率' },
  { sourceId: 'swarm',  targetId: 'awareness', type: 'REDUCES',       comment: '击败大群显著降低注意度' },
  { sourceId: 'heatmap', targetId: 'swarm',    type: 'DISTINCT_FROM', comment: '大群独立于热力图机制之外游荡' },
];

async function seed() {
  const session = driver.session();
  try {
    // 清除所有旧数据：Node, NodeLayout, NodeType, Tag, Projection 及所有关系
    await session.run('MATCH (n) DETACH DELETE n');

    // 创建 default Projection
    await session.run(
      `CREATE (p:Projection {id: 'default', name: 'Default Projection', createdAt: datetime(), layout_type: 'manual'})`
    );

    // 收集所有唯一的 type 和 tags，创建 NodeType 和 Tag 节点
    const allTypes = [...new Set(nodes.map(n => n.type))];
    const allTags = [...new Set(nodes.flatMap(n => n.tags.split(',').map(t => t.trim()).filter(Boolean)))];

    // 创建 NodeType 节点
    for (const typeName of allTypes) {
      const color = TYPE_COLORS[typeName] ?? '#7b8cff';
      await session.run(
        `CREATE (nt:NodeType {name: $name, color: $color})`,
        { name: typeName, color }
      );
    }

    // 创建 Tag 节点
    for (const tagName of allTags) {
      await session.run(
        `CREATE (t:Tag {name: $name})`,
        { name: tagName }
      );
    }

    // 创建 Node 节点 + NodeLayout + 关系
    // 坐标用圆形分布，中心在屏幕中央
    const centerX = 960;
    const centerY = 540;
    const radius = 400;
    const angleStep = (2 * Math.PI) / nodes.length;

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const angle = i * angleStep;
      const x = centerX + radius * Math.cos(angle);
      const y = centerY + radius * Math.sin(angle);

      // 创建 Node（type 和 tags 是前端实际消费的节点字段）
      await session.run(
        `CREATE (node:Node {
          id: $id, name: $name, type: $type,
          summary: $summary, concept: $concept, detail: $detail,
          tags: $tags,
          createdAt: datetime()
        })`,
        { ...n, detail: n.detail ?? null }
      );

      // 创建 NodeLayout
      await session.run(
        `CREATE (nl:NodeLayout {
          id: randomUUID(), x: $x, y: $y,
          refx: null, refy: null,
          mobility: 'adaptive', weight: $weight,
          createdAt: datetime()
        })`,
        { x, y, weight: n.weight ?? 0.6 }
      );

      // 建立 NodeLayout -[:RENDERS]-> Node
      await session.run(
        `MATCH (nl:NodeLayout {x: $x, y: $y}), (node:Node {id: $id})
         CREATE (nl)-[:RENDERS]->(node)`,
        { x, y, id: n.id }
      );

      // 建立 NodeLayout -[:APPEARS_IN]-> Projection
      await session.run(
        `MATCH (nl:NodeLayout {x: $x, y: $y}), (p:Projection {id: 'default'})
         CREATE (nl)-[:APPEARS_IN]->(p)`,
        { x, y }
      );

      // 建立 Node -[:OF_TYPE]-> NodeType
      await session.run(
        `MATCH (node:Node {id: $id}), (nt:NodeType {name: $type})
         CREATE (node)-[:OF_TYPE]->(nt)`,
        { id: n.id, type: n.type }
      );

      // 建立 Node -[:TAGGED]-> Tag
      const tagNames = n.tags.split(',').map(t => t.trim()).filter(Boolean);
      for (const tagName of tagNames) {
        await session.run(
          `MATCH (node:Node {id: $id}), (t:Tag {name: $tagName})
           CREATE (node)-[:TAGGED]->(t)`,
          { id: n.id, tagName }
        );
      }

    }

    // 创建边
    for (const e of edges) {
      await session.run(
        `MATCH (a:Node {id: $sourceId}), (b:Node {id: $targetId})
         CREATE (a)-[r:RELATES {id: randomUUID(), type: $type, comment: $comment, projectionId: 'default'}]->(b)`,
        e
      );
    }

    // ══════════════════════════════════════════════════════════════════
    // Hierarchy Projection（纯树结构，每个节点只有一个 parent）
    // ══════════════════════════════════════════════════════════════════
    await session.run(
      `CREATE (p:Projection {id: 'hierarchy', name: 'Hierarchy', createdAt: datetime(),
          layout_type: 'schematic', layout_family: 'hierarchy',
          external_source: 'seed', external_id: 'hierarchy',
          settings_parent_id: 'global',
          settings_overrides: '{"direction":"LR","spacing":80,"algo":"tree","relTypeMapping":{"CONTAINS":"parent-child","DRIVES":"parent-child","AFFECTS":"parent-child","ATTRACTS":"parent-child","REDUCES":"parent-child","DISTINCT_FROM":"ignore"}}'})`
    );

    const hierarchyNodes = [
      { id: 'comp', name: '计算机科学', type: 'system', weight: 2.0, summary: '计算机科学的核心领域' },
      { id: 'data', name: '数据', type: 'system', weight: 1.0, summary: '数据的处理与管理' },
      { id: 'algo', name: '算法', type: 'system', weight: 1.0, summary: '算法的设计与分析' },
      { id: 'vis', name: '可视化', type: 'mechanic', weight: 0.8, summary: '数据可视化技术' },
      { id: 'collect', name: '采集', type: 'mechanic', weight: 0.6, summary: '数据采集方法' },
      { id: 'store', name: '存储', type: 'mechanic', weight: 0.6, summary: '数据存储技术' },
      { id: 'sort', name: '排序', type: 'mechanic', weight: 0.7, summary: '排序算法' },
      { id: 'search', name: '搜索', type: 'mechanic', weight: 0.7, summary: '搜索算法' },
      { id: 'graph', name: '图算法', type: 'mechanic', weight: 0.7, summary: '图论算法' },
      { id: 'quick', name: '快速排序', type: 'mechanic', weight: 0.5, summary: '分治排序算法' },
      { id: 'merge', name: '归并排序', type: 'mechanic', weight: 0.5, summary: '稳定排序算法' },
      { id: 'bsearch', name: '二分查找', type: 'mechanic', weight: 0.5, summary: '有序集合搜索' },
      { id: 'lsearch', name: '线性查找', type: 'mechanic', weight: 0.5, summary: '无序集合搜索' },
      { id: 'bfs', name: '广度优先', type: 'mechanic', weight: 0.5, summary: 'BFS遍历' },
      { id: 'dfs', name: '深度优先', type: 'mechanic', weight: 0.5, summary: 'DFS遍历' },
      { id: 'plot', name: '绘图', type: 'mechanic', weight: 0.5, summary: '数据绘制' },
      { id: 'anim', name: '动画', type: 'mechanic', weight: 0.5, summary: '动画渲染' },
    ];

    // 创建 Hierarchy 节点 + NodeLayout
    for (const n of hierarchyNodes) {
      await session.run(
        `CREATE (node:Node {id: $id, name: $name, type: $type, summary: $summary,
           concept: '', detail: '', tags: '', createdAt: datetime(),
           external_source: 'seed', external_id: $id})
         CREATE (nl:NodeLayout {id: randomUUID(), x: 0, y: 0, weight: $weight, mobility: 'adaptive'})
         CREATE (nl)-[:RENDERS]->(node)
         WITH node, nl
         MATCH (p:Projection {id: 'hierarchy'})
         CREATE (nl)-[:APPEARS_IN]->(p)
         WITH node
         MATCH (nt:NodeType {name: $type})
         CREATE (node)-[:OF_TYPE]->(nt)`,
        { id: n.id, name: n.name, type: n.type, summary: n.summary, weight: n.weight }
      );
    }

    // 创建 Hierarchy 边（纯树，每个节点只有一个 parent）
    const hierarchyEdges = [
      ['comp', 'data'],
      ['comp', 'algo'],
      ['comp', 'vis'],
      ['data', 'collect'],
      ['data', 'store'],
      ['algo', 'sort'],
      ['algo', 'search'],
      ['algo', 'graph'],
      ['sort', 'quick'],
      ['sort', 'merge'],
      ['search', 'bsearch'],
      ['search', 'lsearch'],
      ['graph', 'bfs'],
      ['graph', 'dfs'],
      ['vis', 'plot'],
      ['vis', 'anim'],
    ];

    for (const [src, tgt] of hierarchyEdges) {
      await session.run(
        `MATCH (a:Node {id: $sourceId}), (b:Node {id: $targetId})
         CREATE (a)-[r:RELATES {id: randomUUID(), type: 'CONTAINS', comment: '', projectionId: 'hierarchy',
           external_source: 'seed', external_id: $externalId}]->(b)`,
        { sourceId: src, targetId: tgt, externalId: `${src}->${tgt}:CONTAINS` }
      );
    }

  } finally {
    await session.close();
    await driver.close();
  }
}

seed();
