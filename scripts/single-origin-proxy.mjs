#!/usr/bin/env node
/**
 * A tiny single-origin reverse proxy that mimics the production Caddyfile
 * WITHOUT TLS — for local dry-runs of the cloud stack (see
 * scripts/cloud-dryrun.mjs). Routes exactly like the Caddyfile:
 *
 *   /api  /ws  /mcp  /media  ->  engine (127.0.0.1:3333)
 *   everything else          ->  web    (127.0.0.1:3000)
 *
 * It also sets X-Forwarded-Host / X-Forwarded-Proto so the engine advertises the
 * correct public MCP URL (matching how Caddy behaves). Not for production — use
 * Caddy there (auto-TLS). Env: PROXY_PORT (default 4000).
 */
import http from "node:http";

const WEB = { host: "127.0.0.1", port: Number(process.env.WEB_PORT || 3000) };
const ENGINE = { host: "127.0.0.1", port: Number(process.env.ENGINE_PORT || 3333) };
const LISTEN = Number(process.env.PROXY_PORT || 4000);
const PUBLIC_HOST = `127.0.0.1:${LISTEN}`;

function target(url) {
  if (url.startsWith("/api") || url.startsWith("/ws") || url.startsWith("/mcp") || url.startsWith("/media"))
    return ENGINE;
  return WEB;
}

const server = http.createServer((req, res) => {
  const t = target(req.url);
  const headers = { ...req.headers, "x-forwarded-host": PUBLIC_HOST, "x-forwarded-proto": "http" };
  const proxyReq = http.request(
    { host: t.host, port: t.port, method: req.method, path: req.url, headers },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on("error", (e) => { res.writeHead(502); res.end("proxy error: " + e.message); });
  req.pipe(proxyReq);
});

// WebSocket upgrade passthrough (for /ws).
server.on("upgrade", (req, socket, head) => {
  const t = target(req.url);
  const headers = { ...req.headers, "x-forwarded-host": PUBLIC_HOST, "x-forwarded-proto": "http" };
  const proxyReq = http.request({ host: t.host, port: t.port, method: req.method, path: req.url, headers });
  proxyReq.on("upgrade", (proxyRes, proxySocket) => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        Object.entries(proxyRes.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n") +
        "\r\n\r\n",
    );
    proxySocket.pipe(socket);
    socket.pipe(proxySocket);
  });
  proxyReq.on("error", () => socket.destroy());
  proxyReq.end();
});

server.listen(LISTEN, "127.0.0.1", () =>
  console.log(`[single-origin-proxy] http://${PUBLIC_HOST}  (api/ws/mcp/media -> :${ENGINE.port}, rest -> :${WEB.port})`),
);
