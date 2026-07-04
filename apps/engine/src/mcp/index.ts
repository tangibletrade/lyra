import { Hono } from "hono";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { createMcpServer } from "./server.js";

/**
 * MCP over Streamable HTTP, mounted at /mcp.
 *
 * Transport approach: the engine runs on `@hono/node-server`, which exposes the
 * raw Node `IncomingMessage`/`ServerResponse` on the Hono context env
 * (`c.env.incoming` / `c.env.outgoing`). The MCP SDK's
 * `StreamableHTTPServerTransport.handleRequest(req, res, body)` wants exactly
 * those Node objects, so we hand them straight through — no Request↔Node
 * adapter, no separate server. This is the documented *stateless* pattern: a
 * fresh `McpServer` + transport (`sessionIdGenerator: undefined`) per request,
 * closed when the response ends. Statelessness suits localhost single-user use
 * and sidesteps session bookkeeping.
 *
 * We parse the JSON body ourselves (Hono has already consumed the stream by the
 * time this handler runs) and pass it as the pre-parsed `body` argument. After
 * `handleRequest` writes to the Node response we return a hijacked empty
 * `Response` so Hono does not double-write.
 */

type NodeBindings = { incoming: IncomingMessage; outgoing: ServerResponse };

export const mcpRoute = new Hono<{ Bindings: NodeBindings }>();

/** Quick diagnosis endpoint (MCP-SPEC "Add GET /mcp/health"). */
mcpRoute.get("/health", (c) =>
  c.json({ ok: true, service: "lyra-mcp", transport: "streamable-http" }),
);

async function handleMcp(c: {
  env: NodeBindings;
  req: { raw: Request };
}): Promise<Response> {
  const { incoming, outgoing } = c.env;

  // Parse the JSON body for POST (GET/DELETE carry none). Hono already read the
  // stream, so read from the Fetch Request clone rather than the Node stream.
  let body: unknown;
  const method = c.req.raw.method;
  if (method === "POST") {
    try {
      const text = await c.req.raw.text();
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
  }

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
  });

  outgoing.on("close", () => {
    transport.close();
    server.close();
  });

  await server.connect(transport);
  await transport.handleRequest(
    incoming as IncomingMessage & { auth?: undefined },
    outgoing,
    body,
  );

  // The Node response has been (or is being) written by the transport; return
  // @hono/node-server's sentinel so it does not also write to `outgoing`.
  return RESPONSE_ALREADY_SENT;
}

mcpRoute.post("/", (c) => handleMcp(c as never));
mcpRoute.get("/", (c) => handleMcp(c as never));
mcpRoute.delete("/", (c) => handleMcp(c as never));
