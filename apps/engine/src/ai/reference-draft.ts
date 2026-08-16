import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { rhythmFromCuts, type Rhythm } from "./rhythm.js";
import { cosine } from "./pipelines.js";
import { visionFramesUsable } from "./vision.js";

/**
 * Reference storyboard → shot-matched rough-draft planner.
 *
 * Everything else that touches a reference video either renders prose about it
 * (ai/reference.ts) or reshapes clips a human already placed (ai/pacing-ops.ts
 * — it iterates `project.tracks`, so it has nothing to iterate on an EMPTY
 * timeline). Neither can answer the actual product question: "cut MY footage
 * so it has the same shot count, order, and durations as the reference." This
 * module is that missing selection/sequencing step.
 *
 * Two phases, mirroring how a human would do this:
 *   1. `buildStoryboard` reads the reference as an ordered list of target shots
 *      (start/end/length, plus whatever visual signal we have for each one).
 *   2. `planReferenceDraft` greedily assigns each target shot the best-scoring
 *      UNUSED span of the user's own footage, then emits `addItem` ops that lay
 *      the picks back-to-back on the timeline in the reference's shot order.
 *
 * Returns ops rather than applying them, exactly like caption/pacing planning,
 * so the editor posts them through /ops/batch and the whole draft is one undo.
 */

/* -------------------------------------------------------------------------- */
/* Storyboard                                                                  */
/* -------------------------------------------------------------------------- */

export interface StoryboardShot {
  /** Position in the reference's shot order (0-based). */
  index: number;
  /** Reference-time seconds. */
  start: number;
  end: number;
  length: number;
  /** Representative CLIP frame embedding for this shot, when one is available. */
  embedding?: number[];
  tags?: string[];
  /** Reference asset's overall motion figure (0–1), reused per-shot as a proxy. */
  motion?: number;
}

export interface Storyboard {
  shots: StoryboardShot[];
  rhythm: Rhythm;
}

/**
 * A per-shot record, IF an upstream analysis stage ever lands one on the
 * asset. Nothing in the codebase produces this yet — `buildStoryboard` reads
 * it structurally (an optional field probed at runtime, not imported from
 * db/repo.ts) so this module ships and typechecks whether or not that stage
 * exists, and starts using real per-shot embeddings/tags/motion the moment it
 * does, with no call-site change required.
 */
interface ShotRecordLike {
  start: number;
  end: number;
  embedding?: number[];
  tags?: string[];
  motion?: number;
}

export class ReferenceDraftError extends Error {
  constructor(
    readonly code: "NO_REFERENCE_RHYTHM" | "NO_FOOTAGE" | "NOTHING_TO_PLACE",
    message: string,
  ) {
    super(message);
    this.name = "ReferenceDraftError";
  }
}

/**
 * Turn a reference asset into an ordered list of target shots.
 *
 * Prefers a `shots` array on the asset (structural — see `ShotRecordLike`)
 * when one is present, since real per-shot embeddings/tags/motion score far
 * better than the fallback below. Otherwise derives shots the same way
 * `rhythmFromCuts` does — `sceneCuts` split the duration into shots — and
 * approximates each shot's embedding with the nearest sampled CLIP frame
 * (`clipFrames`), which exist today and need no new analysis stage.
 */
export function buildStoryboard(reference: AssetMeta): Storyboard {
  const rhythm = rhythmFromCuts(reference.sceneCuts, reference.duration);
  if (!rhythm) {
    throw new ReferenceDraftError(
      "NO_REFERENCE_RHYTHM",
      "The reference has no scene-cut data yet — run analysis on it first.",
    );
  }

  const shotRecords = (reference as unknown as { shots?: ShotRecordLike[] }).shots;
  if (Array.isArray(shotRecords) && shotRecords.length > 0) {
    return {
      rhythm,
      shots: shotRecords.map((s, i) => ({
        index: i,
        start: s.start,
        end: s.end,
        length: s.end - s.start,
        embedding: s.embedding,
        tags: s.tags ?? reference.tags,
        motion: s.motion ?? reference.motion,
      })),
    };
  }

  // Fallback: sceneCuts bound the shots (same math as rhythmFromCuts), and the
  // closest-in-time sampled CLIP frame stands in for a real per-shot embedding.
  const dur = reference.duration!;
  const cuts = Array.isArray(reference.sceneCuts) ? reference.sceneCuts : [];
  const bounds = [0, ...cuts.filter((t) => t > 0 && t < dur), dur];
  const frames = visionFramesUsable(reference) ? (reference.clipFrames ?? []) : [];

  const shots: StoryboardShot[] = [];
  for (let i = 1; i < bounds.length; i++) {
    const start = bounds[i - 1]!;
    const end = bounds[i]!;
    const length = end - start;
    if (length <= 0.04) continue; // ignore sub-frame slivers, same threshold as rhythm.ts

    let embedding: number[] | undefined;
    if (frames.length > 0) {
      const mid = (start + end) / 2;
      let bestDist = Infinity;
      for (const f of frames) {
        const d = Math.abs(f.t - mid);
        if (d < bestDist) {
          bestDist = d;
          embedding = f.embedding;
        }
      }
    }

    shots.push({
      index: shots.length,
      start,
      end,
      length,
      embedding,
      tags: reference.tags,
      motion: reference.motion,
    });
  }

  return { rhythm, shots };
}

/* -------------------------------------------------------------------------- */
/* Draft planning                                                              */
/* -------------------------------------------------------------------------- */

export interface ReferenceDraftPlanInput {
  project: Project;
  assets: AssetMeta[];
  /** The reference asset to shot-match. */
  reference: AssetMeta;
  /** Target track for the placed clips (defaults per addItem's own rule). */
  trackId?: string;
}

export interface ReferenceDraftAssignment {
  shotIndex: number;
  targetLength: number;
  assetId: string;
  filename: string;
  trimStart: number;
  trimEnd: number;
  score: number;
}

export interface ReferenceDraftPlan {
  ops: Array<{ op: string; args: Record<string, unknown> }>;
  referenceRhythm: Rhythm;
  shotCount: number;
  assignments: ReferenceDraftAssignment[];
}

/* Blend weights: visual similarity leads, tag/motion nudge — same shape as the
 * b-roll blend in ai/broll.ts, tuned for shot MATCHING rather than suggestion. */
const W_VISUAL = 0.7;
const W_TAG = 0.2;
const W_MOTION = 0.1;
/** Motion figures within this band count as "close enough" (full credit at 0). */
const MOTION_BAND = 0.2;

export function planReferenceDraft(input: ReferenceDraftPlanInput): ReferenceDraftPlan {
  const { assets, reference } = input;
  const storyboard = buildStoryboard(reference);
  if (storyboard.shots.length === 0) {
    throw new ReferenceDraftError(
      "NOTHING_TO_PLACE",
      "The reference produced no usable shots (all sub-frame slivers).",
    );
  }

  // Candidate footage: the user's own clips, never the reference (or any other
  // style reference) — those guide the look, they are not material to cut.
  const footage = assets.filter(
    (a) =>
      a.id !== reference.id &&
      !a.isReference &&
      (a.kind === "video" || a.kind === "image") &&
      (a.duration ?? 0) > 0.04,
  );
  if (footage.length === 0) {
    throw new ReferenceDraftError(
      "NO_FOOTAGE",
      "No analyzed footage on this project to cut the draft from.",
    );
  }

  // Greedy, shot-by-shot: each shot picks its single best UNUSED span across
  // all footage, and that span is retired so a later shot cannot reuse it. A
  // global optimum (e.g. Hungarian matching) would need a fixed candidate set
  // per shot; ours is continuous (any start time), so greedy is the practical
  // choice and matches how `suggestBroll` already scores continuous footage.
  const used: Array<{ assetId: string; start: number; end: number }> = [];
  const overlapsUsed = (assetId: string, start: number, end: number): boolean =>
    used.some((u) => u.assetId === assetId && start < u.end && end > u.start);

  const assignments: ReferenceDraftAssignment[] = [];
  for (const shot of storyboard.shots) {
    let best: { asset: AssetMeta; start: number; end: number; score: number } | null = null;

    // Rotate the starting asset per shot so that, when every candidate scores
    // equally (no embeddings/tags/motion to go on — the common case for
    // freshly-uploaded footage), assignment still spreads across the user's
    // clips instead of exhausting the first one before ever touching the rest.
    for (let k = 0; k < footage.length; k++) {
      const asset = footage[(shot.index + k) % footage.length]!;
      const dur = asset.duration!;
      const len = Math.min(shot.length, dur);
      if (len <= 0.04) continue;

      for (const t of candidateMidpoints(asset, len)) {
        const start = clamp(t - len / 2, 0, dur - len);
        const end = start + len;
        if (overlapsUsed(asset.id, start, end)) continue;

        const score = scoreCandidate(shot, asset, start, end);
        if (!best || score > best.score) best = { asset, start, end, score };
      }
    }

    if (!best) continue; // every candidate on every asset was already used up
    used.push({ assetId: best.asset.id, start: best.start, end: best.end });
    assignments.push({
      shotIndex: shot.index,
      targetLength: round(shot.length),
      assetId: best.asset.id,
      filename: best.asset.filename,
      trimStart: round(best.start),
      trimEnd: round(best.end),
      score: round(best.score),
    });
  }

  if (assignments.length === 0) {
    throw new ReferenceDraftError(
      "NOTHING_TO_PLACE",
      "No footage span could be assigned to any reference shot.",
    );
  }

  // Lay the picks back-to-back in shot order — the draft's cut RHYTHM is the
  // reference's, not wherever these spans happened to sit in the source files.
  const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
  let cursor = 0;
  for (const a of assignments) {
    const length = round(a.trimEnd - a.trimStart);
    ops.push({
      op: "addItem",
      args: {
        item: {
          type: "video",
          assetId: a.assetId,
          start: round(cursor),
          end: round(cursor + length),
          trimStart: a.trimStart,
          trimEnd: a.trimEnd,
        },
        trackId: input.trackId,
      },
    });
    cursor += length;
  }

  return {
    ops,
    referenceRhythm: storyboard.rhythm,
    shotCount: assignments.length,
    assignments,
  };
}

/** Blended score for placing footage span [start,end) at this reference shot. */
function scoreCandidate(
  shot: StoryboardShot,
  asset: AssetMeta,
  start: number,
  end: number,
): number {
  let visual = 0;
  if (shot.embedding && visionFramesUsable(asset)) {
    for (const f of asset.clipFrames ?? []) {
      if (f.t < start || f.t > end) continue;
      const sim = cosine(shot.embedding, f.embedding);
      if (sim > visual) visual = sim;
    }
  }
  const tag = tagOverlap(shot.tags, asset.tags);
  const motion =
    shot.motion != null && asset.motion != null
      ? Math.max(0, 1 - Math.abs(shot.motion - asset.motion) / MOTION_BAND)
      : 0;
  return W_VISUAL * visual + W_TAG * tag + W_MOTION * motion;
}

/** Fraction of the shot's tags also present on the candidate asset. */
function tagOverlap(shotTags: string[] | undefined, assetTags: string[] | undefined): number {
  if (!shotTags?.length || !assetTags?.length) return 0;
  const have = new Set(assetTags.map((t) => t.toLowerCase()));
  let hits = 0;
  for (const t of shotTags) if (have.has(t.toLowerCase())) hits++;
  return hits / shotTags.length;
}

/**
 * Candidate midpoints to try placing a `len`-second span at within `asset`.
 * Sampled CLIP frame times when usable (they mark WHERE the interesting
 * content actually is), else an even grid across the duration — coarse but
 * enough to give every shot several non-overlapping options to fall back on.
 */
function candidateMidpoints(asset: AssetMeta, len: number): number[] {
  if (visionFramesUsable(asset)) {
    const times = (asset.clipFrames ?? []).map((f) => f.t);
    if (times.length > 0) return times;
  }
  const dur = asset.duration!;
  const step = Math.max(len, dur / 8);
  const times: number[] = [];
  for (let t = len / 2; t <= dur - len / 2 + 1e-6; t += step) times.push(t);
  if (times.length === 0) times.push(dur / 2);
  return times;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), Math.max(lo, hi));
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
