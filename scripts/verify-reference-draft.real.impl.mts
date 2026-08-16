/**
 * Real-project fidelity scorecard — the .mts sibling run by the child process
 * `verify-reference-draft.mjs` spawns when invoked with `--project <id>`.
 *
 * Deliberately a SEPARATE process (not just a second code path inside
 * verify-reference-draft.impl.mts) because `apps/engine/src/paths.ts` reads
 * `LYRA_DATA_DIR` into a top-level `const DATA_DIR` the first time it is
 * imported — once the fixture run has imported it with the scratch dir
 * override in place, nothing in-process can point a fresh db client back at
 * the real data dir. A clean child process with `LYRA_DATA_DIR` unset lets
 * `paths.ts` fall through to its real default (`<repo>/data`) instead.
 *
 * Strictly read-only: unlike the fixture run, this never calls `initDb` /
 * `ensureOwnerColumns` (which CREATE TABLE / ALTER TABLE against whatever db
 * they're pointed at) or `applyOps` — only `listAssets` / `getProject`
 * (SELECTs) against the real on-disk db the running engine also uses.
 */
import { cosine } from "../apps/engine/src/ai/pipelines.js";
import { visionFramesUsable } from "../apps/engine/src/ai/vision.js";
import { rhythmFromCuts } from "../apps/engine/src/ai/rhythm.js";
import {
  buildStoryboard,
  planReferenceDraft,
  ReferenceDraftError,
  type ReferenceDraftAssignment,
  type StoryboardShot,
} from "../apps/engine/src/ai/reference-draft.js";
import { listAssets, type AssetMeta } from "../apps/engine/src/db/repo.js";
import { emptyProject } from "@lyra/timeline";
import { DATA_DIR } from "../apps/engine/src/paths.js";

const projectId = process.env.LYRA_VERIFY_PROJECT_ID;
if (!projectId) {
  console.error("verify-reference-draft.real.impl.mts: LYRA_VERIFY_PROJECT_ID not set");
  process.exit(1);
}

/** Minimum draft duration as a fraction of the reference's, below which the
 * draft is clearly not "the same length edit" regardless of shot matching. */
const MIN_DURATION_FRACTION = 0.85;
/** Truncated-shot tolerance — sub-frame rounding noise, not a real shortfall. */
const TRUNCATION_EPS = 0.05;

async function main(): Promise<void> {
  console.log(`\nreference-draft real-project scorecard → ${projectId}`);
  console.log(`  data dir (read-only): ${DATA_DIR}\n`);

  const assets = await listAssets(projectId!);
  if (assets.length === 0) {
    console.log(`  FAIL  project has assets\n        no assets found for ${projectId} under ${DATA_DIR}`);
    process.exitCode = 1;
    return;
  }

  const reference = assets.find((a) => a.isReference);
  if (!reference) {
    console.log("  FAIL  project has a reference asset\n        no asset with isReference=true");
    process.exitCode = 1;
    return;
  }

  const refRhythm = rhythmFromCuts(reference.sceneCuts, reference.duration);
  if (!refRhythm) {
    console.log(
      `  FAIL  reference rhythm computable\n        ${reference.filename} has no sceneCuts/duration — run analysis first`,
    );
    process.exitCode = 1;
    return;
  }

  // Same candidate-footage filter planReferenceDraft applies internally —
  // reused here only to report on it (never to re-decide what the planner did).
  const footage = assets.filter(
    (a) =>
      a.id !== reference.id &&
      !a.isReference &&
      (a.kind === "video" || a.kind === "image") &&
      (a.duration ?? 0) > 0.04,
  );
  const thinFootage = footage.filter((a) => (a.clipFrames?.length ?? 0) < 2).length;

  let plan;
  let storyboard;
  try {
    storyboard = buildStoryboard(reference);
    plan = planReferenceDraft({
      project: emptyProject(projectId!),
      assets,
      reference,
    });
  } catch (err) {
    const detail = err instanceof ReferenceDraftError ? `${err.code}: ${err.message}` : String(err);
    console.log(`  FAIL  planReferenceDraft succeeds on real data\n        ${detail}`);
    process.exitCode = 1;
    return;
  }

  const shotByIndex = new Map<number, StoryboardShot>(storyboard.shots.map((s) => [s.index, s]));
  const assetById = new Map<string, AssetMeta>(assets.map((a) => [a.id, a]));

  const visualScores = plan.assignments.map((a) => visualSubScore(a, shotByIndex, assetById));
  const meanVisual = visualScores.length ? round(mean(visualScores)) : 0;
  const minVisual = visualScores.length ? round(Math.min(...visualScores)) : 0;

  const truncated = plan.assignments.filter(
    (a) => round(a.trimEnd - a.trimStart) < a.targetLength - TRUNCATION_EPS,
  ).length;
  const distinctAssets = new Set(plan.assignments.map((a) => a.assetId)).size;

  const draftLengths = plan.assignments.map((a) => round(a.trimEnd - a.trimStart));
  const draftDuration = round(draftLengths.reduce((s, n) => s + n, 0));
  const draftShotCount = plan.assignments.length;
  const draftCutsPerMinute =
    draftDuration > 0 ? round(((draftShotCount - 1) / draftDuration) * 60) : 0;

  console.log("  reference vs draft");
  console.log("  " + "─".repeat(60));
  row("shot count", refRhythm.shotCount, draftShotCount);
  row("total duration (s)", reference.duration, draftDuration);
  row("median shot length (s)", refRhythm.medianShotLength, median(draftLengths));
  row("p25 shot length (s)", refRhythm.p25, percentile(draftLengths, 0.25));
  row("p75 shot length (s)", refRhythm.p75, percentile(draftLengths, 0.75));
  row("cuts per minute", refRhythm.cutsPerMinute, draftCutsPerMinute);
  console.log("");
  console.log(`  draft mean visual sub-score     ${meanVisual}`);
  console.log(`  draft min visual sub-score      ${minVisual}`);
  console.log(`  truncated shots                 ${truncated} / ${draftShotCount}`);
  console.log(`  distinct assets used            ${distinctAssets}`);
  console.log(`  footage assets with <2 clipFrames  ${thinFootage} / ${footage.length}`);
  console.log("");

  let failed = false;
  if (meanVisual === 0) {
    console.log("  FAIL  mean visual sub-score is 0 — the visual term is contributing nothing");
    failed = true;
  } else {
    console.log("  PASS  mean visual sub-score is nonzero");
  }

  const durationFraction = reference.duration ? draftDuration / reference.duration : 0;
  if (durationFraction < MIN_DURATION_FRACTION) {
    console.log(
      `  FAIL  draft duration ${draftDuration}s is ${(durationFraction * 100).toFixed(0)}% of reference ${reference.duration}s (need ≥${MIN_DURATION_FRACTION * 100}%)`,
    );
    failed = true;
  } else {
    console.log(
      `  PASS  draft duration ${draftDuration}s is ${(durationFraction * 100).toFixed(0)}% of reference ${reference.duration}s`,
    );
  }

  process.exitCode = failed ? 1 : 0;
}

function row(label: string, ref: number | undefined, draft: number): void {
  const refStr = (ref ?? 0).toFixed(2).padStart(8);
  const draftStr = draft.toFixed(2).padStart(8);
  console.log(`  ${label.padEnd(24)} reference ${refStr}   draft ${draftStr}`);
}

/** Recompute the VISUAL term alone (scoreCandidate in reference-draft.ts blends
 * it with tag/motion) — the planner never exposes sub-scores, so this mirrors
 * that one term exactly against the shot/asset/span the planner actually
 * picked, to catch it silently going to zero without re-deriving the whole
 * blended score (which would hide a zeroed term inside a nonzero total). */
function visualSubScore(
  assignment: ReferenceDraftAssignment,
  shotByIndex: Map<number, StoryboardShot>,
  assetById: Map<string, AssetMeta>,
): number {
  const shot = shotByIndex.get(assignment.shotIndex);
  const asset = assetById.get(assignment.assetId);
  if (!shot?.embedding || !asset || !visionFramesUsable(asset)) return 0;
  let best = 0;
  for (const f of asset.clipFrames ?? []) {
    if (f.t < assignment.trimStart || f.t > assignment.trimEnd) continue;
    const sim = cosine(shot.embedding, f.embedding);
    if (sim > best) best = sim;
  }
  return best;
}

function mean(nums: number[]): number {
  return nums.reduce((s, n) => s + n, 0) / nums.length;
}

function median(nums: number[]): number {
  return percentile(nums, 0.5);
}

/** Linear-interpolated percentile — same method as ai/rhythm.ts's private one,
 * duplicated here (only two lines) rather than exporting it just for this. */
function percentile(nums: number[], q: number): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  if (sorted.length === 1) return round(sorted[0]!);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return round(sorted[lo]!);
  return round(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo));
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

await main();
