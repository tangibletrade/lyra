import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { rhythmFromCuts, paceLabel, type Rhythm } from "./rhythm.js";

/**
 * "Match the reference's pacing" — the cut half of reference-driven editing.
 *
 * The reference's cutting habit (median shot length) is measured from its scene
 * cuts; every placed clip that runs much longer than that gets shortened toward
 * it, and the gap is rippled closed. Clips already at or below the target are
 * left completely alone — pacing means "stop holding shots too long", not
 * "make every shot identical", and padding short clips would invent footage.
 *
 * Returns ops rather than applying them, exactly like caption planning, so the
 * editor posts them through /ops/batch and the whole retime is one undo.
 */

export interface PacingPlanInput {
  project: Project;
  assets: AssetMeta[];
  /** The reference asset to match. */
  reference: AssetMeta;
  /**
   * Only trim clips longer than target × this. Below it the clip is close
   * enough that cutting would be fussy churn rather than a pacing change.
   */
  tolerance?: number;
  /** Never cut a clip below this many seconds, whatever the target says. */
  minClipSeconds?: number;
}

export interface PacingClipChange {
  itemId: string;
  filename: string;
  before: number;
  after: number;
}

export interface PacingPlan {
  ops: Array<{ op: string; args: Record<string, unknown> }>;
  /** Rhythm measured from the reference. */
  reference: Rhythm;
  /** Rhythm of the current timeline, measured the same way. */
  current: { clipCount: number; medianClipLength: number; pace: string };
  targetShotLength: number;
  changes: PacingClipChange[];
  /** Seconds removed in total. */
  secondsRemoved: number;
}

export class PacingError extends Error {
  constructor(
    readonly code: "NO_REFERENCE_RHYTHM" | "NOTHING_TO_TIGHTEN",
    message: string,
  ) {
    super(message);
    this.name = "PacingError";
  }
}

type MediaItem = { id: string; type: string; start: number; end: number; assetId?: string; trimStart?: number; trimEnd?: number };

export function planPacing(input: PacingPlanInput): PacingPlan {
  const { project, assets, reference } = input;
  const tolerance = input.tolerance ?? 1.35;
  const minClip = input.minClipSeconds ?? 0.6;

  const refRhythm = rhythmFromCuts(reference.sceneCuts, reference.duration);
  if (!refRhythm) {
    throw new PacingError(
      "NO_REFERENCE_RHYTHM",
      "The reference has no scene-cut data yet — run analysis on it first.",
    );
  }
  const target = refRhythm.medianShotLength;

  const byId = new Map(assets.map((a) => [a.id, a]));
  const placed: Array<{ trackId: string; item: MediaItem }> = [];
  for (const track of project.tracks) {
    for (const item of track.items as unknown as MediaItem[]) {
      if (item.type === "video" || item.type === "image") {
        placed.push({ trackId: track.id, item });
      }
    }
  }

  const lengths = placed
    .map(({ item }) => item.end - item.start)
    .filter((d) => d > 0)
    .sort((a, b) => a - b);
  const currentMedian =
    lengths.length === 0
      ? 0
      : lengths.length % 2
        ? lengths[(lengths.length - 1) / 2]!
        : (lengths[lengths.length / 2 - 1]! + lengths[lengths.length / 2]!) / 2;

  // Decide the cuts first; the ripple depends on knowing every change up front.
  const changes: PacingClipChange[] = [];
  const newLengthById = new Map<string, number>();
  for (const { item } of placed) {
    const dur = item.end - item.start;
    if (dur <= target * tolerance) continue;
    const next = Math.max(minClip, target);
    if (next >= dur - 0.04) continue; // no meaningful change
    newLengthById.set(item.id, next);
    changes.push({
      itemId: item.id,
      filename: byId.get(item.assetId ?? "")?.filename ?? item.assetId ?? item.id,
      before: round(dur),
      after: round(next),
    });
  }
  if (changes.length === 0) {
    throw new PacingError(
      "NOTHING_TO_TIGHTEN",
      `Every placed clip is already at or under the reference's ${target}s median shot length.`,
    );
  }

  // Per track, walk left→right: shorten the marked clips and pull everything
  // after them back by the accumulated saving so no gaps are left behind.
  const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
  let secondsRemoved = 0;
  for (const track of project.tracks) {
    const items = [...(track.items as unknown as MediaItem[])].sort(
      (a, b) => a.start - b.start,
    );
    let shift = 0;
    for (const item of items) {
      const newStart = round(Math.max(0, item.start - shift));
      const targetLen = newLengthById.get(item.id);
      // Move first, then trim: both ops take TIMELINE seconds, so trimming to a
      // pre-move end would put the tail in the wrong place. `trimItem` adjusts
      // trimStart/trimEnd for media itself, so the source in-point is kept and
      // the clip simply ends earlier — no hand-rolled trim arithmetic.
      if (newStart !== round(item.start)) {
        ops.push({
          op: "moveItem",
          args: { itemId: item.id, start: newStart, trackId: track.id },
        });
      }
      if (targetLen != null) {
        const saving = item.end - item.start - targetLen;
        ops.push({
          op: "trimItem",
          args: { itemId: item.id, end: round(newStart + targetLen) },
        });
        shift += saving;
        secondsRemoved += saving;
      }
    }
  }

  return {
    ops,
    reference: refRhythm,
    current: {
      clipCount: placed.length,
      medianClipLength: round(currentMedian),
      pace: currentMedian > 0 ? paceLabel(currentMedian) : "unknown",
    },
    targetShotLength: target,
    changes,
    secondsRemoved: round(secondsRemoved),
  };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
