import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

/**
 * Lyra engine — Node (Hono) on :3333. Single source of truth for the timeline
 * document; the only DB writer. Wave 0 ships only a health check + data dir
 * bootstrap; routes, WS, MCP, media, render land in later waves.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
// data/ lives at the repo root (../../../data relative to apps/engine/src).
export const DATA_DIR = resolve(__dirname, "../../../data");
export const PORT = Number(process.env.PORT ?? 3333);

function ensureDataDir(): void {
  mkdirSync(resolve(DATA_DIR, "media"), { recursive: true });
  mkdirSync(resolve(DATA_DIR, "models"), { recursive: true });
}

export const app = new Hono();

app.get("/health", (c) => c.json({ ok: true, service: "lyra-engine" }));

ensureDataDir();

serve({ fetch: app.fetch, port: PORT }, (info) => {
  // eslint-disable-next-line no-console
  console.log(`[lyra-engine] listening on http://localhost:${info.port}`);
});
