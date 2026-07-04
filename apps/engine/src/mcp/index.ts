import { Hono } from "hono";

/**
 * MCP server placeholder. Wave 2a mounts the @modelcontextprotocol/sdk
 * streamable-HTTP transport here and wires the 50+ tools (which call the same
 * in-process ops as the REST layer). For now every method 501s.
 *
 * Mounted at /mcp in index.ts so Wave 2a can fill this module without touching
 * the composition root.
 */

export const mcpRoute = new Hono();

mcpRoute.all("/*", (c) =>
  c.json(
    { error: { code: "NOT_IMPLEMENTED", message: "MCP lands in Wave 2a" } },
    501,
  ),
);
