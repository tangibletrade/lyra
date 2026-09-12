import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { initDb } from "../db/client.js";
import { createMcpServer } from "./server.js";
import { loadOptionalToolModules } from "./tools.js";
import { setBroadcastRelay } from "../ws.js";
import { PORT } from "../paths.js";

/**
 * Stdio entry point for Claude Desktop (and any stdio MCP client). Shares the
 * exact same tool registry as the HTTP transport via `createMcpServer`, so the
 * tool surface is identical. Reads/writes the same SQLite DB as the running
 * engine (single-file libsql). This process has no WebSocket clients of its
 * own, so its broadcasts are relayed to the running engine on PORT (see
 * ws.ts setBroadcastRelay) — that is what makes edits made here appear live
 * in the browser. Without a running engine, stdio still works standalone.
 *
 * IMPORTANT: never write logs to stdout here — stdout is the JSON-RPC channel.
 * All diagnostics go to stderr.
 */
async function main(): Promise<void> {
  await initDb();
  setBroadcastRelay(`http://127.0.0.1:${PORT}`);
  await loadOptionalToolModules();
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // eslint-disable-next-line no-console
  console.error("[lyra-mcp] stdio transport connected");
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("[lyra-mcp] fatal:", err);
  process.exit(1);
});
