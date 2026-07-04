import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { initDb } from "../db/client.js";
import { createMcpServer } from "./server.js";
import { loadOptionalToolModules } from "./tools.js";

/**
 * Stdio entry point for Claude Desktop (and any stdio MCP client). Shares the
 * exact same tool registry as the HTTP transport via `createMcpServer`, so the
 * tool surface is identical. Reads/writes the same SQLite DB as the running
 * engine (single-file libsql), so edits made here appear in the browser too if
 * the engine/WS is also up — but stdio works standalone as well.
 *
 * IMPORTANT: never write logs to stdout here — stdout is the JSON-RPC channel.
 * All diagnostics go to stderr.
 */
async function main(): Promise<void> {
  await initDb();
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
