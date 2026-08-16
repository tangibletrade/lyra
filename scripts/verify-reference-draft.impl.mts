/**
 * Implementation for scripts/verify-reference-draft.mjs — a .mts sibling so it
 * runs under tsx (registered by the .mjs wrapper) and can import the engine's
 * TypeScript sources directly, the same way isolation-test.mjs runs the whole
 * engine under tsx rather than requiring a prior build step.
 *
 * Deliberately does NOT boot the HTTP engine (no `listen`, no port): it seeds a
 * scratch SQLite db with the exact boot sequence `src/index.ts` runs before it
 * binds a port (initDb → ensureOwnerColumns), then calls the real production
 * code paths in-process —
 *   ai/reference-draft.ts    (the planner under test)
 *   services/apply-ops.ts    (the SAME function POST /ops/batch calls)
 * — so this is a true exercise of "plan, then apply the plan's ops" without
 * needing a live server, a browser, or any ML model (scene-cut rhythm needs
 * only ffmpeg-free arithmetic over fabricated `sceneCuts`/`duration`).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const DATA_DIR = mkdtempSync(resolve(tmpdir(), "lyra-refdraft-"));
// Must be set BEFORE any engine module is imported — apps/engine/src/paths.ts
// reads it at import time, and every db module resolves its file relative to it.
process.env.LYRA_DATA_DIR = DATA_DIR;

const { initDb } = await import("../apps/engine/src/db/client.js");
const { ensureOwnerColumns } = await import("../apps/engine/src/auth/ownership.js");
const { createProject, insertAsset } = await import("../apps/engine/src/db/repo.js");
const { emptyProject } = await import("@lyra/timeline");
const { planReferenceDraft, ReferenceDraftError } = await import(
  "../apps/engine/src/ai/reference-draft.js"
);
const { rhythmFromCuts } = await import("../apps/engine/src/ai/rhythm.js");
const { applyOps, ApplyOpsError } = await import("../apps/engine/src/services/apply-ops.js");
const { getProject } = await import("../apps/engine/src/db/repo.js");

type AssetMetaLike = Record<string, unknown>;

let passed = 0;
let failed = 0;
function ok(name: string, extra = ""): void {
  passed++;
  console.log(`  PASS  ${name}${extra ? "  · " + extra : ""}`);
}
function bad(name: string, detail: string): void {
  failed++;
  console.log(`  FAIL  ${name}\n        ${detail}`);
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

async function main(): Promise<void> {
  console.log(`\nreference-draft verify → scratch data dir ${DATA_DIR}\n`);

  await initDb();
  await ensureOwnerColumns();

  const projectId = "verify_refdraft";
  await createProject(emptyProject(projectId, "reference-draft verify"));

  /*
   * Reference: a 30s video cut into 10 even 3s shots — a deliberately regular
   * rhythm so the expected shot count (10) and median length (3s) are exact
   * numbers to check the draft against, rather than something itself derived
   * from a percentile calculation the test would then be trusting blindly.
   */
  const REF_DURATION = 30;
  const refCuts = Array.from({ length: 9 }, (_, i) => (i + 1) * 3); // 9 cuts → 10 shots
  const reference: AssetMetaLike = {
    id: "video_ref",
    projectId,
    kind: "video",
    filename: "reference.mp4",
    status: "ready",
    originalUrl: "/media/verify_refdraft/video_ref/original.mp4",
    duration: REF_DURATION,
    sceneCuts: refCuts,
    isReference: true,
    createdAt: Date.now(),
  };
  await insertAsset(reference as never);

  // Two footage assets, long enough to source all 10 shots between them with
  // room to spare — the planner must never need to reuse a span.
  const footage1: AssetMetaLike = {
    id: "video_a",
    projectId,
    kind: "video",
    filename: "footage-a.mp4",
    status: "ready",
    originalUrl: "/media/verify_refdraft/video_a/original.mp4",
    duration: 40,
    createdAt: Date.now(),
  };
  const footage2: AssetMetaLike = {
    id: "video_b",
    projectId,
    kind: "video",
    filename: "footage-b.mp4",
    status: "ready",
    originalUrl: "/media/verify_refdraft/video_b/original.mp4",
    duration: 40,
    createdAt: Date.now(),
  };
  await insertAsset(footage1 as never);
  await insertAsset(footage2 as never);

  const { listAssets } = await import("../apps/engine/src/db/repo.js");
  const assets = await listAssets(projectId);
  const refAsset = assets.find((a) => a.id === "video_ref")!;

  const refRhythm = rhythmFromCuts(refAsset.sceneCuts, refAsset.duration);
  if (!refRhythm) {
    bad("reference rhythm computable", "rhythmFromCuts returned null for the fabricated reference");
    return finish();
  }
  ok(
    "reference rhythm",
    `${refRhythm.shotCount} shots, median ${refRhythm.medianShotLength}s`,
  );

  /* -------------------------- plan (the unit under test) ------------------ */
  let plan;
  try {
    plan = planReferenceDraft({
      project: emptyProject(projectId), // planner does not read tracks; timeline is empty regardless
      assets,
      reference: refAsset,
    });
  } catch (err) {
    const detail = err instanceof ReferenceDraftError ? `${err.code}: ${err.message}` : String(err);
    bad("planReferenceDraft succeeds", detail);
    return finish();
  }

  if (plan.ops.length > 0 && plan.ops.every((o) => o.op === "addItem")) {
    ok("plan returns ONLY addItem ops", `${plan.ops.length} ops`);
  } else {
    bad("plan returns only addItem ops", JSON.stringify(plan.ops.map((o) => o.op)));
  }

  const referencesReferenceAsset = plan.ops.some(
    (o) => (o.args as { item?: { assetId?: string } }).item?.assetId === refAsset.id,
  );
  if (!referencesReferenceAsset) ok("no op places the reference asset itself");
  else bad("reference asset excluded", "an addItem op targets the reference asset");

  /* --------------------------- apply (POST /ops/batch path) --------------- */
  try {
    await applyOps(projectId, plan.ops, { source: { kind: "ui" } });
    ok("applyOps accepts the plan's ops", "same function POST /ops/batch calls");
  } catch (err) {
    const detail = err instanceof ApplyOpsError ? `${err.code}: ${err.message}` : String(err);
    bad("applyOps accepts the plan's ops", detail);
    return finish();
  }

  const row = await getProject(projectId);
  const items = (row?.project.tracks ?? []).flatMap((t) => t.items) as Array<{
    type: string;
    assetId?: string;
    start: number;
    end: number;
  }>;
  const clips = items.filter((i) => i.type === "video" || i.type === "image");
  const stillHasReference = clips.some((i) => i.assetId === refAsset.id);
  if (!stillHasReference) ok("timeline has no item whose assetId is the reference");
  else bad("timeline excludes reference asset", "a placed clip's assetId is the reference");

  const draftCount = clips.length;
  const draftMedian = median(clips.map((i) => round(i.end - i.start)));

  const countTolerance = refRhythm.shotCount * 0.1;
  const countOk = Math.abs(draftCount - refRhythm.shotCount) <= countTolerance;
  const medianTolerance = refRhythm.medianShotLength * 0.2;
  const medianOk = Math.abs(draftMedian - refRhythm.medianShotLength) <= medianTolerance;

  console.log("\n  reference vs draft");
  console.log("  " + "─".repeat(44));
  console.log(
    `  shot count      reference ${String(refRhythm.shotCount).padStart(4)}   draft ${String(draftCount).padStart(4)}   (±10% ⇒ tolerance ${countTolerance.toFixed(1)})`,
  );
  console.log(
    `  median length   reference ${refRhythm.medianShotLength.toFixed(2).padStart(6)}s  draft ${draftMedian.toFixed(2).padStart(6)}s  (±20% ⇒ tolerance ${medianTolerance.toFixed(2)}s)`,
  );
  console.log("");

  if (countOk) ok("clip count within ±10% of reference shotCount");
  else bad("clip count within ±10%", `reference ${refRhythm.shotCount}, draft ${draftCount}`);

  if (medianOk) ok("median clip length within 20% of reference medianShotLength");
  else
    bad(
      "median clip length within 20%",
      `reference ${refRhythm.medianShotLength}s, draft ${draftMedian}s`,
    );

  finish();
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function finish(): void {
  console.log(`\n${"─".repeat(48)}`);
  console.log(`  ${passed} passed · ${failed} failed`);
  try {
    rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
  process.exitCode = failed ? 1 : 0;
}

await main();
