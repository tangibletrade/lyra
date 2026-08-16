#!/usr/bin/env node
/**
 * Capture-metadata backfill: recordedAt / GPS / device for assets ingested
 * before process.ts started extracting format_tags.
 *
 * Like scripts/backfill-vision-coverage.mjs, this wrapper only registers
 * tsx's ESM loader before importing the .mts sibling, so the sibling can
 * import the engine's TypeScript sources directly (no build step, no running
 * server required — this talks to data/lyra.db directly).
 *
 * Run: node scripts/backfill-capture-metadata.mjs <projectId>
 *   Positional project id, no default — pass the project you mean to touch.
 *   Does NOT touch LYRA_DATA_DIR, so it operates on the repo's real
 *   data/lyra.db, not a scratch copy.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const TSX_ESM_API = resolve(ENGINE_DIR, "node_modules/tsx/dist/esm/api/index.mjs");

const { register } = await import(pathToFileURL(TSX_ESM_API).href);
const api = register({ namespace: "backfill-capture-metadata" });

try {
  await api.import(
    pathToFileURL(resolve(__dirname, "backfill-capture-metadata.impl.mts")).href,
    import.meta.url,
  );
} finally {
  api.unregister();
}
