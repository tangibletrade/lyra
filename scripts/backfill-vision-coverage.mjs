#!/usr/bin/env node
/**
 * Frame-coverage backfill (see ai/scenes.ts pickFrameTimestamps).
 *
 * `pickFrameTimestamps` had a dead-code fallback: when `sceneCuts` is empty the
 * `[0, duration]` bounds array always yields exactly one midpoint, so the
 * "no usable scenes — sample evenly" branch (guarded on `mids.length === 0`)
 * could never fire. On real, mostly-single-take footage this meant a whole
 * 500+ second clip was represented to search/shot-matching by ONE frame. This
 * script (a) asserts the fix in isolation, then (b) re-samples every video
 * asset's clipFrames/shots against the live data dir so existing assets are
 * not stuck with the pre-fix single-frame coverage forever.
 *
 * Like scripts/verify-reference-draft.mjs, this wrapper only registers tsx's
 * ESM loader before importing the .mts sibling, so the sibling can import the
 * engine's TypeScript sources directly (no prior build step, no running
 * server required — this talks to data/lyra.db directly).
 *
 * Run: node scripts/backfill-vision-coverage.mjs [projectId]
 *   (defaults to proj_kGecMcRjMH — the real demo project this item was scoped
 *   against). Does NOT touch LYRA_DATA_DIR, so it operates on the repo's real
 *   data/lyra.db, not a scratch copy.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const TSX_ESM_API = resolve(ENGINE_DIR, "node_modules/tsx/dist/esm/api/index.mjs");

const { register } = await import(pathToFileURL(TSX_ESM_API).href);
const api = register({ namespace: "backfill-vision-coverage" });

try {
  await api.import(
    pathToFileURL(resolve(__dirname, "backfill-vision-coverage.impl.mts")).href,
    import.meta.url,
  );
} finally {
  api.unregister();
}
