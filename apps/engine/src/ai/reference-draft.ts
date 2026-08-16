import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { Shot } from "./shots.js";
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
 * Prefers `reference.shots` (ai/shots.ts) when present, since real per-shot
 * tags/motion score far better than the fallback below. `Shot` stores
 * `clipFrame` — an INDEX into `reference.clipFrames`, not an embedding of its
 * own (shots.ts joins against whatever the vision stage already sampled
 * rather than re-embedding) — so the embedding for shot i is
 * `reference.clipFrames[shot.clipFrame]`, resolved here. A prior version of
 * this function read a nonexistent `s.embedding` field, which meant every
 * storyboard shot silently scored visual=0 downstream.
 *
 * Otherwise derives shots the same way `rhythmFromCuts` does — `sceneCuts`
 * split the duration into shots — and approximates each shot's embedding with
 * the nearest sampled CLIP frame (`clipFrames`), which exist today and need no
 * new analysis stage.
 */
export function buildStoryboard(reference: AssetMeta): Storyboard {
  const rhythm = rhythmFromCuts(reference.sceneCuts, reference.duration);
  if (!rhythm) {
    throw new ReferenceDraftError(
      "NO_REFERENCE_RHYTHM",
      "The reference has no scene-cut data yet — run analysis on it first.",
    );
  }

  const shotRecords: Shot[] | undefined = reference.shots;
  if (Array.isArray(shotRecords) && shotRecords.length > 0) {
    const refFrames = reference.clipFrames ?? [];
    return {
      rhythm,
      shots: shotRecords.map((s, i) => ({
        index: i,
        start: s.start,
        end: s.end,
        length: s.end - s.start,
        embedding: s.clipFrame >= 0 ? refFrames[s.clipFrame]?.embedding : undefined,
        tags: s.tags.length > 0 ? s.tags : reference.tags,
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
  /** Emitted item type — "image" stills carry no trimStart/trimEnd (see op
   * emission below), so callers need this to interpret trimStart/trimEnd. */
  type: "video" | "image";
  trimStart: number;
  trimEnd: number;
  score: number;
  /** Blend breakdown behind `score`, so a caller (or a human debugging a bad
   * pick) can see WHY — e.g. confirm visual similarity is actually engaged
   * rather than the assignment riding on tag/motion alone. */
  signals: { visual: number; tag: number; motion: number };
  /** True when this span is shorter than the shot's targetLength — either a
   * deliberate 0.6x-or-better trim (see MIN_LENGTH_RATIO) or, if `note` is
   * set, a sign no footage on the project could cover the beat adequately. */
  truncated: boolean;
  note?: string;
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
const DEFAULT_WEIGHTS: Weights = { visual: W_VISUAL, tag: W_TAG, motion: W_MOTION };
/**
 * The opener (shot 0) is the only shot most viewers ever see, and the closer
 * is what the draft leaves them with — everything else is "the middle". The
 * plain greedy pass gave neither any special treatment: shot 0 got whatever
 * the index-order walk turned up first, and the last shot picked over
 * leftovers after every other span had been retired. Weighting these two
 * picks almost entirely on visual similarity — and assigning them BEFORE the
 * greedy middle pass, so they choose from the full unused pool rather than
 * scraps — is the cheapest fix that needs no new data: shot.index and
 * shots.length already exist.
 */
const EDGE_WEIGHTS: Weights = { visual: 0.92, tag: 0.06, motion: 0.02 };
/** Motion figures within this band count as "close enough" (full credit at 0). */
const MOTION_BAND = 0.2;
/**
 * A pick shorter than this fraction of its target length is a last resort —
 * used only when NO unused span anywhere on the project reaches it. Below
 * this the cut stops reading as "the same shot, trimmed" and starts reading
 * as a different, much shorter shot.
 */
const MIN_LENGTH_RATIO = 0.6;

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
  // Images get no duration floor: a still has no fixed playback length of its
  // own, so it can cover a beat of any size (unlike a 0.04s-duration photo
  // literally being too short to fill a multi-second beat, which is why they
  // were previously unselectable — see assetDurationFor below).
  const footage = assets.filter((a) => {
    if (a.id === reference.id || a.isReference) return false;
    if (a.kind === "video") return (a.duration ?? 0) > 0.04;
    if (a.kind === "image") return true;
    return false;
  });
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
  //
  // Images are "used" for their entire (infinite) span in one shot — a still
  // has no sub-ranges to carve up, so once picked it is fully retired rather
  // than left partially available.
  const used: Array<{ assetId: string; start: number; end: number }> = [];
  const overlapsUsed = (assetId: string, start: number, end: number): boolean =>
    used.some((u) => u.assetId === assetId && start < u.end && end > u.start);

  // Keyed by shot.index rather than a flat push, because the opener/closer
  // are assigned out of order (before the greedy middle pass) but must still
  // land back in reference order for the ops emission below.
  const assignmentsByIndex = new Map<number, ReferenceDraftAssignment>();

  function assignShot(shot: StoryboardShot, weights: Weights): void {
    // Prefer a FULL-length placement first — otherwise a short clip that
    // merely scores well on tags/motion can beat a longer clip with a lower
    // but real visual score, leaving multi-second beats covered by
    // barely-there footage even when plenty of long-enough footage exists.
    // Only relax the length requirement when nothing on the project can
    // cover the beat at that length. Within each length tier, also prefer an
    // asset no earlier shot has already picked — a rough draft cut from 11
    // different clips reads as a sequence; one clip winning three shots
    // because it happens to be long and on-topic reads as a mistake. Only
    // fall back to reusing an asset when no untouched one can cover the beat.
    const usedAssetIds = new Set([...assignmentsByIndex.values()].map((a) => a.assetId));
    let best: CandidateResult | null = null;
    let truncated = false;
    let note: string | undefined;
    for (const minLenRatio of [1, MIN_LENGTH_RATIO, 0]) {
      best =
        bestCandidate(shot, footage, used, overlapsUsed, minLenRatio, usedAssetIds, weights) ??
        bestCandidate(shot, footage, used, overlapsUsed, minLenRatio, null, weights);
      if (best) {
        truncated = minLenRatio < 1;
        if (minLenRatio === 0) {
          note = "no unused footage span on the project was long enough to cover this shot";
        }
        break;
      }
    }
    if (!best) return; // every candidate on every asset was already used up

    const isImage = best.asset.kind === "image";
    used.push({
      assetId: best.asset.id,
      start: isImage ? 0 : best.start,
      end: isImage ? Infinity : best.end, // retire the whole still, not just this span
    });
    assignmentsByIndex.set(shot.index, {
      shotIndex: shot.index,
      targetLength: round(shot.length),
      assetId: best.asset.id,
      filename: best.asset.filename,
      type: isImage ? "image" : "video",
      trimStart: round(best.start),
      trimEnd: round(best.end),
      score: round(best.score),
      signals: { visual: round(best.visual), tag: round(best.tag), motion: round(best.motion) },
      truncated,
      note,
    });
  }

  // Open on the strongest shot, land the ending: assign the opener and closer
  // FIRST, against the full unused pool, weighted almost entirely on visual
  // match. Everything else falls back to the ordinary greedy middle pass,
  // which now necessarily picks from what the edges left behind — same
  // trade-off the reference itself makes, since a viewer forgives an
  // unremarkable middle shot far more readily than a weak hook or ending.
  const openShot = storyboard.shots[0]!;
  const closeShot = storyboard.shots[storyboard.shots.length - 1]!;
  assignShot(openShot, EDGE_WEIGHTS);
  if (closeShot.index !== openShot.index) assignShot(closeShot, EDGE_WEIGHTS);

  for (const shot of storyboard.shots) {
    if (assignmentsByIndex.has(shot.index)) continue; // opener/closer already placed
    assignShot(shot, DEFAULT_WEIGHTS);
  }

  const assignments = [...assignmentsByIndex.values()].sort((a, b) => a.shotIndex - b.shotIndex);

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
    const item: Record<string, unknown> = {
      type: a.type,
      assetId: a.assetId,
      start: round(cursor),
      end: round(cursor + length),
    };
    // ImageItem has no trimStart/trimEnd (a still isn't "trimmed" out of a
    // longer source) — only attach them for video.
    if (a.type === "video") {
      item.trimStart = a.trimStart;
      item.trimEnd = a.trimEnd;
    }
    ops.push({ op: "addItem", args: { item, trackId: input.trackId } });
    cursor += length;
  }

  return {
    ops,
    referenceRhythm: storyboard.rhythm,
    shotCount: assignments.length,
    assignments,
  };
}

/** Effective source length for placement purposes. Videos are bounded by
 * their real duration; a still image has none — it can be held for exactly
 * as long as a beat needs. */
function assetDurationFor(asset: AssetMeta): number {
  if (asset.kind === "image") return Infinity;
  return asset.duration ?? 0;
}

/** The unused spans of `asset` after subtracting everything already placed
 * from it (sorted, merged). */
function freeIntervals(
  dur: number,
  usedForAsset: Array<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
  const sorted = [...usedForAsset].sort((a, b) => a.start - b.start);
  const free: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const r of sorted) {
    if (r.start > cursor) free.push({ start: cursor, end: r.start });
    cursor = Math.max(cursor, r.end);
  }
  if (cursor < dur) free.push({ start: cursor, end: dur });
  return free;
}

interface Weights {
  visual: number;
  tag: number;
  motion: number;
}

interface CandidateResult {
  asset: AssetMeta;
  start: number;
  end: number;
  score: number;
  visual: number;
  tag: number;
  motion: number;
}

/**
 * Best-scoring UNUSED span across all footage for this shot, restricted to
 * candidates whose length is at least `minLenRatio * shot.length`. Called up
 * to three times per shot with progressively looser ratios (1, then
 * MIN_LENGTH_RATIO, then 0) so the planner only ever shortens a pick as far
 * as it has to.
 */
function bestCandidate(
  shot: StoryboardShot,
  footage: AssetMeta[],
  used: Array<{ assetId: string; start: number; end: number }>,
  overlapsUsed: (assetId: string, start: number, end: number) => boolean,
  minLenRatio: number,
  excludeAssetIds: Set<string> | null,
  weights: Weights = DEFAULT_WEIGHTS,
): CandidateResult | null {
  let best: CandidateResult | null = null;

  // Rotate the starting asset per shot so that, when every candidate scores
  // equally (no embeddings/tags/motion to go on — the common case for
  // freshly-uploaded footage), assignment still spreads across the user's
  // clips instead of exhausting the first one before ever touching the rest.
  for (let k = 0; k < footage.length; k++) {
    const asset = footage[(shot.index + k) % footage.length]!;
    if (excludeAssetIds?.has(asset.id)) continue;
    const dur = assetDurationFor(asset);
    if (dur <= 0.04) continue;

    const usedForAsset = used.filter((u) => u.assetId === asset.id);
    const free = freeIntervals(dur, usedForAsset);
    const maxFree = free.reduce((m, iv) => Math.max(m, iv.end - iv.start), 0);
    const len = Math.min(shot.length, maxFree);
    if (len <= 0.04 || len < shot.length * minLenRatio) continue;

    for (const t of candidateMidpoints(asset, len)) {
      const hi = Number.isFinite(dur) ? dur - len : t; // an image's "duration" is unbounded
      const start = clamp(t - len / 2, 0, hi);
      const end = start + len;
      if (overlapsUsed(asset.id, start, end)) continue;

      const s = scoreCandidate(shot, asset, start, end, weights);
      if (!best || s.total > best.score) {
        best = { asset, start, end, score: s.total, visual: s.visual, tag: s.tag, motion: s.motion };
      }
    }
  }
  return best;
}

interface ScoreBreakdown {
  visual: number;
  tag: number;
  motion: number;
  total: number;
}

/** Blended score for placing footage span [start,end) at this reference shot. */
function scoreCandidate(
  shot: StoryboardShot,
  asset: AssetMeta,
  start: number,
  end: number,
  weights: Weights = DEFAULT_WEIGHTS,
): ScoreBreakdown {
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
  return {
    visual,
    tag,
    motion,
    total: weights.visual * visual + weights.tag * tag + weights.motion * motion,
  };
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
 * A still image has exactly one "position" (there is no timeline to slide
 * along), so it short-circuits to a single candidate at 0.
 */
function candidateMidpoints(asset: AssetMeta, len: number): number[] {
  if (visionFramesUsable(asset)) {
    const times = (asset.clipFrames ?? []).map((f) => f.t);
    if (times.length > 0) return times;
  }
  if (asset.kind === "image") return [0];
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
