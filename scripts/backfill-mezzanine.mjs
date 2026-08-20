#!/usr/bin/env node
/**
 * Mezzanine backfill: probe keyframe spacing and, for sparse sources only,
 * build the render-safe CFR copy for assets ingested before media/keyframes.ts
 * existed.
 *
 * Like scripts/backfill-capture-metadata.mjs, this wrapper only registers tsx's
 * ESM loader before importing the .mts sibling, so the sibling can import the
 * engine's TypeScript sources directly (no build step, no running server — it
 * talks to data/lyra.db directly).
 *
 * Run: node scripts/backfill-mezzanine.mjs <projectId> [--force] [--dry-run]
 *   Positional project id, no default — pass the project you mean to touch.
 *   --dry-run  probe and report only; write nothing.
 *   --force    build a mezzanine for every video, not just sparse ones.
 *
 * Expect most assets to report "dense" and be skipped. That is the point: each
 * mezzanine is a full-resolution second copy on disk, so it is only worth
 * building where seeking is actually degraded.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const TSX_ESM_API = resolve(ENGINE_DIR, "node_modules/tsx/dist/esm/api/index.mjs");

const { register } = await import(pathToFileURL(TSX_ESM_API).href);
const api = register({ namespace: "backfill-mezzanine" });

try {
  await api.import(
    pathToFileURL(resolve(__dirname, "backfill-mezzanine.impl.mts")).href,
    import.meta.url,
  );
} finally {
  api.unregister();
}
