import pytest
from src.utils.code_matcher import search_old_code

ERROR_BOOK = [
    {
        "name": "indent偏移：old_code用8空格，文件用12空格",
        "before": '''    def load_session(self, session_id: str) -> dict | None:
        file_path = os.path.join(self.base_dir, f"{session_id}.json")
        return json.load(f)''',
        "file": '''            def load_session(self, session_id: str) -> dict | None:
                file_path = os.path.join(self.base_dir, f"{session_id}.json")  # 构建路径
                return json.load(f)  # 解析JSON''',
        "expected": "found"
    },
    {
        "name": "行尾注释：old_code无注释，文件有行尾注释",
        "before": '''    file_path = os.path.join(self.base_dir, f"{session_id}.json")
    if not os.path.exists(file_path):
        return None''',
        "file": '''    file_path = os.path.join(self.base_dir, f"{session_id}.json")  # 构建路径
    if not os.path.exists(file_path):  # 检查存在
        return None  # 文件不存在''',
        "expected": "found"
    },
    {
        "name": "整行注释：old_code无docstring，文件有docstring",
        "before": '''def __init__(self, base_dir: str):
    self.base_dir = base_dir
    self._cache = {}''',
        "file": '''def __init__(self, base_dir: str):
    """初始化会话管理器。"""
    self.base_dir = base_dir  # 基础目录
    self._cache = {}  # 内存缓存''',
        "expected": "found"
    },
    {
        "name": "末行是大括号：验证indent对齐后末行定位",
        "before": '''    if a > 0:
        result = a + b
    return result''',
        "file": '''    if a > 0:  # 正数检查
        result = a + b  # 计算
    return result  # 返回''',
        "expected": "found"
    },
    {
        "name": "完全搜不到：old_code在文件中不存在",
        "before": '''def nonexistent():
    pass''',
        "file": '''def real_function():
    return 42''',
        "expected": "not_found"
    },
    {
        "name": "虚假的注释",
        "before": '''def find_last_line_from(
    file_content: str, 
    old_last_line: str, 
    start_pos: int
) -> int | None:
    """从 start_pos 出发，往下找第一个 stripped 内容匹配的行（indent 对齐）。"""
    old_stripped = old_last_line.strip()
    after = file_content[start_pos:]
    pattern = re.compile(
        r'^([ \t]*)' + re.escape(old_stripped) + r'[ \t]*(?:#.*|//.*)?$',
        re.MULTILINE
    )
    match = pattern.search(after)
    if match:
        return start_pos + match.start()
    return None''',
        "file": '''
def find_last_line_from(
    file_content: str, 
    old_last_line: str, 
    start_pos: int
) -> int | None:
    """从 start_pos 出发，往下找第一个 indent 匹配的行。"""
    old_stripped = old_last_line.strip()
    old_indent = old_last_line[:len(old_last_line) - len(old_last_line.lstrip())]
    
    after = file_content[start_pos:]
    pattern = re.compile(
        r'^(' + re.escape(old_indent) + r')' + re.escape(old_stripped) + r'[ \t]*(?:#.*|//.*)?$',
        re.MULTILINE
    )
    match = pattern.search(after)
    if match:
        return start_pos + match.start()
    return None
''',
        "expected": "not_found"
    },
    {
        "name": "原文有注释?何时来的",
        "before": '''  function buildRenderList(nodes, edges, zoomRef, focusState, settings) {
    const { k, x: tx, y: ty } = zoomRef.current ?? { k: 1, x: 0, y: 0 };
    const inFocus = focusState.mode === 'focus';
    const focusVisibleIds = focusState.focusVisibleIds;
    const focusHopMap = focusState.focusHopMap ?? {};
    const focusTreeEdgeIds = focusState.focusTreeEdgeIds;

    const VIEWPORT_PADDING = 600;

    const visibleNodeIds = new Set();
    const nodeLodMap = new Map();

    nodes.forEach(d => {
      if (inFocus) {
''',
        "file": '''
      grp.select('.lod0-btn-edit-text')
        .style('display', tBtn > 0 ? null : 'none')
        .attr('x', cardX + currentW - btnW / 2 - 16).attr('y', btnY + 20)
        .attr('text-anchor', 'middle')
        .attr('opacity', tBtn);
    }
  }

  function buildRenderList(nodes, edges, zoomRef, focusState, settings) {
    const { k, x: tx, y: ty } = zoomRef.current ?? { k: 1, x: 0, y: 0 };
    const inFocus = focusState.mode === 'focus';
    const focusVisibleIds = focusState.focusVisibleIds;
    const focusHopMap = focusState.focusHopMap ?? {};
    const focusTreeEdgeIds = focusState.focusTreeEdgeIds;

    const VIEWPORT_PADDING = 600; // world-space padding，抵消counterscale放大的card

    const visibleNodeIds = new Set();
    const nodeLodMap = new Map();

    nodes.forEach(d => {
      if (inFocus) {
        // focus模式：可见性完全由focusVisibleIds决定，跳过viewport culling
        if (!focusVisibleIds || !focusVisibleIds.has(d.id)) return;
      } else {
        // normal模式：weight clip
        const currentWeight = d.weight ?? 1.0;
        const clipThreshold = 0.06 / (0.3 + currentWeight * 0.7);
        if (k < clipThreshold) return;

        // viewport AABB culling（用d.x/d.y世界坐标，忽略噪声偏移——噪声幅度远小于padding）
        const sx = d.x * k + tx;
        const sy = d.y * k + ty;
        if (sx < -VIEWPORT_PADDING * k || sx > FULL_WIDTH + VIEWPORT_PADDING * k ||
          sy < -VIEWPORT_PADDING * k || sy > HEIGHT + VIEWPORT_PADDING * k) return;
      }

      visibleNodeIds.add(d.id);

      // 计算LOD''',
        "expected": "found"
    },
    {
        "name": "段落不能乱配",
        "before": '''
    grp.append('rect')
      .attr('class', 'lod0-btn-edit')
      .attr('fill', '#111138')
      .attr('stroke', '#7b8cff44')
      .attr('stroke-width', 1)
      .attr('rx', 6)
      .style('cursor', 'pointer')
      .style('display', 'none')
      .on('click', (event, d) => {
        event.stopPropagation();
        const { setEditNodeId } = useStore.getState();
        setEditNodeId(d.id);
      })''',
        "file": '''
  grp.append('line')
    .attr('class', 'lod0-btn-divider')
    .attr('stroke', '#ffffff0c')
    .attr('stroke-width', 1)
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod0-btn-area')
    .attr('fill', '#08081a')
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod0-btn-edit')
    .attr('fill', '#111138')
    .attr('stroke', '#7b8cff44')
    .attr('stroke-width', 1)
    .attr('rx', 6)
    .style('cursor', 'pointer')
    .style('display', 'none')
    .on('click', (event, d) => {
      console.log('[BTN PROBE] Edit btn click', 'nodeId:', d.id, 'target:', event.target.tagName, 'mode:', useStore.getState().mode);
      event.stopPropagation();
      const { setEditNodeId } = useStore.getState();
      setEditNodeId(d.id);
    })
    .on('mouseenter', function () { d3.select(this).attr('fill', '#1a1a55').attr('stroke', '#7b8cff88'); })
    .on('mouseleave', function () { d3.select(this).attr('fill', '#111138').attr('stroke', '#7b8cff44'); });

  grp.append('text')
    .attr('class', 'lod0-btn-edit-text')
    .attr('fill', '#a0a0e0')
    .attr('font-size', '13px')
    .attr('font-weight', '600')
    .style('pointer-events', 'none')
    .style('display', 'none')
    .text('Edit Node');

  // Delete Node 按钮（LOD-1详情卡片中Edit旁边）
  grp.append('rect')
    .attr('class', 'lod0-btn-delete')
    .attr('fill', '#1a1118')
    .attr('stroke', '#ff6b6b44')
    .attr('stroke-width', 1)
    .attr('rx', 6)
    .style('cursor', 'pointer')
    .style('display', 'none')
    .on('click', (event, d) => {
      console.log('[BTN PROBE] Delete btn click', 'nodeId:', d.id, 'target:', event.target.tagName, 'mode:', useStore.getState().mode);
      event.stopPropagation();
      const { nodes, setNodes, exitDetail, pushSnapshot } = useStore.getState();
      const node = nodes.find(n => n.id === d.id);
      if (!node) return;
      const relatedEdges = useStore.getState().edges.filter(e => e.sourceId === node.id || e.targetId === node.id);
      pushSnapshot('delete', {
        affected: [{
          nodeId: node.id,
          oldName: node.name, newName: null,
          oldType: node.type, newType: null,
          oldSummary: node.summary, newSummary: null,
          oldSummaryHtml: node.summaryHtml, newSummaryHtml: null,
          oldConcept: node.concept, newConcept: null,
          oldDetail: node.detail, newDetail: null,
          oldTags: node.tags, newTags: null,
          oldX: node.x, oldY: node.y,
          oldMobility: node.mobility,
          oldWeight: node.weight,
          oldEdges: relatedEdges,
        }],
      });
      setNodes(nodes.filter(n => n.id !== d.id));
      _cardBuiltIds.delete(d.id);
      _hoverBuiltIds.delete(d.id);
      detailRenderState.delete(d.id);
      const currentNodes = useStore.getState().nodes;
      const currentEdges = useStore.getState().edges;
      window.__forceActions?.init(currentNodes, currentEdges, window.innerWidth / 2, window.innerHeight / 2);
      window.__forceActions?.restart(currentNodes, 0.3);
      fetch(`/api/nodes/${d.id}?projectionId=${encodeURIComponent(useStore.getState().currentProjectionId)}`, { method: 'DELETE' });
      exitDetail();
    })
    .on('mouseenter', function () { d3.select(this).attr('fill', '#2a1520').attr('stroke', '#ff6b6b88'); })
    .on('mouseleave', function () { d3.select(this).attr('fill', '#1a1118').attr('stroke', '#ff6b6b44'); });

  grp.append('text')
    .attr('class', 'lod0-btn-delete-text')
    .attr('fill', '#e08080')
    .attr('font-size', '13px')
    .attr('font-weight', '600')
    .style('pointer-events', 'none')
    .style('display', 'none')
    .text('Delete Node');
}

/** 销毁节点的卡片DOM（移除所有scroll-*和lod0-*子元素，保留骨架元素） */
function destroyCardDOM(grp) {
  grp.selectAll('.scroll-card-body,.scroll-header-bg,.scroll-body-stripes,.scroll-mid-divider,.scroll-axis-top,.scroll-axis-bottom,.scroll-left-book-tab,.scroll-left-tab-text,.scroll-header-fo,.scroll-content-fo,.lod0-concept-fo,.lod0-detail-accent,.lod0-section-label-detail,.lod0-detail-fo,.lod0-btn-divider,.lod0-btn-area,.lod0-btn-edit,.lod0-btn-edit-text,.lod0-btn-delete,.lod0-btn-delete-text').remove();
}

/** 为节点按需构建LOD2 hover DOM（lod2-hover-bg、stripes、border、fo） */
function buildHoverDOM(grp) {
  grp.append('rect')
    .attr('class', 'lod2-hover-bg')
    .attr('fill', '#07070fdd')
    .attr('rx', 2)
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod2-hover-stripes')
    .attr('fill', 'url(#book-card-stripes)')
    .attr('rx', 2)
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod2-hover-border')
    .attr('fill', 'none')
    .attr('rx', 2)
    .style('display', 'none');

  const lod2HoverFo = grp.append('foreignObject')
    .attr('class', 'lod2-hover-fo')
    .style('pointer-events', 'none')
    .style('display', 'none');

  lod2HoverFo.append('xhtml:div')
    .style('width', '100%')
    .style('height', '100%')
    .style('box-sizing', 'border-box')
    .style('padding', '8px 12px')
    .style('display', 'flex')
    .style('align-items', 'center')
    .style('color', '#bac0db')
    .style('font-size', `${FONT.LOD2_HOVER}px`)
    .style('line-height', '1.45')
    .style('overflow', 'hidden')
    .style('word-break', 'break-word')
    .html(d => {
      const raw = renderMarkdown(d.summaryHtml || (d.summary ?? ''));
      const query = useStore.getState().searchQuery;
      const isHit = useStore.getState().searchResultIds.has(d.id);
      return isHit && query ? highlightHtmlContent(raw, query) : raw;
    });
}
''',
        "expected": "not_found"
    },
    {
        "name": "段落容错",
        "before": '''
    grp.append('rect')
      .attr('class', 'lod0-btn-edit')
      .attr('fill', '#111138')
      .attr('stroke', '#7b8cff44')
      .attr('stroke-width', 1)
      .attr('rx', 6)
      .style('cursor', 'pointer')
      .style('display', 'none')
      .on('click', (event, d) => {
        event.stopPropagation();
        const { setEditNodeId } = useStore.getState();
        setEditNodeId(d.id);
      })''',
        "file": '''
  grp.append('line')
    .attr('class', 'lod0-btn-divider')
    .attr('stroke', '#ffffff0c')
    .attr('stroke-width', 1)
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod0-btn-area')
    .attr('fill', '#08081a')
    .style('display', 'none');

    grp.append('rect')
      .attr('class', 'lod0-btn-edit')
      .attr('fill', '#111138')
      .attr('stroke', '#7b8cff44')
      .attr('stroke-width', 1)
      .attr('rx', 6)
      .style('cursor', 'pointer')
      .style('display', 'none')
      .on('click', (event, d) => {
        // 注释
        event.stopPropagation();
        const { setEditNodeId } = useStore.getState();
        setEditNodeId(d.id);
      })
    .on('mouseenter', function () { d3.select(this).attr('fill', '#1a1a55').attr('stroke', '#7b8cff88'); })
    .on('mouseleave', function () { d3.select(this).attr('fill', '#111138').attr('stroke', '#7b8cff44'); });

  grp.append('text')
    .attr('class', 'lod0-btn-edit-text')
    .attr('fill', '#a0a0e0')
    .attr('font-size', '13px')
    .attr('font-weight', '600')
    .style('pointer-events', 'none')
    .style('display', 'none')
    .text('Edit Node');

  // Delete Node 按钮（LOD-1详情卡片中Edit旁边）
  grp.append('rect')
    .attr('class', 'lod0-btn-delete')
    .attr('fill', '#1a1118')
    .attr('stroke', '#ff6b6b44')
    .attr('stroke-width', 1)
    .attr('rx', 6)
    .style('cursor', 'pointer')
    .style('display', 'none')
    .on('click', (event, d) => {
      console.log('[BTN PROBE] Delete btn click', 'nodeId:', d.id, 'target:', event.target.tagName, 'mode:', useStore.getState().mode);
      event.stopPropagation();
      const { nodes, setNodes, exitDetail, pushSnapshot } = useStore.getState();
      const node = nodes.find(n => n.id === d.id);
      if (!node) return;
      const relatedEdges = useStore.getState().edges.filter(e => e.sourceId === node.id || e.targetId === node.id);
      pushSnapshot('delete', {
        affected: [{
          nodeId: node.id,
          oldName: node.name, newName: null,
          oldType: node.type, newType: null,
          oldSummary: node.summary, newSummary: null,
          oldSummaryHtml: node.summaryHtml, newSummaryHtml: null,
          oldConcept: node.concept, newConcept: null,
          oldDetail: node.detail, newDetail: null,
          oldTags: node.tags, newTags: null,
          oldX: node.x, oldY: node.y,
          oldMobility: node.mobility,
          oldWeight: node.weight,
          oldEdges: relatedEdges,
        }],
      });
      setNodes(nodes.filter(n => n.id !== d.id));
      _cardBuiltIds.delete(d.id);
      _hoverBuiltIds.delete(d.id);
      detailRenderState.delete(d.id);
      const currentNodes = useStore.getState().nodes;
      const currentEdges = useStore.getState().edges;
      window.__forceActions?.init(currentNodes, currentEdges, window.innerWidth / 2, window.innerHeight / 2);
      window.__forceActions?.restart(currentNodes, 0.3);
      fetch(`/api/nodes/${d.id}?projectionId=${encodeURIComponent(useStore.getState().currentProjectionId)}`, { method: 'DELETE' });
      exitDetail();
    })
    .on('mouseenter', function () { d3.select(this).attr('fill', '#2a1520').attr('stroke', '#ff6b6b88'); })
    .on('mouseleave', function () { d3.select(this).attr('fill', '#1a1118').attr('stroke', '#ff6b6b44'); });

  grp.append('text')
    .attr('class', 'lod0-btn-delete-text')
    .attr('fill', '#e08080')
    .attr('font-size', '13px')
    .attr('font-weight', '600')
    .style('pointer-events', 'none')
    .style('display', 'none')
    .text('Delete Node');
}

/** 销毁节点的卡片DOM（移除所有scroll-*和lod0-*子元素，保留骨架元素） */
function destroyCardDOM(grp) {
  grp.selectAll('.scroll-card-body,.scroll-header-bg,.scroll-body-stripes,.scroll-mid-divider,.scroll-axis-top,.scroll-axis-bottom,.scroll-left-book-tab,.scroll-left-tab-text,.scroll-header-fo,.scroll-content-fo,.lod0-concept-fo,.lod0-detail-accent,.lod0-section-label-detail,.lod0-detail-fo,.lod0-btn-divider,.lod0-btn-area,.lod0-btn-edit,.lod0-btn-edit-text,.lod0-btn-delete,.lod0-btn-delete-text').remove();
}

/** 为节点按需构建LOD2 hover DOM（lod2-hover-bg、stripes、border、fo） */
function buildHoverDOM(grp) {
  grp.append('rect')
    .attr('class', 'lod2-hover-bg')
    .attr('fill', '#07070fdd')
    .attr('rx', 2)
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod2-hover-stripes')
    .attr('fill', 'url(#book-card-stripes)')
    .attr('rx', 2)
    .style('display', 'none');

  grp.append('rect')
    .attr('class', 'lod2-hover-border')
    .attr('fill', 'none')
    .attr('rx', 2)
    .style('display', 'none');

  const lod2HoverFo = grp.append('foreignObject')
    .attr('class', 'lod2-hover-fo')
    .style('pointer-events', 'none')
    .style('display', 'none');

  lod2HoverFo.append('xhtml:div')
    .style('width', '100%')
    .style('height', '100%')
    .style('box-sizing', 'border-box')
    .style('padding', '8px 12px')
    .style('display', 'flex')
    .style('align-items', 'center')
    .style('color', '#bac0db')
    .style('font-size', `${FONT.LOD2_HOVER}px`)
    .style('line-height', '1.45')
    .style('overflow', 'hidden')
    .style('word-break', 'break-word')
    .html(d => {
      const raw = renderMarkdown(d.summaryHtml || (d.summary ?? ''));
      const query = useStore.getState().searchQuery;
      const isHit = useStore.getState().searchResultIds.has(d.id);
      return isHit && query ? highlightHtmlContent(raw, query) : raw;
    });
}
''',
        "expected": "found"
    },
    
]


@pytest.mark.parametrize("case", ERROR_BOOK, ids=[c["name"] for c in ERROR_BOOK])
def test_search_old_code(case):
    result = search_old_code(case["file"], case["before"])
    assert result["status"] == case["expected"], (
        f"Expected {case['expected']}, got {result['status']}. "
        f"Fallback: {result.get('fallback_method', 'none')}"
    )
