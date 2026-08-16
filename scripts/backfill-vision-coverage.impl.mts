/**
 * Implementation for scripts/backfill-vision-coverage.mjs — see that file's
 * header for why this runs under tsx instead of a build step.
 *
 * Two parts, run in order:
 *   1. assertCoverageFix() — pure, no data dir needed. Proves the starvation
 *      bug is actually fixed (empty sceneCuts now samples evenly across the
 *      whole duration) and that real-cuts behavior is unchanged. Aborts before
 *      touching any data if either fails.
 *   2. backfillProject() — re-samples clipFrames + rebuilds shots[] for every
 *      video asset in the given project, against the REAL data dir (no
 *      LYRA_DATA_DIR override here, unlike verify-reference-draft's scratch
 *      copy) so this actually repairs the live library, not a throwaway one.
 */
import { resolve } from "node:path";
import { strict as assert } from "node:assert";

const { pickFrameTimestamps } = await import("../apps/engine/src/ai/scenes.js");
const { initDb } = await import("../apps/engine/src/db/client.js");
const { listAssetsUnscoped, updateAsset } = await import(
  "../apps/engine/src/db/repo.js"
);
const { MEDIA_DIR } = await import("../apps/engine/src/paths.js");
const { analyzeFrames } = await import("../apps/engine/src/ai/vision.js");
const { buildShots } = await import("../apps/engine/src/ai/shots.js");

/* ------------------------------ part 1: proof ----------------------------- */

function assertCoverageFix(): void {
  // The starvation case: no detected cuts used to collapse to bounds
  // [0, duration] → exactly one midpoint, so the "sample evenly" fallback
  // (guarded on mids.length === 0) was dead code no matter how long the clip.
  const empty = pickFrameTimestamps([], 600, 20);
  assert.ok(
    empty.length >= 8,
    `expected >=8 timestamps for empty sceneCuts, got ${empty.length}: ${JSON.stringify(empty)}`,
  );
  const maxT = Math.max(...empty);
  assert.ok(
    maxT > 0.8 * 600,
    `expected sampling to span most of the 600s duration, max t was ${maxT}`,
  );
  console.log(
    `  PASS  pickFrameTimestamps([], 600, 20) -> ${empty.length} timestamps, max t ${maxT}`,
  );

  // Real cuts: this branch's arithmetic is untouched by the fix — one midpoint
  // per scene span, same as before. bounds [0,10,20,30,40] -> mids [5,15,25,35].
  const withCuts = pickFrameTimestamps([10, 20, 30], 40, 20);
  assert.deepEqual(
    withCuts,
    [5, 15, 25, 35],
    `expected unchanged midpoint behavior for real cuts, got ${JSON.stringify(withCuts)}`,
  );
  console.log(
    `  PASS  pickFrameTimestamps([10,20,30], 40, 20) unchanged -> ${JSON.stringify(withCuts)}`,
  );
}

/* --------------------------- part 2: live backfill ------------------------- */

interface AssetLike {
  id: string;
  kind: string;
  filename: string;
  originalUrl: string;
  duration?: number;
  sceneCuts?: number[];
  clipFrames?: Array<{ t: number; embedding: number[]; tags?: string[] }>;
  shots?: unknown[];
  tags?: string[];
  visionModel?: string;
  analysis?: Record<string, string>;
}

/** Mirrors ai/analyze.ts's private originalPathFor — same mapping, no export. */
function originalPathFor(asset: AssetLike): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url || !url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

async function backfillProject(projectId: string): Promise<void> {
  // Idempotent (CREATE TABLE IF NOT EXISTS) — safe even though the live engine
  // already ran this at boot; just makes the script runnable on its own too.
  await initDb();

  // Unscoped: this is a maintenance script running outside any request's ALS
  // auth scope, not a user-facing route — see repo.ts's doc comment on why
  // listAssets (owner-scoped) would return nothing here.
  const assets = (await listAssetsUnscoped(projectId)) as AssetLike[];
  const videos = assets.filter((a) => a.kind === "video");
  if (videos.length === 0) {
    console.log(`\nno video assets found for project ${projectId} — nothing to backfill`);
    return;
  }
  console.log(`\nbackfill -> project ${projectId}: ${videos.length} video asset(s)\n`);

  let touched = 0;
  let failed = 0;
  for (const asset of videos) {
    const input = originalPathFor(asset);
    if (!input) {
      console.log(`  SKIP  ${asset.id} (${asset.filename}) — no resolvable original file`);
      continue;
    }
    const dur = asset.duration ?? 0;
    const beforeFrames = asset.clipFrames?.length ?? 0;
    const beforeShots = asset.shots?.length ?? 0;
    const beforeModel = asset.visionModel ?? "(none)";

    // Deliberately unconditional — no visionModel-freshness check. The whole
    // point of this backfill is that a "fresh" model stamp does not mean the
    // frame COUNT is adequate, so an asset already on the active model still
    // gets re-sampled, not skipped.
    const timestamps = pickFrameTimestamps(asset.sceneCuts ?? [], dur, 20);
    const t0 = Date.now();
    let frames: AssetLike["clipFrames"];
    let tags: string[];
    let model: string;
    try {
      ({ frames, tags, model } = await analyzeFrames(input, timestamps));
    } catch (err) {
      failed++;
      console.log(
        `  FAIL  ${asset.id} (${asset.filename}) — vision: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    asset.clipFrames = frames;
    asset.tags = tags;
    asset.visionModel = model;
    asset.analysis = { ...(asset.analysis ?? {}), vision: "done" };

    let shots: unknown[] = [];
    try {
      shots = await buildShots(input, asset.sceneCuts, asset.duration, asset.clipFrames);
      asset.shots = shots;
      asset.analysis.shots = "done";
    } catch (err) {
      console.log(
        `  WARN  ${asset.id} (${asset.filename}) — shots join failed, clipFrames still updated: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    await updateAsset(asset as never);
    touched++;
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(
      `  DONE  ${asset.id} (${asset.filename}, ${dur}s, was ${beforeModel}) — ` +
        `clipFrames ${beforeFrames} -> ${frames?.length ?? 0}, shots ${beforeShots} -> ${shots.length} (${dt}s)`,
    );
  }
  console.log(
    `\nbackfilled ${touched}/${videos.length} video asset(s) in project ${projectId}` +
      (failed ? ` (${failed} failed — see FAIL lines above)` : ""),
  );
}

async function main(): Promise<void> {
  console.log("\nbackfill-vision-coverage: proving the fix first\n");
  assertCoverageFix();

  const projectId = process.argv[2] || "proj_kGecMcRjMH";
  await backfillProject(projectId);
}

await main();
