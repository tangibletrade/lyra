#!/usr/bin/env node
/**
 * Render-safety verification — two questions answered from ACTUAL PIXELS, not
 * from reading code:
 *
 *   1. FACE OCCLUSION. Is a motion graphic, title or caption parked on top of
 *      somebody's head? Every existing check in this repo reasons about the
 *      timeline document; none has ever looked at a rendered frame and asked
 *      whether the person in it is still visible. This samples stills through
 *      the LIVE engine's `GET /api/projects/:id/frame?t=`, runs the same
 *      object detector auto-reframe uses over each one, and measures how much
 *      of each detected head is under a graphic's box.
 *
 *      Caveat stated up front: there is no face detector here. The "head" is
 *      the top 35% of a COCO `person` box (see apps/engine/src/ai/occlusion.ts,
 *      which owns that approximation and documents how it is wrong). A hit
 *      means "go look at this frame", not "a face is provably covered".
 *
 *   2. CAPTION FONT FALLBACK. packages/compositions/src/fonts.ts appends a
 *      LOADED family (Anton for condensed stacks) so a host without Impact
 *      lands on Anton instead of a wide generic. Its unit tests prove the
 *      string manipulation; they cannot prove the renderer honoured it. This
 *      renders the same still twice — once as the project is, once with the
 *      caption font deliberately forced to a WIDE serif stack the guard is
 *      designed to leave alone — and compares ink coverage inside the caption
 *      band. Two renders that look the SAME mean the real one was already
 *      falling back to something wide, which is the silent failure this
 *      exists to catch.
 *
 * Run: node scripts/verify-render-safety.mjs --project <id> [options]
 *   --project <id>       (required) project to check
 *   --base-url <url>     engine base URL (default http://127.0.0.1:3333)
 *   --n <count>          max face-occlusion samples (default 12)
 *   --max-coverage <f>   head coverage that fails a frame (default 0.15)
 *   --timeout-ms <ms>    per-request bound, frames and ffmpeg alike (default 90000)
 *   --out <dir>          scratch dir for the PNGs (default under os tmpdir)
 *   --dry-run            print the sample plan and the font-check plan, render
 *                        nothing, mutate nothing
 *   --skip-faces         run only the font check
 *   --skip-font          run only the face check
 *
 * ⚠ THE FONT CHECK TEMPORARILY MUTATES THE PROJECT. `renderStillFrame` takes
 *   only (projectId, t) — the `docOverride` escape hatch exists on the export
 *   QUEUE, not on the still path or its REST route — so the only way to render
 *   the same frame under a different caption font through the live engine is
 *   to set it, render, and set it back. The script restores the original
 *   fontFamily in a finally block and prints the exact restore payload if that
 *   ever fails. Use --dry-run or --skip-font on a project you cannot risk.
 *
 * This wrapper's only job is registering tsx's ESM loader (resolved from
 * apps/engine/node_modules, where tsx is a devDependency) before importing the
 * .mts sibling holding the logic — same split, for the same reason, as
 * verify-draft-look.mjs/.impl.mts: write it once, in TypeScript, no build step.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const TSX_ESM_API = resolve(ENGINE_DIR, "node_modules/tsx/dist/esm/api/index.mjs");

const { register } = await import(pathToFileURL(TSX_ESM_API).href);
const api = register({ namespace: "verify-render-safety" });
try {
  await api.import(
    pathToFileURL(resolve(__dirname, "verify-render-safety.impl.mts")).href,
    import.meta.url,
  );
} finally {
  api.unregister();
}
