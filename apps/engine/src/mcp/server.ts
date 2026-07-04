import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools, type ToolDeps } from "./tools.js";

/**
 * Build a fresh `McpServer` with the full Lyra tool suite registered. Both the
 * streamable-HTTP transport (per request, stateless) and the stdio entry point
 * construct one via this factory, so they expose an identical tool surface.
 */
export function createMcpServer(deps: ToolDeps = {}): McpServer {
  const server = new McpServer(
    { name: "lyra", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "Lyra is a self-hosted AI video editor. Call getAgentOverview first for the workflow, ID system, track layering, and effect/keyframe rules, then use context() to stay oriented. All edits mutate one server-side timeline document and broadcast live to any open browser tab.",
    },
  );
  registerTools(server, deps);
  return server;
}
