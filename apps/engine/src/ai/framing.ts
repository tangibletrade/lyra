import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { OpSpec } from "../services/apply-ops.js";
import { collectReframeOps, needsReframe } from "./reframe.js";

/**
 * Subject-aware framing at placement (Wave 15+): the `place` stage (and
 * story-draft.ts before it) cover-scales any clip whose aspect doesn't match
 * the canvas with a dead-center `x:0,y:0` crop — fine when the subject is
 * centered, but it cuts people out of frame on a 16:9 clip dropped onto a
 * 9:16 canvas. This stage re-runs the same subject-following pan math the
 * reframe/export path already has (ai/reframe.ts's `collectReframeOps`) on
 * just the items that need it, right after placement and before punch-ins
 * (which merge only `transform.scale` keyframes and would otherwise be fine
 * running before or after, but MUST run after so its "loose" base scale
 * reads the transform framing just wrote).
 */
export interface FramingReport {
  /** Items a reframe plan was actually computed and folded for. */
  reframed: number;
  skipped: Array<{ itemId: string; reason: string }>;
  /** How the subject was located, from the first reframed item. */
  detector?: string;
  /** Ids of the items that were reframed. */
  itemIds: string[];
}

/**
 * Plan the framing ops for a doc's video items whose asset aspect doesn't
 * match the canvas. Restricts to `opts.itemIds` when given (the beats a
 * story-draft build just placed); otherwise considers every video item.
 * Cheaply short-circuits to a no-op (no model load, no ffmpeg) when nothing
 * on the timeline needs it.
 */
export async function planFraming(
  doc: Project,
  assets: AssetMeta[],
  opts?: { itemIds?: string[]; forceFallback?: boolean },
): Promise<{ ops: OpSpec[]; report: FramingReport }> {
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const wantIds = opts?.itemIds && opts.itemIds.length ? new Set(opts.itemIds) : null;
  const hiddenTracks = new Set(doc.tracks.filter((t) => t.hidden).map((t) => t.id));

  const candidateIds: string[] = [];
  for (const track of doc.tracks) {
    if (hiddenTracks.has(track.id)) continue;
    for (const item of track.items) {
      if (item.type !== "video") continue;
      if (item.locked) continue;
      if (wantIds && !wantIds.has(item.id)) continue;
      const v = item as { assetId?: string };
      const asset = v.assetId ? assetById.get(v.assetId) : undefined;
      if (needsReframe(asset, doc.width, doc.height)) candidateIds.push(item.id);
    }
  }

  if (candidateIds.length === 0) {
    return { ops: [], report: { reframed: 0, skipped: [], itemIds: [] } };
  }

  const { ops, results, skipped } = await collectReframeOps(doc, assets, {
    targetWidth: doc.width,
    targetHeight: doc.height,
    itemIds: candidateIds,
    forceFallback: opts?.forceFallback ?? process.env.LYRA_REFRAME_FALLBACK === "1",
  });

  return {
    ops,
    report: {
      reframed: results.length,
      skipped,
      detector: results[0]?.detector,
      itemIds: results.map((r) => r.itemId),
    },
  };
}
