import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { OpSpec } from "../services/apply-ops.js";
import { collectCuePoints, stressCutoff, type CuePoints } from "../ai/cue-points.js";
import { timelineWords, type TimelineWord } from "../ai/transcript-map.js";

/**
 * Retention punch-ins.
 *
 * Framing that HARD-SNAPS between a tight and a looser scale on cuts and
 * stressed keywords, resetting the eye every ~2-3 seconds. This is not a zoom
 * gesture: there is no ease, no overshoot and no return-to-base. One frame the
 * shot is at 1.0x its base framing, the next frame it is at 1.12x, and it STAYS
 * there until the next snap. The discontinuity is the point — a moving image
 * that never changes framing goes unnoticed after about three seconds.
 *
 * Key invariants, all unit-tested in `__tests__/punch-ins.test.ts`:
 *
 *  - Never mid-word. A snap that lands inside `[word.start, word.end]` reads as
 *    a glitch on the speaker's mouth, so every emitted time is nudged to the
 *    nearest word boundary first.
 *  - Strict alternation tight -> loose -> tight, seeded TIGHT on the first snap
 *    of each item (each item starts at a hard cut). Two snaps in a row on the
 *    same value would mean the subject teleports in place.
 *  - `loose` is the item's OWN base scale, never an absolute 1. A reference
 *    draft writes `transform.scale > 1` to cover-fit landscape footage on a
 *    vertical canvas (ai/reference-draft.ts), so snapping to 1 would letterbox
 *    the shot mid-sentence.
 *  - Idempotent. The plan is a pure function of (cue points, base scale) and
 *    the ops rewrite the scale channel wholesale, so re-running the stage
 *    produces byte-identical ops instead of stacking.
 */

/** Seconds between eye resets. 0.8x of this is the hard floor. */
export const DEFAULT_CADENCE = 2.5;
/** At reference-draft cut densities, "snap on every cut" strobes. */
export const DEFAULT_MAX_PER_MINUTE = 24;
/** Snap this far BEFORE a stressed word so the punch lands with the syllable. */
export const KEYWORD_LEAD = 0.06;
/** tight = base * (1 + 0.06 * intensity) -> 1.12x at the default intensity 2. */
export const TIGHT_STEP_PER_INTENSITY = 0.06;

const EPS = 1e-6;

export interface PunchInArgs {
  /** Restrict to these items (default: every video/image item). */
  itemIds?: string[];
  /** Target seconds between snaps (default 2.5). */
  cadence?: number;
  /** 0 disables, 3 is the hardest push (default 2 -> tight = base * 1.12). */
  intensity?: 0 | 1 | 2 | 3;
  /** Rolling per-minute cap on snaps (default 24). */
  maxPerMinute?: number;
}

export interface PunchInSnap {
  itemId: string;
  /** Timeline seconds. */
  t: number;
  /** Item-local seconds (the keyframe timebase). */
  itemT: number;
  kind: "cut" | "clause" | "keyword";
  to: "tight" | "loose";
  /** Absolute scale value snapped TO. */
  scale: number;
}

export interface PunchInPlan {
  ops: OpSpec[];
  snaps: PunchInSnap[];
}

export class PunchInError extends Error {
  constructor(
    readonly code: "NO_TRANSCRIPT" | "NO_VIDEO" | "NOTHING_TO_SNAP",
    message: string,
  ) {
    super(message);
    this.name = "PunchInError";
  }
}

/* --------------------------------- types ---------------------------------- */

interface PunchTarget {
  id: string;
  start: number;
  end: number;
  base: number;
}

interface Candidate {
  t: number;
  kind: "cut" | "clause" | "keyword";
  itemId: string;
}

/* ------------------------------- the planner ------------------------------ */

/**
 * Plan the punch-in snaps for a project.
 *
 * ```ts
 * const plan = await planRetentionPunchIns(projectId, project, assets, {});
 * await applyOps(projectId, plan.ops, { source: { kind: "mcp" } });
 * ```
 */
export async function planRetentionPunchIns(
  projectId: string,
  project: Project,
  assets: AssetMeta[],
  args: PunchInArgs = {},
): Promise<PunchInPlan> {
  const cadence = Math.max(0.4, args.cadence ?? DEFAULT_CADENCE);
  const intensity = Math.max(0, Math.min(3, Math.round(args.intensity ?? 2)));
  const maxPerMinute = Math.max(1, Math.round(args.maxPerMinute ?? DEFAULT_MAX_PER_MINUTE));

  const targets = punchTargets(project, args.itemIds);
  if (targets.length === 0) {
    throw new PunchInError(
      "NO_VIDEO",
      "No video/image items to punch in on (nothing with a transform to scale).",
    );
  }

  const words = timelineWords(project, assets, {});
  if (words.length === 0) {
    throw new PunchInError(
      "NO_TRANSCRIPT",
      "No transcript words on the timeline — punch-ins need clause and keyword timing.",
    );
  }

  const cue = await collectCuePoints(projectId, project, assets);
  const fps = cue.fps;

  // Intensity 0 is "the caller asked for no punch-ins", not a failure.
  const amount = 1 + TIGHT_STEP_PER_INTENSITY * intensity;
  if (intensity === 0) return { ops: [], snaps: [] };

  const candidates = buildCandidates(cue, words, targets, fps);
  const accepted = walk(candidates, cue, words, targets, fps, {
    cadence,
    maxPerMinute,
  });
  if (accepted.length === 0) {
    throw new PunchInError(
      "NOTHING_TO_SNAP",
      "No cut, clause or keyword landed clear of a word boundary at this cadence.",
    );
  }

  return emit(accepted, targets, fps, amount);
}

/* ------------------------------- candidates ------------------------------- */

function punchTargets(project: Project, itemIds?: string[]): PunchTarget[] {
  const want = itemIds && itemIds.length > 0 ? new Set(itemIds) : null;
  const out: PunchTarget[] = [];
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (item.type !== "video" && item.type !== "image") continue;
      if (want && !want.has(item.id)) continue;
      out.push({
        id: item.id,
        start: item.start,
        end: item.end,
        base: item.transform?.scale ?? 1,
      });
    }
  }
  return out.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
}

/**
 * Candidates = cuts + caption cuts + clause starts + (stressed keyword - 0.06).
 * Everything is frame-aligned and nudged clear of word interiors, deduped by
 * time (a cut beats a keyword beats a clause when they collide), and mapped to
 * the item that is actually on screen.
 */
function buildCandidates(
  cue: CuePoints,
  words: TimelineWord[],
  targets: PunchTarget[],
  fps: number,
): Candidate[] {
  const raw: Array<{ t: number; kind: Candidate["kind"] }> = [];
  for (const t of cue.cuts) raw.push({ t, kind: "cut" });
  for (const t of cue.captionCuts) raw.push({ t, kind: "cut" });
  for (const t of cue.clauseStarts) raw.push({ t, kind: "clause" });
  for (const kw of stressedKeywords(cue)) raw.push({ t: kw.t - KEYWORD_LEAD, kind: "keyword" });

  const priority: Record<Candidate["kind"], number> = { cut: 3, keyword: 2, clause: 1 };
  const byTime = new Map<number, Candidate>();
  for (const r of raw) {
    const t = sanitize(r.t, words, fps);
    if (t == null) continue;
    const itemId = itemAt(targets, t);
    if (!itemId) continue;
    const prev = byTime.get(t);
    if (!prev || priority[r.kind] > priority[prev.kind]) {
      byTime.set(t, { t, kind: r.kind, itemId });
    }
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/** The stressed head of the keyword list (RMS at or above the mean). */
function stressedKeywords(cue: CuePoints) {
  const cutoff = stressCutoff(cue.keywords);
  if (cutoff > 0) return cue.keywords.filter((k) => k.rms >= cutoff);
  // No decodable audio: every rms is 0, so fall back to the duration-ordered
  // head of the ranked list rather than treating every word as stressed.
  return cue.keywords.slice(0, Math.max(1, Math.ceil(cue.keywords.length / 2)));
}

/**
 * Frame-align `t` and push it OUT of any word interior. Returns null when the
 * time cannot be made safe (dense speech where every nudge lands in the
 * neighbouring word) — dropping the candidate is always better than snapping
 * across a syllable.
 */
function sanitize(t: number, words: TimelineWord[], fps: number): number | null {
  if (t < 0) return null;
  let cur = frameRound(t, fps);
  for (let i = 0; i < 4; i++) {
    const w = wordAround(words, cur);
    if (!w) return cur < 0 ? null : cur;
    // Nudge to the nearer boundary, rounding AWAY from the word so the frame
    // grid cannot pull us back inside it.
    cur =
      cur - w.start <= w.end - cur ? frameFloor(w.start, fps) : frameCeil(w.end, fps);
    if (cur < 0) return null;
  }
  return wordAround(words, cur) ? null : cur;
}

/** The word strictly containing `t`, if any. Boundaries themselves are safe. */
function wordAround(words: TimelineWord[], t: number): TimelineWord | undefined {
  for (const w of words) {
    if (w.start >= t) break; // sorted by start
    if (t > w.start + EPS && t < w.end - EPS) return w;
  }
  return undefined;
}

/** Topmost/latest punchable item covering `t`. */
function itemAt(targets: PunchTarget[], t: number): string | null {
  let found: string | null = null;
  for (const it of targets) {
    if (t >= it.start - EPS && t < it.end - EPS) found = it.id;
  }
  return found;
}

/* ---------------------------------- walk ---------------------------------- */

/**
 * Greedy forward walk with a cadence floor. A candidate is taken once
 * 0.8*cadence has elapsed since the last snap. If 1.4*cadence goes by with no
 * candidate at all — a long, pause-free, evenly delivered line — one is FORCED
 * onto the most stressed word in that stretch, because that is exactly the
 * stretch where the eye drifts.
 */
function walk(
  candidates: Candidate[],
  cue: CuePoints,
  words: TimelineWord[],
  targets: PunchTarget[],
  fps: number,
  opts: { cadence: number; maxPerMinute: number },
): Candidate[] {
  const floor = 0.8 * opts.cadence;
  const hole = 1.4 * opts.cadence;
  const accepted: Candidate[] = [];

  const underCap = (t: number): boolean => {
    let n = 0;
    for (let i = accepted.length - 1; i >= 0; i--) {
      if (accepted[i]!.t <= t - 60) break;
      n++;
    }
    return n < opts.maxPerMinute;
  };

  const rankOf = new Map<string, number>();
  cue.keywords.forEach((k, i) => {
    const key = `${k.itemId}@${k.t}`;
    if (!rankOf.has(key)) rankOf.set(key, i);
  });

  const forcedAt = (from: number, to: number): Candidate | null => {
    let best: { c: Candidate; rank: number } | null = null;
    for (const w of words) {
      if (w.start <= from) continue;
      if (w.start > to) break;
      const t = sanitize(w.start - KEYWORD_LEAD, words, fps);
      if (t == null || t <= from) continue;
      const itemId = itemAt(targets, t);
      if (!itemId) continue;
      const rank = rankOf.get(`${w.itemId}@${round3(w.start)}`) ?? Number.MAX_SAFE_INTEGER;
      if (!best || rank < best.rank) best = { c: { t, kind: "keyword", itemId }, rank };
    }
    return best?.c ?? null;
  };

  let last: number | null = null;
  let i = 0;
  while (i < candidates.length) {
    const c = candidates[i]!;
    if (last === null) {
      if (underCap(c.t)) {
        accepted.push(c);
        last = c.t;
      }
      i++;
      continue;
    }
    const dt = c.t - last;
    if (dt < floor - EPS) {
      i++;
      continue;
    }
    if (dt > hole + EPS) {
      const forced = forcedAt(last + floor, Math.min(c.t - EPS, last + hole));
      if (forced && forced.t - last >= floor - EPS && underCap(forced.t)) {
        accepted.push(forced);
        last = forced.t;
        continue; // re-evaluate `c` against the new `last`
      }
    }
    if (underCap(c.t)) {
      accepted.push(c);
      last = c.t;
    }
    i++;
  }

  // Same treatment for the tail: a pause-free closing line past the last cue.
  const contentEnd = targets.reduce((m, t) => Math.max(m, t.end), 0);
  while (last !== null && contentEnd - last > hole + EPS) {
    const forced = forcedAt(last + floor, last + hole);
    if (!forced || forced.t - last < floor - EPS || !underCap(forced.t)) break;
    accepted.push(forced);
    last = forced.t;
  }

  return accepted;
}

/* --------------------------------- emission -------------------------------- */

/**
 * Turn accepted snaps into one `writeKeyframes` op per item.
 *
 * A hard snap is a STEP: one keyframe at `t` holding the OLD value, one at
 * `t + 1/fps` with the new one. Only `transform.scale` is animated — any
 * `transform.x/y` keyframes an earlier reframe pass wrote are carried through
 * untouched.
 *
 * Mode is "replace", and this is deliberate: it makes the op the FULL keyframe
 * state of the item, so applying the same plan twice is a no-op instead of
 * layering a second set of snaps on top of the first.
 */
function emit(
  accepted: Candidate[],
  targets: PunchTarget[],
  fps: number,
  amount: number,
): PunchInPlan {
  const byItem = new Map<string, Candidate[]>();
  for (const c of accepted) {
    const list = byItem.get(c.itemId);
    if (list) list.push(c);
    else byItem.set(c.itemId, [c]);
  }

  const step = 1 / fps;
  const ops: OpSpec[] = [];
  const snaps: PunchInSnap[] = [];

  for (const target of targets) {
    const cands = byItem.get(target.id);
    if (!cands || cands.length === 0) continue;

    const loose = round4(target.base);
    const tight = round4(target.base * amount);
    if (!(tight > loose)) continue;

    const dur = target.end - target.start;
    const kfs: Array<{ property: string; time: number; value: number; easing: string }> = [];
    const itemSnaps: PunchInSnap[] = [];
    let prevValue = loose;
    let prevTo: "tight" | "loose" | null = null;
    let lastTime = -Infinity;

    for (const c of cands.sort((a, b) => a.t - b.t)) {
      // NOT re-quantized to the item's local frame grid: `c.t` was already
      // proven clear of every word interior, and an item whose start is off the
      // frame grid would let a re-round drag the snap back into a syllable.
      const t0 = round6(c.t - target.start);
      const t1 = round6(t0 + step);
      if (t0 <= lastTime + EPS) continue; // strictly increasing keyframe times
      if (t0 < -EPS || t1 > dur + 1e-9) continue; // writeKeyframes bounds

      // Alternation is per item, seeded tight: an item begins at a hard cut,
      // resting at its base (loose) scale, so its first snap is always tight.
      const to: "tight" | "loose" = prevTo === "tight" ? "loose" : "tight";
      const value = to === "tight" ? tight : loose;

      kfs.push({ property: "transform.scale", time: t0, value: prevValue, easing: "linear" });
      kfs.push({ property: "transform.scale", time: t1, value, easing: "linear" });
      itemSnaps.push({
        itemId: target.id,
        t: round6(target.start + t0),
        itemT: t0,
        kind: c.kind,
        to,
        scale: value,
      });

      prevValue = value;
      prevTo = to;
      lastTime = t1;
    }

    if (kfs.length === 0) continue;

    // "merge" (the default) is the correct mode here, and the safe one.
    // writeKeyframes (ops.ts:1038-1043) drops existing keyframes only for the
    // properties named in THIS call and keeps the rest, so re-planning replaces
    // our own transform.scale keyframes — idempotent — while a reframe pan's
    // transform.x/y survives untouched. "replace" would set base = [] and wipe
    // that pan, which is precisely what rule 6 forbids.
    ops.push({
      op: "writeKeyframes",
      args: { itemId: target.id, keyframes: kfs, mode: "merge" },
    });
    snaps.push(...itemSnaps);
  }

  if (ops.length === 0) {
    throw new PunchInError(
      "NOTHING_TO_SNAP",
      "Every candidate snap fell outside its item's keyframable window.",
    );
  }
  snaps.sort((a, b) => a.t - b.t || a.itemId.localeCompare(b.itemId));
  return { ops, snaps };
}

/* --------------------------------- numbers -------------------------------- */

function frameRound(t: number, fps: number): number {
  return Math.round(t * fps) / fps;
}
function frameFloor(t: number, fps: number): number {
  return Math.floor(t * fps + EPS) / fps;
}
function frameCeil(t: number, fps: number): number {
  return Math.ceil(t * fps - EPS) / fps;
}
function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
