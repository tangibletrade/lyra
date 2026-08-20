#!/usr/bin/env node
/**
 * Sound-design verification — the two claims that are otherwise unfalsifiable.
 *
 * 1. LEVEL (the export actually got limited). Measures the shipped mp4 with
 *    ffmpeg's `ebur128=peak=true` (EBU R128 true peak, i.e. 4x-oversampled —
 *    the only number that means anything about inter-sample overs) plus
 *    `astats` for the raw sample peak, and asserts true peak <= -0.2 dBTP,
 *    the ceiling render/master-bus.ts's `alimiter=limit=0.977` sets. Reading
 *    the ffmpeg args in queue.ts proves the pass was WIRED; only measuring the
 *    output proves it RAN and did something.
 *
 * 2. DEDUPE (the sound-design pass is not creating an asset row per drop).
 *    Reads a live project and asserts the number of SFX assets equals the
 *    number of DISTINCT library sounds used — not the number of placements.
 *    Before meme/sfx.ts's `ensureSfxAsset`, dropping 30 clicks created 30
 *    identical assets and 30 processing jobs; that regression is invisible in
 *    the timeline (it renders identically) and only shows up here.
 *
 * Either check runs on its own; pass both flags to run both.
 *
 * Run: node scripts/verify-sound-design.mjs --file <export.mp4> --project <id>
 *   --file <path>          exported mp4 (or any media file) to measure
 *   --project <id>         project to check for SFX asset dedupe (needs a
 *                          running engine)
 *   --base-url <url>       engine base URL (default http://127.0.0.1:3333)
 *   --max-true-peak <dBTP> ceiling to assert (default -0.2)
 *   --timeout-ms <ms>      per-request / per-ffmpeg bound (default 120000)
 *
 * Exit 0 = all requested checks passed, 1 = a check failed, 2 = usage/setup.
 *
 * This wrapper's only job is registering tsx's ESM loader (the same loader
 * `apps/engine`'s own `tsx watch` uses, resolved from apps/engine/node_modules
 * since tsx is that workspace's devDependency) before importing the .mts
 * sibling that holds the actual logic — same split as verify-draft-look.mjs
 * /.impl.mts, for the same reason (write it once, in TypeScript, no build).
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const TSX_ESM_API = resolve(ENGINE_DIR, "node_modules/tsx/dist/esm/api/index.mjs");

const { register } = await import(pathToFileURL(TSX_ESM_API).href);
const api = register({ namespace: "verify-sound-design" });
try {
  await api.import(
    pathToFileURL(resolve(__dirname, "verify-sound-design.impl.mts")).href,
    import.meta.url,
  );
} finally {
  api.unregister();
}
