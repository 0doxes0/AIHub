// ─── LOD 视觉阈值 ────────────────────────────────────────────────────────────
// effectiveZoom = k * (bias + weight^densityGamma * multiplier)，参数来自 resolvedProjectionSettings
// CLIP_MAX 必须 < LOD4_MAX，保证节点经过 LOD4 小点阶段后才消失
// 改这里控制在什么缩放级别切换渲染模式
export const LOD_THRESHOLDS = {
  CLIP_MAX: 0.06,   // 低于此值不渲染（LOD5+），必须 < LOD4_MAX
  LOD4_MAX: 0.12,   // 低于此值只渲染小点
  LOD3_MAX: 0.45,   // 低于此值渲染点+标题文字
  LOD2_MAX: 1.1,    // 低于此值渲染标题展开+hover摘要舱，超过进LOD1大卡片
};

// ─── 动画速度 ─────────────────────────────────────────────────────────────────
// 所有speed值是以60 FPS为视觉基准的每帧插值步长 (0~1)，越大过渡越快。
// renderer会按实际rAF间隔换算，60 FPS时保持这些值原有的视觉速度。
export const ANIM = {
  LOD2_SPEED: 0.04,
  LOD1_SPEED: 0.04,
  HOVER_SPEED: 0.04,
  NOISE_SPEED: 0.0008,          // 环境噪声位移的时间推进速度
  NOISE_AMP_LOD4: 0.8,          // 各LOD下噪声位移的像素幅度（世界坐标）
  NOISE_AMP_LOD3: 5.0,
  NOISE_AMP_LOD2: 2.0,
  TEXT_APPEAR_THRESHOLD: 0.6,   // LOD2展开到多少比例后文字开始淡入
  LOD0_SPEED: 0.01,             // LOD0展开动画每帧步进，独立于LOD1可单独调
  LOD0_CARD_PHASE_SPLIT: 0.5,   // t到此卡片展开结束，concept phase开始
  LOD0_DIVIDER_SWEEP_END: 0.6,  // concept phase内divider扫出完成的进度
  LOD0_TEXT_START: 0.3,         // concept phase内文字开始淡入的进度
  LOD0_CONCEPT_SLIDE_PX: 8,     // concept文字滑入的SVG单位位移
  LOD0_DETAIL_START: 0.65,      // Phase 3 (detail) 开始的t值（t从0到1，0.65之后进入detail展开）
  LOD0_DETAIL_SLIDE_PX: 12,     // detail文字滑入的SVG单位位移
  LOD0_BTN_FADE_START: 0.85,    // 按钮淡入开始的t值
  LOD_MINUS_ONE_SPEED: 0.035,   // LOD-1 卡片尺寸过渡速度（LOD0↔LOD-1 边框平滑放大/缩小）
  CARD_PORT_FOLLOW_SPEED: 0.16, // LOD1连接端口沿卡片边缘追随目标的每帧插值速度
};

// ─── 节点尺寸 / 布局 ──────────────────────────────────────────────────────────
// 所有尺寸单位是SVG世界坐标（会被counterScale反缩放，所以感知尺寸稳定）
export const LAYOUT = {
  LOD4_DOT_R: 7.5,
  LOD2_GAP: 16,                 // 中心点到左侧标题容器右边缘的间距（给拖拽环腾空间）
  LOD2_FO_H: 30,                // LOD2标题foreignObject高度
  LOD2_UNDERLINE_XSHIFT: 5,
  LOD2_UNDERLINE_YGAP: -1,
  HOVER_BOX_W: 320,             // LOD2 hover摘要舱宽度
  HOVER_BOX_H: 100,
  HOVER_BOX_GAP: 26,            // 中心点到hover摘要舱左边缘距离（给拖拽环腾空间）
  CARD_W: 360,                  // LOD1大卡片宽高
  CARD_H: 175,
  CARD_PORT_R: 8,               // LOD1卡片连接端口半径
  CARD_PORT_EDGE_OFFSET: 14,    // LOD1端口圆心在卡片边缘外的距离，保证视觉端口完整外置
  CARD_PORT_CAPTURE_DISTANCE_PX: 45, // 鼠标离开LOD1卡片后，端口可沿原卡片边缘跟随的屏幕距离
  HEADER_H: 48,                 // 大卡片顶部标题区高度
  LEFT_BOOK_TAB_W: 16,          // 大卡片左侧书签标签宽度
  LOD0_CARD_W: 520,             // LOD0展开卡片宽度
  LOD0_CARD_H_MIN: 280,         // LOD0动态高度下限
  LOD0_CARD_H_MAX: 480,         // LOD0动态高度上限
  LOD0_SUMMARY_H: 72,           // summary区固定高度
  LOD0_DIVIDER_H: 1,
  LOD0_CONCEPT_LINE_H: 18,      // concept区每行估算高度（monospace 12px）
  LOD0_CONCEPT_CHARS_PER_LINE: 42, // 520px宽度下monospace 12px约42字符每行
};

// ─── Focus Mode 布局 ──────────────────────────────────────────────────────────
export const FOCUS = {
  HOP_RADIUS_X: 200,            // 同心椭圆水平半轴间距（世界坐标）
  HOP_RADIUS_Y: 150,            // 同心椭圆垂直半轴间距，小于X则横向拉伸
  FIRST_HOP_SCALE: 2,           // 第一圈额外缩放系数，给卡片B-Box边缘留空间
  MAX_CHILD_SPAN: (4 * Math.PI) / 9,  // 非root节点向children分配的扇形角度上限（防止大权重节点铺满）
  SUBTREE_SELF_WEIGHT: 1.0,     // 子树权重计算：自身weight的系数
  SUBTREE_DECAY: 0.6,           // 子树权重计算：每深一层的衰减系数
  DEFAULT_HOPS: 2,              // 默认展示的跳数
  // Focus曾在约165 FPS下以0.02推进；换为60 FPS时间基准后重标定为等效墙钟速度。
  LERP_SPEED: 0.054,             // focus进入动画的60 FPS reference-frame插值速度，越大越快
  HOP_ANIM_DELAY_MS: 100,       // stagger：每跳延迟多少毫秒才开始移动

  NODE_WEIGHT_INFLUENCE: 0.3,   // Dijkstra路径选择中节点weight的影响系数
  EDGE_WEIGHT_INFLUENCE: 0.7,   // Dijkstra路径选择中边weight的影响系数
  DEGREE_INFLUENCE: 0.15,       // 出度影响系数：0=不考虑，越大越偏好低出度节点。
                                // 实际乘数为 1 + ln(degree+1) * DEGREE_INFLUENCE，
                                // 用log压缩动态范围，避免超级枢纽被完全阻断。
};

// ─── 各 LOD 字号 ──────────────────────────────────────────────────────────────
// 标题在 LOD1/LOD0/LOD-1 共用同一个 .lod0-header-title 元素，一个配置项控制
export const FONT = {
  LOD3_LABEL: 13,               // LOD3 节点名标签
  LOD2_TITLE: 16,               // LOD2 标题
  LOD2_HOVER: 11.5,             // LOD2 hover 摘要舱
  LOD1_HEADER: 16,              // LOD1 标题
  LOD0_HEADER: 17,              // LOD0 标题
  LOD1_SUMMARY: 12,             // LOD1,0 summary 正文
  LOD0_CONCEPT: 11.5,           // LOD0 concept 正文
  TYPE_TAB: 11,                 // 左侧书签 tab 的 type 文字基准字号（长 type 名会自适应缩小，见 lodRenderer TYPE_TAB）
};

// ─── LOD -1 详情卡片 ──────────────────────────────────────────────────────────
export const LOD_MINUS_ONE = {
  CARD_W: 720,                  // 卡片总宽度
  CONTENT_PADDING_X: 56,        // 卡片左右内边距，文字区宽度 = CARD_W - 2 * CONTENT_PADDING_X
  HEADER_H: 56,                 // 标题区高度
  SUMMARY_LABEL_TOP_MARGIN: 28, // Summary 标签与标题区之间的间距
  SECTION_GAP: 20,              // 分区之间的间距
  LABEL_GAP: 6,                 // 分区标签与内容之间的间距
  DETAIL_MIN_H: 220,            // Detail区最小高度
  CARD_MIN_H: 600,              // 卡片最小高度（像素），内容不足时保底
  CARD_MAX_H_RATIO: 0.82,       // 卡片最大高度占视口比例（超出部分由内容区 scroll 处理）
  BUTTON_AREA_H: 52,            // 底部按钮区高度
  FONT_SIZE_HEADER: 22,         // 标题字号
  FONT_SIZE_SECTION_LABEL: 11,  // 分区标签字号
  FONT_SIZE_SUMMARY: 13,        // LOD-1 Summary 正文字号
  FONT_SIZE_CONCEPT: 13,        // LOD-1 Concept 正文字号
  FONT_SIZE_DETAIL: 14,         // LOD-1 Detail 正文字号
};


// ─── 力模拟（初始布局） ────────────────────────────────────────────────────────
// 这些只在初次加载时跑一次，不影响运行时
export const FORCE_SIM = {
  CHARGE_STRENGTH: -3000,       // 节点间斥力，负值越大排布越稀疏
  LINK_DISTANCE: 350,           // 边的弹性目标长度
  CENTER_STRENGTH: 0.01,        // 弱向心力强度，越小节点越容易停在被拖走的位置
  ALPHA_DECAY: 0.008,           // alpha衰减速度，越大力学越快停下来
  CONVERGENCE_ALPHA: 0.01,     // alpha低于此值视为收敛，停止力学计算
  DRAG_INPUT_INTERVAL_MS: 16,  // 拖动坐标同步到Worker的最大频率；只传拖动节点，保证力学输入连续
  SNAPSHOT_INTERVAL_MS: 16,    // Worker力学快照回传的最大频率；约60Hz，保证邻居位移连续
  DRAG_ALPHA: 0.3,             // 开始拖动时唤醒力学的初始能量
};

// ─── 拖拽环 ────────────────────────────────────────────────────────────────────
export const RING = {
  HIT_WIDTH: 6,                 // 环碰撞箱基础 stroke-width，决定可点击带宽度
  HIT_OUTER_EXTRA: 6,           // 额外往外扩的像素，不影响内侧（LOD2/3 专用）
};
