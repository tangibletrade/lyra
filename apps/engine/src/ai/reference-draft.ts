import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { Shot } from "./shots.js";
import type { Transcript } from "./whisper.js";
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
  /** Words/sec spoken inside [start,end) per the reference's own transcript,
   * normalized 0–1 (see speechDensity). 0 for a silent shot or a reference
   * with no transcript — a talking-head beat and an untranscribed one are
   * indistinguishable to this signal, which is why it only ever PULLS the
   * match, never gates it out. */
  speech?: number;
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
        speech: speechDensity(reference.transcript, s.start, s.end),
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
      speech: speechDensity(reference.transcript, start, end),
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
   * rather than the assignment riding on tag/motion alone. `speech` is
   * agreement between this shot's and the reference shot's word-density (a
   * talking beat pulling a talking beat); `liveliness` is the candidate's own
   * raw word-density, only weighted >0 for the opener/closer (see
   * EDGE_WEIGHTS) where it exists purely to break ties among visually-tied
   * candidates toward the livelier one; `hook` is the candidate's own
   * mining.ts-style clip-worthiness heuristic (see hookScore), also only
   * weighted >0 for the opener/closer — it is what lets a strong, unused
   * curiosity-gap or payoff line outweigh pure visual similarity to the
   * reference's own (possibly unremarkable) edge shot. */
  signals: {
    visual: number;
    tag: number;
    motion: number;
    speech: number;
    liveliness: number;
    hook: number;
  };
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

/* Blend weights: visual similarity leads, tag/motion/speech nudge — same
 * shape as the b-roll blend in ai/broll.ts, tuned for shot MATCHING rather
 * than suggestion. `speech` (talking-footage-for-talking-shot agreement) is
 * given real weight here — a talking-head reference alternates speaking
 * beats with b-roll, and visual similarity alone cannot tell "the subject
 * mid-sentence" from "the subject shown, saying nothing" apart. `liveliness`
 * is 0 in the middle pass — it exists only to break edge-shot ties, see
 * EDGE_WEIGHTS. */
const W_VISUAL = 0.65;
const W_TAG = 0.12;
const W_MOTION = 0.08;
const W_SPEECH = 0.15;
const DEFAULT_WEIGHTS: Weights = {
  visual: W_VISUAL,
  tag: W_TAG,
  motion: W_MOTION,
  speech: W_SPEECH,
  liveliness: 0,
  hook: 0,
};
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
 *
 * `liveliness` is new here specifically: two candidates that tie (or nearly
 * tie) on visual similarity for the opener/closer are otherwise resolved by
 * whichever the asset-rotation scan in `bestCandidate` happens to reach
 * first — an arbitrary pick. A small absolute weight on the candidate's own
 * word-density breaks that tie toward the span where someone is actually
 * talking, which is what makes an opener a HOOK rather than a slide.
 *
 * `hook` closes the actual arc gap: everything else in this blend measures
 * how much a candidate LOOKS/SOUNDS like whatever the reference happened to
 * show in that slot — never whether the candidate is intrinsically a strong
 * opening or closing beat. A reference that opens on 14s of silent b-roll
 * pulls the edge picker toward equally silent, unremarkable footage even
 * when the user's own footage has a real hook sitting unused elsewhere.
 * `hookScore` is a lightweight, synchronous stand-in for farm/mining.ts's
 * LLM-scored "viral hook potential" rubric (front-loaded, curiosity-gap,
 * emotionally punchy) — same idea, but keyword/punctuation/utterance-shape
 * heuristics over the candidate's own transcript rather than a batched LLM
 * call, so the planner stays a pure, side-effect-free function callable from
 * `/draft/plan` without a network round trip. It is absolute (not paired
 * against the reference shot, unlike `speech`), exactly like `liveliness`,
 * because "is this a good hook" doesn't depend on what the reference did.
 */
const EDGE_WEIGHTS: Weights = {
  visual: 0.7,
  tag: 0.04,
  motion: 0.02,
  speech: 0.05,
  liveliness: 0.04,
  hook: 0.15,
};
/** Motion figures within this band count as "close enough" (full credit at 0). */
const MOTION_BAND = 0.2;
/**
 * Word-density normalizer: words/sec at or above this rate counts as "clearly
 * talking" (1.0) — comfortably above ordinary conversational pace so the
 * signal saturates instead of demanding an exact rate match between the
 * reference speaker and the footage's speaker.
 */
const SPEECH_DENSITY_CAP = 2.5;
/**
 * How far (seconds) the closer's greedy out-point may be snapped to reach the
 * nearest utterance boundary before we give up. Beyond this the nearest
 * speech in the asset is a different beat entirely, not "the same cut,
 * tidied up" — better to end mid-word than to silently swap in several
 * seconds of a different moment.
 */
const CLOSER_SNAP_MAX = 2;
/**
 * A pick shorter than this fraction of its target length is a last resort —
 * used only when NO unused span anywhere on the project reaches it. Below
 * this the cut stops reading as "the same shot, trimmed" and starts reading
 * as a different, much shorter shot.
 */
const MIN_LENGTH_RATIO = 0.6;

/**
 * How much a contain-fitted source must grow for its short axis to reach the
 * canvas edge — i.e. object-fit: cover expressed as a transform.scale.
 *
 * Returns null when the source's dimensions are unknown (nothing to compute
 * from) or it already fills the frame, so the caller can leave transform off
 * entirely rather than writing a redundant scale of 1.
 */
export function coverScale(
  asset: AssetMeta | undefined,
  canvasW: number,
  canvasH: number,
): number | null {
  const w = asset?.width;
  const h = asset?.height;
  if (!w || !h || !canvasW || !canvasH) return null;
  const srcAspect = w / h;
  const canvasAspect = canvasW / canvasH;
  // contain: the source touches the canvas on its LONG axis first.
  const containedW = srcAspect > canvasAspect ? canvasW : canvasH * srcAspect;
  const containedH = srcAspect > canvasAspect ? canvasW / srcAspect : canvasH;
  if (containedW <= 0 || containedH <= 0) return null;
  return Math.max(canvasW / containedW, canvasH / containedH);
}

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
      signals: {
        visual: round(best.visual),
        tag: round(best.tag),
        motion: round(best.motion),
        speech: round(best.speech),
        liveliness: round(best.liveliness),
        hook: round(best.hook),
      },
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

  // Land the ending on a finished sentence, not mid-word. The greedy scan's
  // raw out-point is an arbitrary candidate-midpoint offset; snapping it to
  // the nearest utterance boundary in the SAME asset (whisper's own
  // sentence/gap grouping) is what a human editor would actually cut on.
  // Scoped to the closer only — mid-shot boundaries are a middle-pass
  // problem this item does not attempt to solve.
  const closeAssignment = assignmentsByIndex.get(closeShot.index);
  if (closeAssignment?.type === "video") {
    const closeAsset = footage.find((a) => a.id === closeAssignment.assetId);
    if (closeAsset) snapCloserOut(closeAssignment, closeAsset, used);
  }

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
    /*
     * Fill the frame rather than letterbox into it.
     *
     * Items render object-fit: contain inside a box that is the canvas scaled
     * by transform.scale, so at the default scale of 1 any source whose aspect
     * differs from the canvas gets bars. Cutting landscape footage into a 9:16
     * reference — the single most common case this feature exists for —
     * therefore produced a draft with black bars on most clips, which reads as
     * unfinished no matter how well the rhythm matches.
     *
     * The cover factor is how much the contain-fit has to grow for its short
     * axis to reach the canvas. Cropping is the correct default here: a rough
     * draft that fills the frame can be nudged per clip afterwards, whereas one
     * that letterboxes has to be re-transformed everywhere before it is
     * watchable. Subject-aware framing is autoReframe's job, not this step's.
     */
    const scale = coverScale(
      assets.find((x) => x.id === a.assetId),
      input.project.width,
      input.project.height,
    );
    if (scale != null && scale > 1.001) {
      item.transform = { x: 0, y: 0, scale: round(scale), rotation: 0, opacity: 1 };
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

/**
 * Snap the closer's out-point to the nearest utterance boundary in `asset`'s
 * own transcript, within CLOSER_SNAP_MAX — by SHIFTING the whole
 * [trimStart,trimEnd) window rather than resizing it. Resizing (moving
 * trimEnd alone) would change this shot's on-timeline length, which throws
 * off the draft's total duration match to the reference by however far the
 * boundary sits from the raw greedy pick; shifting preserves the length
 * exactly (falling back to a shorter window only at the rare edge where the
 * asset itself is too short to hold it) so this is purely a cosmetic nudge
 * of WHERE the same-length span sits, not a change to HOW LONG it is.
 * No-op when the asset has no transcript, the nearest boundary is too far to
 * be "the same beat, tidied up", or the shifted window would collide with
 * another span already retired from this same asset (e.g. the opener,
 * should it share the clip).
 */
function snapCloserOut(
  assignment: ReferenceDraftAssignment,
  asset: AssetMeta,
  used: Array<{ assetId: string; start: number; end: number }>,
): void {
  const boundary = nearestUtteranceBoundary(asset.transcript, assignment.trimEnd);
  if (boundary == null) return;
  const delta = boundary - assignment.trimEnd;
  if (Math.abs(delta) > CLOSER_SNAP_MAX || Math.abs(delta) < 1e-6) return;

  const dur = asset.duration ?? Infinity;
  const priorStart = assignment.trimStart;
  const priorEnd = assignment.trimEnd;
  let newStart = priorStart + delta;
  let newEnd = priorEnd + delta;
  if (newStart < 0) {
    newEnd = Math.min(newEnd - newStart, dur);
    newStart = 0;
  }
  if (Number.isFinite(dur) && newEnd > dur) {
    newStart = Math.max(0, newStart - (newEnd - dur));
    newEnd = dur;
  }
  if (newEnd - newStart <= 0.04) return; // nothing sane left to snap to

  // Matched with the same tolerance the length rounding introduces (`round`
  // works to 0.01s) — an exact 1e-6 comparison here would never match the
  // entry's own OWN retired interval, making it look like this shift
  // collides with itself and silently blocking every snap.
  const SELF_EPS = 0.02;
  const isSelf = (u: { start: number; end: number }): boolean =>
    Math.abs(u.start - priorStart) < SELF_EPS && Math.abs(u.end - priorEnd) < SELF_EPS;
  const collides = used.some(
    (u) => u.assetId === asset.id && !isSelf(u) && newStart < u.end && newEnd > u.start,
  );
  if (collides) return;

  const usedEntry = used.find((u) => u.assetId === asset.id && isSelf(u));
  if (usedEntry) {
    usedEntry.start = newStart;
    usedEntry.end = newEnd;
  }
  assignment.trimStart = round(newStart);
  assignment.trimEnd = round(newEnd);
}

interface Weights {
  visual: number;
  tag: number;
  motion: number;
  speech: number;
  liveliness: number;
  hook: number;
}

interface CandidateResult {
  asset: AssetMeta;
  start: number;
  end: number;
  score: number;
  visual: number;
  tag: number;
  motion: number;
  speech: number;
  liveliness: number;
  hook: number;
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
        best = {
          asset,
          start,
          end,
          score: s.total,
          visual: s.visual,
          tag: s.tag,
          motion: s.motion,
          speech: s.speech,
          liveliness: s.liveliness,
          hook: s.hook,
        };
      }
    }
  }
  return best;
}

interface ScoreBreakdown {
  visual: number;
  tag: number;
  motion: number;
  speech: number;
  liveliness: number;
  hook: number;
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
  // Speech: agreement between the reference shot's word-density and this
  // candidate span's, so a talking-head reference beat pulls talking footage
  // and a silent b-roll beat pulls silent footage — reproducing the
  // reference's alternation rather than leaving it to visual similarity
  // alone (which cannot distinguish "subject on camera speaking" from
  // "subject on camera, silent"). `liveliness` is the candidate's OWN raw
  // density, unpaired to the reference — only given nonzero weight for the
  // opener/closer (EDGE_WEIGHTS) to break visual ties toward the livelier take.
  const speechCand = speechDensity(asset.transcript, start, end);
  const speech = 1 - Math.abs((shot.speech ?? 0) - speechCand);
  const liveliness = speechCand;
  const hook = hookScore(asset.transcript, start, end);
  return {
    visual,
    tag,
    motion,
    speech,
    liveliness,
    hook,
    total:
      weights.visual * visual +
      weights.tag * tag +
      weights.motion * motion +
      weights.speech * speech +
      weights.liveliness * liveliness +
      weights.hook * hook,
  };
}

/**
 * Synchronous, LLM-free stand-in for farm/mining.ts's "viral hook potential"
 * rubric (front-loaded, surprising, curiosity-gap, emotionally punchy —
 * scoreCandidates' own SYSTEM prompt, verbatim intent). That real scorer is
 * async, DB-project-shaped, and requires a configured LLM provider — none of
 * which fits a pure planning function called synchronously from
 * `/draft/plan`. This reproduces the same intuition with three cheap,
 * additive signals over the candidate span's own transcript text:
 *
 *   - keyword hits: curiosity-gap / reveal / payoff phrasing a human editor
 *     would recognize as "the hooky bit" (also covers the reference-draft
 *     memory's own examples: an "in second place... Congratulations!"
 *     announcement, a quotable pull-quote).
 *   - punctuation: exclamation/question marks correlate with delivered
 *     energy — "!"/"?" are cheap, language-agnostic proxies for emphasis.
 *   - opens-on-boundary: a hook that starts mid-sentence reads as a
 *     fragment, not a punch line — reward a span whose start lines up with
 *     an utterance's own start (whisper's sentence/gap grouping), the same
 *     boundary `snapCloserOut` already treats as "a real cut point".
 *
 * 0 for a silent span or an asset with no transcript — absence reads as "no
 * evidence of a hook", not as a gate, matching `speechDensity`'s own
 * convention so this can never disqualify a candidate outright.
 */
const HOOK_KEYWORDS = [
  "guess what",
  "turns out",
  "you won't believe",
  "believe",
  "secret",
  "surprise",
  "finally",
  "congratulations",
  "winner",
  "first place",
  "second place",
  "third place",
  "we got",
  "here we go",
  "wait for it",
  "oh my god",
  "no way",
  "insane",
  "crazy",
  "best",
  "worst",
  "actually",
  "honestly",
  "imagine",
  "what if",
  "never",
  "always wanted",
  "can't believe",
  "watch this",
  "check this out",
];
const HOOK_BOUNDARY_WINDOW = 0.75;

export function hookScore(transcript: unknown, start: number, end: number): number {
  const t = asTranscript(transcript);
  if (!t || end - start <= 0) return 0;

  let text = "";
  let opensOnBoundary = false;
  for (const u of t.utterances) {
    if (u.end <= start || u.start >= end) continue;
    text += " " + u.text;
    if (Math.abs(u.start - start) < HOOK_BOUNDARY_WINDOW) opensOnBoundary = true;
  }
  text = text.trim().toLowerCase();
  if (!text) return 0;

  let hits = 0;
  for (const kw of HOOK_KEYWORDS) if (text.includes(kw)) hits++;
  const keywordScore = clamp(hits / 3, 0, 1); // 3+ distinct hits saturates

  const punctHits = (text.match(/[!?]/g) ?? []).length;
  const punctScore = clamp(punctHits / 2, 0, 1);

  const boundaryScore = opensOnBoundary ? 1 : 0;

  return clamp(0.5 * keywordScore + 0.25 * punctScore + 0.25 * boundaryScore, 0, 1);
}

/**
 * Words/sec inside [start,end) of `transcript` (an `AssetMeta.transcript`,
 * stored as `unknown`), normalized 0–1 via SPEECH_DENSITY_CAP. 0 for a silent
 * span or an asset with no transcript yet — absence reads as "no evidence of
 * speech", not as a gate, so it never disqualifies a candidate outright.
 */
export function speechDensity(transcript: unknown, start: number, end: number): number {
  const t = asTranscript(transcript);
  const len = end - start;
  if (!t || len <= 0) return 0;
  let count = 0;
  for (const w of t.words) {
    if (w.start >= start && w.start < end) count++;
  }
  return clamp(count / len / SPEECH_DENSITY_CAP, 0, 1);
}

/** Narrow `AssetMeta.transcript` (stored as `unknown`) to whisper.ts's actual
 * shape. Mirrors ai/transcript-map.ts's private helper of the same name —
 * duplicated rather than imported, since that module works in TIMELINE
 * placement (trimStart/trimEnd/speed) and this one works in raw asset-time
 * spans before any item exists. */
export function asTranscript(v: unknown): Transcript | undefined {
  const t = v as Transcript | undefined;
  return t && Array.isArray(t.words) && Array.isArray(t.utterances) ? t : undefined;
}

/** Nearest utterance start/end boundary to `t` in `transcript`, or null when
 * the asset has no transcript or no utterances at all. */
export function nearestUtteranceBoundary(transcript: unknown, t: number): number | null {
  const tr = asTranscript(transcript);
  if (!tr || tr.utterances.length === 0) return null;
  let best: number | null = null;
  let bestDist = Infinity;
  for (const u of tr.utterances) {
    for (const b of [u.start, u.end]) {
      const d = Math.abs(b - t);
      if (d < bestDist) {
        bestDist = d;
        best = b;
      }
    }
  }
  return best;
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
