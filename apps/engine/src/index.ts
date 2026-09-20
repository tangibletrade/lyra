import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { mkdirSync } from "node:fs";
import type { Server } from "node:http";

import { DATA_DIR, MEDIA_DIR, MODELS_DIR, RENDERS_DIR, PORT } from "./paths.js";
import { initDb } from "./db/client.js";
import { ensureExportReportColumn } from "./db/repo.js";
import { ensureOwnerColumns } from "./auth/ownership.js";
import { ensureAuthTables } from "./auth/store.js";
import { authMiddleware } from "./auth/middleware.js";
import { authRoute } from "./routes/auth.js";
import { isCloud } from "./auth/context.js";
import { assertDataKeyForCloud } from "./auth/crypto.js";
import { checkDataKeyRotation } from "./auth/data-key-guard.js";
import { attachWebSocketServer, deliverRelayed } from "./ws.js";
import { getConnInfo } from "@hono/node-server/conninfo";
import { projectsRoute } from "./routes/projects.js";
import { libraryRoute } from "./routes/library.js";
import { exportsRoute } from "./routes/exports.js";
import { assetsRoute, sweepStaleUploads } from "./media/assets.js";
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
import { activityRoute } from "./routes/activity.js";
import { draftRoute } from "./routes/draft.js";
import { uiStateRoute } from "./routes/ui-state.js";
import { loadOptionalToolModules, registerExtraTools } from "./mcp/tools.js";
import { registerLibraryTools } from "./mcp/tools-library.js";
import { scheduleTrendScout } from "./trends/schedule.js";
import { scanSfx } from "./meme/sfx.js";
import { resumeAnalysisJobs } from "./ai/analyze.js";
import { resumeProcessingJobs } from "./media/process.js";
import {
  reapInterruptedExports,
  sweepStaleRenderCaches,
} from "./render/queue.js";
import { startPrerenderLoop } from "./render/prerender.js";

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

/**
 * Safety net for ONE specific hazard: a client aborting an in-flight request
 * (most commonly video scrubbing cancelling a Range request mid-stream) can
 * race Node's fs-stream-to-web-stream adapter into throwing outside any
 * request-scoped try/catch (see media/static.ts). That is a single request's
 * teardown, not a process-level fault, so we log it and keep serving.
 *
 * It must stay narrow. A blanket "continue on anything" handler swallows
 * genuinely fatal faults too — notably EADDRINUSE when tsx watch restarts
 * before the old process released :3333. The process then lives on having
 * never bound a port or started the render queue: /health answers from the
 * stale process while exports sit in "queuing" forever. Anything not on this
 * list must still crash, so the supervisor can restart it cleanly.
 */
const CONTINUABLE = new Set([
  "ERR_INVALID_STATE", // web-stream controller already closed
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_STREAM_DESTROYED",
  "ECONNRESET",
  "EPIPE",
]);

function isContinuable(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return typeof code === "string" && CONTINUABLE.has(code);
}

process.on("uncaughtException", (err) => {
  if (isContinuable(err)) {
    // eslint-disable-next-line no-console
    console.error("[lyra-engine] request teardown error (continuing):", err);
    return;
  }
  // eslint-disable-next-line no-console
  console.error("[lyra-engine] fatal uncaughtException:", err);
  process.exit(1);
});

process.on("unhandledRejection", (err) => {
  if (isContinuable(err)) {
    // eslint-disable-next-line no-console
    console.error("[lyra-engine] request teardown rejection (continuing):", err);
    return;
  }
  // eslint-disable-next-line no-console
  console.error("[lyra-engine] fatal unhandledRejection:", err);
  process.exit(1);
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

// Relay inlet for a sibling engine process (the stdio MCP transport) — see
// ws.ts. Loopback only: a remote caller must never be able to inject document
// updates into other people's editors. Registered ahead of the auth middleware
// because the stdio process has no session; the address check is the auth.
app.post("/internal/broadcast", async (c) => {
  const addr = getConnInfo(c).remote.address ?? "";
  const loopback = addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  if (!loopback) return c.json({ error: { code: "FORBIDDEN", message: "loopback only" } }, 403);
  let body: { projectId?: string | null; message?: unknown } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { code: "BAD_JSON", message: "expected JSON" } }, 400);
  }
  if (body.message == null) return c.json({ error: { code: "NO_MESSAGE", message: "message required" } }, 400);
  deliverRelayed(body.projectId ?? null, body.message);
  return c.json({ ok: true });
});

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
app.route("/api", activityRoute); // what the engine is doing right now (queues, renders, analysis)
app.route("/api/projects", draftRoute); // reference storyboard → shot-matched rough-draft planner
app.route("/api", uiStateRoute); // ephemeral editor selection/playhead — never persisted, never on WS
app.route("/api/library", libraryRoute); // library-wide semantic search across every owned project

/**
 * Bind the port, retrying briefly while the previous process still holds it.
 *
 * `tsx watch` starts the replacement process as soon as it signals the old one
 * to stop, but on Windows the listening socket is not released synchronously —
 * so on nearly every save the new engine hit EADDRINUSE on its first attempt.
 * Whichever way that was handled, the result was a broken dev loop: exiting
 * left tsx with no server (requests hang), and swallowing it left a process
 * that never bound a port yet kept answering health checks from stale state.
 * Both surfaced to the user as "the app is stuck" — the export queue, the
 * project list, and the AI copilot all failed this way.
 *
 * A short retry is the honest fix: the port frees within a few hundred ms, so
 * wait for it rather than treating a transient handoff as fatal. Anything
 * beyond the window is a genuine conflict (another engine already running) and
 * still fails loudly.
 */
async function listenWithRetry(): Promise<Server> {
  const MAX_ATTEMPTS = 25;
  const DELAY_MS = 250;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await new Promise<Server>((resolvePromise, reject) => {
        const s = serve({ fetch: app.fetch, port: PORT }, (info) => {
          // eslint-disable-next-line no-console
          console.log(`[lyra-engine] listening on http://localhost:${info.port}`);
          console.log(`[lyra-engine] data dir: ${DATA_DIR}`);
          resolvePromise(s as unknown as Server);
        }) as unknown as Server;
        // Without this listener the EADDRINUSE lands on uncaughtException.
        s.once("error", reject);
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "EADDRINUSE" || attempt === MAX_ATTEMPTS) throw err;
      if (attempt === 1) {
        // eslint-disable-next-line no-console
        console.log(
          `[lyra-engine] port ${PORT} still held by the previous process — waiting…`,
        );
      }
      await new Promise((r) => setTimeout(r, DELAY_MS));
    }
  }
  // Unreachable: the final attempt either returns or throws above.
  throw new Error(`[lyra-engine] could not bind port ${PORT}`);
}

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
  await ensureExportReportColumn();
  // A rotated DATA_KEY silently orphans every stored API key; say so once, loudly.
  await checkDataKeyRotation();
  // Wire optional tool modules (e.g. Agent F's checkpoint tools) if present.
  await loadOptionalToolModules();
  // Library-wide semantic search (searchLibrary) — registered directly rather
  // than added to loadOptionalToolModules's dynamic-import list so this item
  // never has to touch mcp/tools.ts (owned by other concurrent agents).
  registerExtraTools((register) => registerLibraryTools(register));

  const server = await listenWithRetry();

  // Attach the WebSocket server to the same HTTP server (upgrade path /ws).
  attachWebSocketServer(server);

  // Wave 9I: schedule the trend scout (boot check + 24h). Never blocks boot —
  // the first check is deferred and runs on the AI queue.
  scheduleTrendScout();

  // Wave 17: scan the meme SFX library once at boot (best-effort — never blocks).
  scanSfx(true).catch(() => {});

  // Re-queue AI analysis that a restart interrupted. The queue itself is
  // in-memory, so without this a restart (tsx watch fires on any file save)
  // silently drops the backlog and assets are left un-analyzed with no error.
  // Best-effort and non-blocking: boot must not depend on it.
  resumeAnalysisJobs().catch(() => {});

  // Same for uploads: the media queue had no restart cover at all, so a clip
  // caught mid-proxy stayed "processing" forever with nothing behind it.
  resumeProcessingJobs().catch(() => {});

  // Abandoned resumable-upload parts (a phone that never came back).
  sweepStaleUploads()
    .then((n) => {
      if (n > 0) console.log(`[lyra-media] swept ${n} abandoned upload part(s)`);
    })
    .catch(() => {});

  // Exports get the opposite treatment: fail them rather than resume them. A
  // render is expensive and the user may no longer want it, so a row left
  // "rendering" by a restart becomes an explicit error they can re-run — not a
  // ghost that shows a spinner forever with no process behind it.
  // Speculative rendering during idle time. Opt-in per project and a no-op
  // until someone turns it on, so starting the loop unconditionally is safe.
  startPrerenderLoop();

  reapInterruptedExports()
    .then((n) => {
      if (n > 0) {
        console.log(
          `[lyra-engine] failed ${n} export(s) interrupted by a restart`,
        );
      }
    })
    .catch(() => {});

  // Same cause, second symptom: a render killed mid-flight also leaks its
  // Remotion asset cache (hundreds of MB to several GB each). Nothing collected
  // them, so they accumulated until an export died with ENOSPC on a full disk.
  sweepStaleRenderCaches()
    .then(({ removed, bytes }) => {
      if (removed > 0) {
        console.log(
          `[lyra-engine] removed ${removed} stale render cache(s), reclaimed ${(
            bytes /
            1024 ** 3
          ).toFixed(2)} GB`,
        );
      }
    })
    .catch(() => {});
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("[lyra-engine] fatal:", err);
  process.exit(1);
});
