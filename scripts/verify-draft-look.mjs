#!/usr/bin/env node
/**
 * Draft-vs-reference VISUAL check — the thing nobody has ever done for real.
 *
 * Every past claim that a built draft "looks like" its reference was made by
 * reading code, never by looking at pixels. This renders the draft through
 * the LIVE engine's `GET /api/projects/:id/frame?t=` endpoint at N sampled
 * timestamps, pulls the reference's own frames at the same timestamps with
 * the ffmpeg-static/ffprobe-static binaries already vendored in
 * node_modules, and diffs the four scalars the grade stage (ai/grade-ops.ts)
 * claims to match — mean luma, RMS contrast, mean saturation, warmth — plus
 * an ink-coverage figure over the reference's own measured caption band, so
 * a caption that is invisible or off-canvas shows up as a hard zero instead
 * of being silently missed by someone eyeballing a thumbnail.
 *
 * Deliberately requires a LIVE engine over HTTP (unlike verify-reference-
 * draft.mjs, which seeds a scratch db and calls planner code in-process) —
 * the whole point is exercising the real render path that has actually
 * wedged the engine before. Every HTTP request and every ffmpeg/ffprobe call
 * carries its own bounded timeout so a wedged engine fails this script fast
 * instead of hanging it too; see printRecoveryRecipe() below.
 *
 * This wrapper's only job is registering tsx's ESM loader (the same loader
 * `apps/engine`'s own `tsx watch` uses, resolved from apps/engine/node_modules
 * since tsx is that workspace's devDependency) before importing the .mts
 * sibling that holds the actual logic — same split as verify-reference-
 * draft.mjs/.impl.mts, for the same reason (write it once, in TypeScript,
 * without a build step).
 *
 * Run: node scripts/verify-draft-look.mjs --project <id> [options]
 *   --project <id>     (required) project to check
 *   --base-url <url>   engine base URL (default http://127.0.0.1:3333)
 *   --n <count>        number of sample timestamps (default 6)
 *   --timeout-ms <ms>  per-request bound for BOTH the frame fetch and each
 *                      ffmpeg/ffprobe call (default 45000 — well above the
 *                      7-10s a warm engine takes, well below the 13+ minute
 *                      wedge that motivated this script)
 *   --out <dir>        scratch dir for the PNG pairs (default under os tmpdir)
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const TSX_ESM_API = resolve(ENGINE_DIR, "node_modules/tsx/dist/esm/api/index.mjs");

const { register } = await import(pathToFileURL(TSX_ESM_API).href);
const api = register({ namespace: "verify-draft-look" });
try {
  await api.import(
    pathToFileURL(resolve(__dirname, "verify-draft-look.impl.mts")).href,
    import.meta.url,
  );
} finally {
  api.unregister();
}
