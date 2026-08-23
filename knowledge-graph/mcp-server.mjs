// knowledge-graph/mcp-server.mjs
// MCP server：把知识图谱 /search/ 端点暴露为 MCP 工具。
// 启动时 fetch 投影列表写入 instructions，模型在第一轮对话就能看到图谱概况。
// stdout 仅用于 MCP JSON-RPC 协议，调试信息走 stderr。

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const KG_BASE = "http://localhost:3001";

// ─── 启动时 fetch 投影列表，bake 进 instructions ───────────────────────────
// 这是"预植入"：模型不需要调任何工具就知道图谱里有什么。
let instructions;
try {
  const res = await fetch(`${KG_BASE}/search/projections`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const projections = await res.json();
  const lines = projections.map(p => {
    const desc = p.description ? ` — ${p.description}` : '';
    return `- ${p.name} (${p.id}): ${p.nodeCount} nodes${desc}`;
  });
  instructions = [
    "本项目有知识图谱。当前投影：",
    ...lines,
    "查询：get_projection_overview(id) 看骨架 → get_node_detail(id) 读详情。detail_length=0 的节点无需第3跳。",
  ].join("\n");
} catch (e) {
  instructions = `知识图谱后端未运行 (${KG_BASE})。如需查询图谱请先启动后端。`;
}

// ─── Server ────────────────────────────────────────────────────────────────
const server = new McpServer({
  name: "knowledge-graph",
  version: "1.0.0",
}, { instructions });

// ─── 工具：一一 proxy 到 /search/ 端点 ─────────────────────────────────────

server.tool(
  "get_projections",
  "列出所有知识图谱投影（id, name, description, layout_type, nodeCount）。查询图谱的第一步。",
  {},
  async () => {
    try {
      const res = await fetch(`${KG_BASE}/search/projections`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `图谱后端不可用: ${e.message}` }] };
    }
  }
);

server.tool(
  "get_projection_overview",
  "获取指定投影的完整骨架：投影上下文（id, name, description）+ 所有节点轻量索引（id, name, type, summary, tags, detail_length）+ 所有边（source, target, type）。detail_length=0 表示无长文，不需要 get_node_detail。",
  { projectionId: z.string().describe("投影 ID，如 default、6-3") },
  async ({ projectionId }) => {
    try {
      const res = await fetch(`${KG_BASE}/search/projections/${encodeURIComponent(projectionId)}/overview`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `查询失败: ${e.message}` }] };
    }
  }
);

server.tool(
  "get_node_detail",
  "获取节点完整信息：name, type, summary, concept, tags, detail（Markdown）, 一跳邻居（target, edgeType, projectionId, direction）。仅对 detail_length>0 的节点使用。",
  { nodeId: z.string().describe("节点 ID") },
  async ({ nodeId }) => {
    try {
      const res = await fetch(`${KG_BASE}/search/nodes/${encodeURIComponent(nodeId)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `查询失败: ${e.message}` }] };
    }
  }
);

// ─── 启动 ──────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
