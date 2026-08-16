import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { mkdirSync } from "node:fs";
import type { Server } from "node:http";

import { DATA_DIR, MEDIA_DIR, MODELS_DIR, RENDERS_DIR, PORT } from "./paths.js";
import { initDb } from "./db/client.js";
import { ensureOwnerColumns } from "./auth/ownership.js";
import { ensureAuthTables } from "./auth/store.js";
import { authMiddleware } from "./auth/middleware.js";
import { authRoute } from "./routes/auth.js";
import { isCloud } from "./auth/context.js";
import { assertDataKeyForCloud } from "./auth/crypto.js";
import { attachWebSocketServer } from "./ws.js";
import { projectsRoute } from "./routes/projects.js";
import { exportsRoute } from "./routes/exports.js";
import { assetsRoute } from "./media/assets.js";
import { mediaRoute } from "./media/static.js";
import { mcpRoute } from "./mcp/index.js";
import { chatRoute } from "./chat/routes.js";
import { articleRoute } from "./routes/article.js";
import { thumbnailsRoute } from "./routes/thumbnails.js";
import { trendsRoute } from "./routes/trends.js";
import { reviewRoute, sharesRoute } from "./routes/review.js";
import { stockRoute } from "./routes/stock.js";
import { personasRoute } from "./routes/personas.js";
import { memeRoute } from "./routes/meme.js";
import { farmRoute } from "./routes/farm.js";
import { brandRoute } from "./routes/brand.js";
import { genRoute } from "./routes/gen.js";
import { loadOptionalToolModules } from "./mcp/tools.js";
import { scheduleTrendScout } from "./trends/schedule.js";
import { scanSfx } from "./meme/sfx.js";

/**
 * Lyra engine — Node (Hono) on :3333. Single source of truth for the timeline
 * document; the only DB writer. This is a thin composition root:
 *   db init → routes → ws → static → listen.
 */

function ensureDataDirs(): void {
  mkdirSync(MEDIA_DIR, { recursive: true });
  mkdirSync(MODELS_DIR, { recursive: true });
  mkdirSync(RENDERS_DIR, { recursive: true });
}

// Safety net: a client aborting an in-flight request (most commonly video
// scrubbing cancelling a Range request mid-stream) can race Node's internal
// fs-stream-to-web-stream adapter into throwing outside any request-scoped
// try/catch (see media/static.ts). That's a single request's teardown, not a
// process-level fault — log it and keep serving rather than taking every
// connected client down over one cancelled request.
process.on("uncaughtException", (err) => {
  // eslint-disable-next-line no-console
  console.error("[lyra-engine] uncaughtException (continuing):", err);
});
process.on("unhandledRejection", (err) => {
  // eslint-disable-next-line no-console
  console.error("[lyra-engine] unhandledRejection (continuing):", err);
});

export const app = new Hono();

// CORS: allow the web app (localhost:3000) and any localhost:* dev port.
app.use(
  "*",
  cors({
    // Reflect a concrete allowed origin (never "*") so the browser will send the
    // session cookie with credentials:true. An extra allowlist can be supplied
    // via LYRA_ALLOWED_ORIGINS (comma-separated) for the deployed hostname.
    origin: (origin) => {
      if (!origin) return "http://localhost:3000";
      if (/^https?:\/\/localhost(:\d+)?$/.test(origin)) return origin;
      if (/^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)) return origin;
      const extra = (process.env.LYRA_ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (extra.includes(origin)) return origin;
      return "http://localhost:3000";
    },
    // Required so browsers attach the lyra_sess cookie on cross-origin fetches
    // (web:3000 → engine:3333 in dev). Production is single-origin via Caddy.
    credentials: true,
    allowMethods: ["GET", "POST", "DELETE", "PUT", "PATCH", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "Range"],
    exposeHeaders: ["Content-Range", "Content-Length", "Accept-Ranges"],
  }),
);

app.get("/health", (c) => c.json({ ok: true, service: "lyra-engine", cloud: isCloud() }));

// Wave H1: auth choke point. Resolves the request's user (session cookie or MCP
// Bearer) → binds it on the context + enters the ALS user scope so the repo
// layer auto-scopes ownership. In local mode this is a transparent pass-through
// as the implicit "local" user. Runs before every route below.
app.use("*", authMiddleware);

// Auth endpoints (signup/login/logout/me/mcp-token/anthropic-key).
app.route("/api/auth", authRoute);

// REST routes.
app.route("/api/projects", projectsRoute);
app.route("/api", exportsRoute); // export + frame stubs
app.route("/api/projects", assetsRoute); // asset upload/list/delete
app.route("/media", mediaRoute); // static media with Range
app.route("/mcp", mcpRoute); // Wave 2a placeholder
app.route("/api", chatRoute); // Wave 7: in-app chat + settings
app.route("/api", articleRoute); // Wave 8G: LinkedIn article writer
app.route("/api", thumbnailsRoute); // Wave 8H: thumbnail studio
app.route("/api", trendsRoute); // Wave 9I: trending presets + scout
app.route("/api", reviewRoute); // Wave 13V: public review links + comments
app.route("/api/projects", sharesRoute); // Wave 13V: share management
app.route("/api", stockRoute); // Wave 15-P2: stock media search/import + settings
app.route("/api", personasRoute); // Wave 17: personas ("modes") CRUD
app.route("/api", memeRoute); // Wave 17: meme SFX library + meme moves
app.route("/api", farmRoute); // Wave 18: Clip Farm (mine → assemble → board)
app.route("/api", brandRoute); // M1: Brand Kit ingest + CRUD
app.route("/api", genRoute); // Wave 19 (G1): generative timeline + provenance/re-roll

async function main(): Promise<void> {
  // Wave H2: in cloud mode a real DATA_KEY is required — every per-user secret
  // is encrypted at rest with it. Fail fast with a clear message before we bind
  // a port or accept traffic.
  assertDataKeyForCloud();
  ensureDataDirs();
  await initDb();
  // Wave H1: create the auth tables and add owner_id to the owned tables
  // (idempotent — safe on an existing single-user db, where rows default to
  // owner "local"). Ownership enforcement itself is gated by LYRA_CLOUD.
  await ensureAuthTables();
  await ensureOwnerColumns();
  // Wire optional tool modules (e.g. Agent F's checkpoint tools) if present.
  await loadOptionalToolModules();

  const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
    // eslint-disable-next-line no-console
    console.log(`[lyra-engine] listening on http://localhost:${info.port}`);
    console.log(`[lyra-engine] data dir: ${DATA_DIR}`);
  }) as unknown as Server;

  // Attach the WebSocket server to the same HTTP server (upgrade path /ws).
  attachWebSocketServer(server);

  // Wave 9I: schedule the trend scout (boot check + 24h). Never blocks boot —
  // the first check is deferred and runs on the AI queue.
  scheduleTrendScout();

  // Wave 17: scan the meme SFX library once at boot (best-effort — never blocks).
  scanSfx(true).catch(() => {});
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("[lyra-engine] fatal:", err);
  process.exit(1);
});
