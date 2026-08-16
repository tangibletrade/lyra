import { listAssets, listProjects, type AssetMeta } from "../db/repo.js";
import { activeVisionModelId } from "./pipelines.js";
import { visionModelOf } from "./vision.js";
import { enqueueAnalysis } from "./analyze.js";

/**
 * Bulk re-indexing after a vision-model change.
 *
 * Changing the vision encoder does not invalidate anything on disk — it makes
 * stored embeddings *incomparable*. A 512-d CLIP frame vector cannot be scored
 * against a 768-d SigLIP2 query, so search and b-roll skip those assets
 * entirely (see visionFramesUsable). The analysis pipeline re-runs the vision
 * stage for a stale asset automatically, but only when something else causes
 * that asset to be analyzed again — which for a settled library is never.
 *
 * So without this, upgrading the model silently shrinks the searchable library
 * to "assets touched since the upgrade". This module is the deliberate sweep.
 *
 * Lives in its own file rather than in vision.ts because it needs analyze.ts,
 * and analyze.ts imports vision.ts — putting it there would form a cycle.
 */

/** Vision-index state for one asset. */
export type VisionIndexState =
  | "fresh" // embeddings from the active model — searchable
  | "stale" // embeddings from a superseded model — needs re-indexing
  | "unindexed"; // never analyzed, or analysis produced nothing

export function visionIndexState(asset: AssetMeta): VisionIndexState {
  if (!asset.clipFrames?.length) return "unindexed";
  return visionModelOf(asset) === activeVisionModelId() ? "fresh" : "stale";
}

/** Only visual assets can carry frame embeddings at all. */
function isVisual(a: AssetMeta): boolean {
  return a.kind === "video" || a.kind === "image";
}

export interface VisionIndexReport {
  /** The encoder queries are embedded with right now. */
  activeModel: string;
  fresh: number;
  stale: number;
  unindexed: number;
  /** Stale counts broken down by the model that produced them. */
  staleByModel: Record<string, number>;
  /** Asset ids needing a re-index, for callers that want to act per-asset. */
  staleAssetIds: string[];
}

/** Report the vision-index state of one project's assets. Read-only. */
export async function visionIndexReport(
  projectId: string,
): Promise<VisionIndexReport> {
  const assets = (await listAssets(projectId)).filter(isVisual);
  const report: VisionIndexReport = {
    activeModel: activeVisionModelId(),
    fresh: 0,
    stale: 0,
    unindexed: 0,
    staleByModel: {},
    staleAssetIds: [],
  };
  for (const a of assets) {
    const state = visionIndexState(a);
    report[state] += 1;
    if (state === "stale") {
      const from = visionModelOf(a);
      report.staleByModel[from] = (report.staleByModel[from] ?? 0) + 1;
      report.staleAssetIds.push(a.id);
    }
  }
  return report;
}

export interface ReindexResult extends VisionIndexReport {
  /** Assets this call actually put on the queue. */
  queued: string[];
  /** Stale assets already queued or running from an earlier call. */
  alreadyQueued: string[];
}

/**
 * Queue a re-index of every stale asset in a project.
 *
 * `enqueueAnalysis` is the right lever rather than a vision-only path: every
 * analysis stage skips itself when already "done", and the vision stage is the
 * one that re-runs on a model mismatch. So a stale asset costs one frame-
 * embedding pass and nothing else — no re-transcription.
 *
 * `includeUnindexed` also sweeps assets that never produced embeddings (failed
 * or never-run analysis). Off by default: those are a different problem with
 * their own recovery path (analyze-missing), and folding them in would make a
 * "re-index after a model change" call quietly retry unrelated failures.
 */
export async function reindexStaleVision(
  projectId: string,
  opts: { includeUnindexed?: boolean } = {},
): Promise<ReindexResult> {
  const assets = (await listAssets(projectId)).filter(isVisual);
  const report = await visionIndexReport(projectId);

  const targets = assets.filter((a) => {
    if (a.status !== "ready") return false; // never probed — nothing to embed
    const state = visionIndexState(a);
    return state === "stale" || (opts.includeUnindexed && state === "unindexed");
  });

  const queued: string[] = [];
  const alreadyQueued: string[] = [];
  for (const a of targets) {
    if (await enqueueAnalysis(projectId, a.id)) queued.push(a.id);
    else alreadyQueued.push(a.id);
  }
  return { ...report, queued, alreadyQueued };
}

export interface ReindexAllResult {
  activeModel: string;
  projects: Array<{ projectId: string; queued: number; stale: number }>;
  totalQueued: number;
  totalStale: number;
}

/**
 * Sweep every project the current user owns. This is the shape the upgrade
 * actually calls for — staleness is a property of the model change, not of any
 * one project, and asking a user to visit each project in turn is how a
 * library stays half-indexed.
 *
 * Owner-scoped throughout: `listProjects` and `listAssets` both read the
 * ambient user, so this cannot touch another account's assets.
 */
export async function reindexAllStaleVision(
  opts: { includeUnindexed?: boolean } = {},
): Promise<ReindexAllResult> {
  const projects = await listProjects();
  const out: ReindexAllResult = {
    activeModel: activeVisionModelId(),
    projects: [],
    totalQueued: 0,
    totalStale: 0,
  };
  for (const p of projects) {
    const res = await reindexStaleVision(p.id, opts);
    if (res.stale === 0 && res.queued.length === 0) continue;
    out.projects.push({
      projectId: p.id,
      queued: res.queued.length,
      stale: res.stale,
    });
    out.totalQueued += res.queued.length;
    out.totalStale += res.stale;
  }
  return out;
}
