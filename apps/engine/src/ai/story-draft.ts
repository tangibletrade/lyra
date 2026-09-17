import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { Transcript, TranscriptUtterance } from "./whisper.js";
import { asTranscript, coverScale, hookScore, speechDensity } from "./reference-draft.js";
import type { JudgeCandidate, JudgeVerdict } from "./story-judge.js";

/**
 * Story-beat assembly: rough footage → a 30s / 60s cut, with NO reference.
 *
 * `planReferenceDraft` (ai/reference-draft.ts) can only cut footage when it has
 * another video to imitate — it matches shots by visual resemblance, which
 * says nothing about whether the words inside a shot form a sentence. Without
 * a reference the auto-edit had no placement stage at all: it decorated
 * whatever clips a human had already laid down and could not turn an upload
 * into a deliverable. This module is that missing step, and it makes the
 * opposite trade: STORY first, look second.
 *
 * The unit of selection is a BEAT — a run of consecutive utterances from one
 * clip, bounded on whisper's own sentence/gap grouping, so every cut lands on
 * a finished thought rather than mid-word. Beats are scored on their own text
 * (hook strength, delivery, fillers, whether they end on a full stop), then a
 * budgeted selection picks:
 *
 *   1. a HOOK — the single strongest opener anywhere in the footage,
 *   2. a PAYOFF — a complete sentence from the chronologically last footage,
 *      so the piece lands on an ending rather than stopping,
 *   3. BODY beats, chosen by score but laid down in the order they were shot
 *      (recordedAt, else upload order) so the middle reads as a day, not a
 *      shuffle.
 *
 * Silent footage becomes short b-roll beats cut on scene changes, spliced in
 * at its chronological position between the talking beats. Dead air is
 * removed by construction: nothing between utterances is ever selected, and
 * a beat that will not fit the remaining budget is shortened to the last
 * utterance boundary that does, never sliced arbitrarily.
 *
 * The target duration is a HARD ceiling: the plan never exceeds it. It may
 * come in under when the footage genuinely has less than that much usable
 * speech, and says so in `shortfall` rather than padding with dead time.
 *
 * Pure and synchronous, like every other planner: returns `addItem` ops and
 * never touches the database.
 */

/* -------------------------------------------------------------------------- */
/* Public types                                                                */
/* -------------------------------------------------------------------------- */

export interface StoryDraftInput {
  project: Project;
  assets: AssetMeta[];
  /** Length of the finished piece in seconds (30 or 60 for the vlog flow). */
  targetSeconds: number;
  /** Target track for the placed clips (defaults per addItem's own rule). */
  trackId?: string;
  /**
   * Accept a plan this far below the target without flagging a shortfall
   * (fraction of targetSeconds). Default 0.85 — five seconds under on a 30s
   * piece is a tight cut; ten under is missing footage.
   */
  minFill?: number;
  /**
   * The story judge's picks (ai/story-judge.ts), by candidate id from
   * `collectStoryCandidates`. When present they replace the heuristic
   * hook/payoff/body choice; the budget, boundary and b-roll rules still
   * apply, and leftover time is filled heuristically.
   */
  verdict?: JudgeVerdict | null;
}

export type StoryBeatRole = "hook" | "body" | "broll" | "payoff";

export interface StoryBeat {
  /** Candidate id — the handle the judge's verdict refers to. */
  id: number;
  role: StoryBeatRole;
  assetId: string;
  filename: string;
  type: "video" | "image";
  /** Asset-time span. Images carry 0..length (no trim on emission). */
  trimStart: number;
  trimEnd: number;
  length: number;
  /** Words inside the beat, for a human (or an LLM pass) to read the cut. */
  text?: string;
  /** Dominant diarized speaker label inside the beat, when known. */
  speaker?: string;
  /** Chronological rank of the source clip among the project's footage. */
  sourceOrder: number;
  score: number;
  signals: {
    hook: number;
    speech: number;
    /** 1 when the beat ends on sentence-final punctuation. */
    complete: number;
    /** Fraction of the beat's words that are filler tokens. */
    filler: number;
  };
  /** Set when the beat was shortened to fit the remaining budget. */
  truncated?: boolean;
}

export interface StoryDraftPlan {
  ops: Array<{ op: string; args: Record<string, unknown> }>;
  beats: StoryBeat[];
  targetSeconds: number;
  totalSeconds: number;
  /** Seconds short of `minFill × target`; 0 when the budget was met. */
  shortfall: number;
  /** Distinct source clips the cut draws from. */
  assetsUsed: string[];
  /** Whether the judge's verdict shaped this cut, and its notes. */
  judged?: { provider: string; notes: string };
  /**
   * How the director's selection was extended to reach the target: the beats it
   * chose, and how many heuristic beats were appended after them. Surfaced
   * because a cut that is half-chosen and half-filled should say so, rather
   * than presenting itself as the director's work.
   */
  selection?: { judgedBeats: number; appendedBeats: number };
  /** Footage that contributed nothing, with why — surfaced so "it ignored my
   *  clip" is answerable without reading the planner. */
  assetsSkipped: Array<{ assetId: string; filename: string; reason: string }>;
}

export class StoryDraftError extends Error {
  constructor(
    readonly code: "NO_FOOTAGE" | "NOTHING_TO_PLACE" | "BAD_TARGET",
    message: string,
  ) {
    super(message);
    this.name = "StoryDraftError";
  }
}

/* -------------------------------------------------------------------------- */
/* Tunables                                                                    */
/* -------------------------------------------------------------------------- */

/** Utterances closer than this (s) are the same thought; merge them. */
const MERGE_GAP = 0.6;
/** Handles (s) of picture kept before the first word and after the last. */
const HEAD_HANDLE = 0.15;
const TAIL_HANDLE = 0.25;
/** A talking beat shorter than this is a fragment, not a beat. */
const MIN_BEAT = 1.2;
/** Longest single beat as a fraction of the target — one shot must not eat
 *  the piece. Clamped to a sane absolute range. */
const MAX_BEAT_FRACTION = 0.3;
const MAX_BEAT_ABS = { lo: 4, hi: 12 };
/** The hook is trimmed harder: it exists to earn the next 25 seconds. */
const MAX_HOOK_FRACTION = 0.2;
/** B-roll beats (silent footage) are short punctuation, never the story. */
const BROLL_BEAT = 2.5;
const MAX_BROLL_PER_SOURCE = 2;
/** B-roll may take at most this fraction of the budget. */
const MAX_BROLL_FRACTION = 0.25;
/** Hold for a still image. */
const IMAGE_BEAT = 2.0;
/** Diminishing returns on drawing again from the same source clip. */
const SAME_SOURCE_DECAY = 0.8;
/** Below this, "this is a hook" is not a claim the text supports. */
const HOOK_FLOOR = 0.15;

const SENTENCE_END = /[.!?。！？]["')\]]?$/;
const FILLER = new Set(["um", "uh", "erm", "hmm", "like", "so", "basically", "literally"]);

/* -------------------------------------------------------------------------- */
/* Candidate beats                                                             */
/* -------------------------------------------------------------------------- */

interface Candidate extends StoryBeat {
  /** The utterances making up a talking beat, so a fit-to-budget trim can
   *  back off to a real boundary. Empty for b-roll/images. */
  utterances: TranscriptUtterance[];
  /** Position within the source clip, for chronological ordering. */
  sourceTime: number;
}

function fillerRatio(text: string): number {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 0;
  let n = 0;
  for (const w of words) if (FILLER.has(w.replace(/[^a-z']/g, ""))) n++;
  return n / words.length;
}

function beatScore(sig: StoryBeat["signals"]): number {
  // Delivery and completeness carry the middle; hook strength is what the
  // opener/closer selection layers on top. Fillers subtract so "um, so, like"
  // loses to the take where the same thing was said cleanly.
  return clamp(
    0.35 * sig.speech + 0.3 * sig.complete + 0.25 * sig.hook + 0.1 * (1 - sig.filler),
    0,
    1,
  );
}

/** Build one talking beat from a run of utterances, clamped to the asset. */
function talkingBeat(
  asset: AssetMeta,
  transcript: Transcript,
  run: TranscriptUtterance[],
  sourceOrder: number,
): Candidate | null {
  const dur = asset.duration ?? 0;
  const first = run[0]!;
  const last = run[run.length - 1]!;
  const start = Math.max(0, first.start - HEAD_HANDLE);
  const end = Math.min(dur, last.end + TAIL_HANDLE);
  const length = end - start;
  if (length < MIN_BEAT) return null;
  const text = run.map((u) => u.text.trim()).join(" ");
  const speakerCounts = new Map<string, number>();
  for (const u of run) for (const w of u.words) if (w.speaker) speakerCounts.set(w.speaker, (speakerCounts.get(w.speaker) ?? 0) + 1);
  const speaker = [...speakerCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const signals = {
    hook: hookScore(transcript, start, end),
    speech: speechDensity(transcript, start, end),
    complete: SENTENCE_END.test(last.text.trim()) ? 1 : 0,
    filler: fillerRatio(text),
  };
  return {
    id: -1,
    role: "body",
    assetId: asset.id,
    filename: asset.filename,
    type: "video",
    trimStart: round(start),
    trimEnd: round(end),
    length: round(length),
    text,
    speaker,
    sourceOrder,
    score: round(beatScore(signals)),
    signals,
    utterances: run,
    sourceTime: start,
  };
}

/**
 * Talking beats for one clip: consecutive utterances merged while the gap
 * between them is below MERGE_GAP and the merged beat stays under `maxBeat`.
 * A beat that would grow past the ceiling closes and a new one opens — on an
 * utterance boundary, which is the whole point.
 */
function talkingBeats(
  asset: AssetMeta,
  transcript: Transcript,
  maxBeat: number,
  sourceOrder: number,
): Candidate[] {
  const utts = [...transcript.utterances]
    .filter((u) => u.end > u.start && u.text.trim().length > 0)
    .sort((a, b) => a.start - b.start);
  const out: Candidate[] = [];
  let run: TranscriptUtterance[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    const beat = talkingBeat(asset, transcript, run, sourceOrder);
    if (beat) out.push(beat);
    run = [];
  };
  for (const u of utts) {
    if (run.length > 0) {
      const prev = run[run.length - 1]!;
      const gap = u.start - prev.end;
      const merged = u.end + TAIL_HANDLE - (run[0]!.start - HEAD_HANDLE);
      if (gap > MERGE_GAP || merged > maxBeat) flush();
    }
    run.push(u);
  }
  flush();
  return out;
}

/** Short silent beats cut on the clip's own scene changes. */
function brollBeats(
  asset: AssetMeta,
  sourceOrder: number,
  perSource: number = MAX_BROLL_PER_SOURCE,
): Candidate[] {
  const dur = asset.duration ?? 0;
  if (dur < MIN_BEAT) return [];
  const len = Math.min(BROLL_BEAT, dur);
  const cuts = Array.isArray(asset.sceneCuts) ? asset.sceneCuts.filter((t) => t > 0 && t < dur) : [];
  const bounds = [0, ...cuts, dur];
  // Prefer the middle of each shot — the settled part, not the cut itself.
  let mids: number[] = [];
  for (let i = 1; i < bounds.length; i++) {
    const s = bounds[i - 1]!;
    const e = bounds[i]!;
    if (e - s >= len) mids.push((s + e) / 2);
  }
  if (mids.length === 0) mids.push(dur / 2);
  // A montage (see collect) wants more picks than the clip has shots: fall
  // back to evenly spaced, non-overlapping windows across the whole clip.
  if (mids.length < perSource) {
    const n = Math.min(perSource, Math.floor(dur / len));
    if (n > mids.length) {
      const seg = dur / n;
      mids = Array.from({ length: n }, (_, i) => i * seg + seg / 2);
    }
  }
  // Spread picks across the clip rather than stacking the first shots.
  const step = Math.max(1, Math.floor(mids.length / perSource));
  const chosen = mids.filter((_, i) => i % step === 0).slice(0, perSource);
  return chosen.map((mid) => {
    const start = clamp(mid - len / 2, 0, dur - len);
    const motion = asset.motion ?? 0.5;
    const signals = { hook: 0, speech: 0, complete: 1, filler: 0 };
    return {
      id: -1,
      role: "broll" as const,
      assetId: asset.id,
      filename: asset.filename,
      type: "video" as const,
      trimStart: round(start),
      trimEnd: round(start + len),
      length: round(len),
      sourceOrder,
      // Moving pictures make better b-roll than a static frame; a beat that
      // is all camera-shake does not. Peak at moderate motion.
      score: round(0.3 + 0.3 * (1 - Math.abs(motion - 0.4) / 0.6)),
      signals,
      utterances: [],
      sourceTime: start,
    };
  });
}

function imageBeat(asset: AssetMeta, sourceOrder: number): Candidate {
  return {
    id: -1,
    role: "broll",
    assetId: asset.id,
    filename: asset.filename,
    type: "image",
    trimStart: 0,
    trimEnd: IMAGE_BEAT,
    length: IMAGE_BEAT,
    sourceOrder,
    score: 0.25,
    signals: { hook: 0, speech: 0, complete: 1, filler: 0 },
    utterances: [],
    sourceTime: 0,
  };
}

/* -------------------------------------------------------------------------- */
/* Footage ordering                                                            */
/* -------------------------------------------------------------------------- */

/** Chronological key: capture time when the file carries one, else upload. */
function shotAt(a: AssetMeta): number {
  if (a.recordedAt) {
    const t = Date.parse(a.recordedAt);
    if (Number.isFinite(t)) return t;
  }
  return a.createdAt;
}

function isFootage(a: AssetMeta): boolean {
  if (a.isReference || a.sfxName) return false;
  if (a.status !== "ready") return false;
  if (a.kind === "video") return (a.duration ?? 0) > 0.04;
  // Stills the engine itself minted (cast-intro freezes, extracted frames)
  // are derived from footage already in the pool; a photo the user uploaded
  // is fair game.
  if (a.kind === "image") return !/^frame-|^freeze-/.test(a.filename);
  return false;
}

/* -------------------------------------------------------------------------- */
/* Selection                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Shorten a talking beat to the last utterance boundary that fits `budget`,
 * or return null when not even its first utterance does.
 */
function fitToBudget(beat: Candidate, budget: number): Candidate | null {
  if (beat.length <= budget + 1e-6) return beat;
  if (beat.utterances.length === 0) return null; // b-roll/images are not shortened
  const start = beat.trimStart;
  let keep = 0;
  for (let i = 0; i < beat.utterances.length; i++) {
    const end = beat.utterances[i]!.end + TAIL_HANDLE;
    if (end - start <= budget + 1e-6) keep = i + 1;
    else break;
  }
  if (keep === 0) return null;
  const run = beat.utterances.slice(0, keep);
  const end = round(run[run.length - 1]!.end + TAIL_HANDLE);
  const length = round(end - start);
  if (length < MIN_BEAT) return null;
  return {
    ...beat,
    utterances: run,
    trimEnd: end,
    length,
    text: run.map((u) => u.text.trim()).join(" "),
    signals: {
      ...beat.signals,
      complete: SENTENCE_END.test(run[run.length - 1]!.text.trim()) ? 1 : 0,
    },
    truncated: true,
  };
}

function overlaps(a: Candidate, b: Candidate): boolean {
  return a.assetId === b.assetId && a.trimStart < b.trimEnd && a.trimEnd > b.trimStart;
}

interface Collected {
  footage: AssetMeta[];
  candidates: Candidate[];
  skipped: StoryDraftPlan["assetsSkipped"];
  maxBeat: number;
  maxHook: number;
  minFill: number;
}

function collect(input: StoryDraftInput): Collected {
  const { assets, targetSeconds } = input;
  if (!Number.isFinite(targetSeconds) || targetSeconds < 5) {
    throw new StoryDraftError("BAD_TARGET", "targetSeconds must be at least 5 seconds.");
  }
  const minFill = input.minFill ?? 0.85;

  const footage = assets.filter(isFootage).sort((a, b) => shotAt(a) - shotAt(b));
  if (footage.length === 0) {
    throw new StoryDraftError(
      "NO_FOOTAGE",
      "No ready footage on this project to cut from — upload clips (and let analysis finish) first.",
    );
  }

  const maxBeat = clamp(targetSeconds * MAX_BEAT_FRACTION, MAX_BEAT_ABS.lo, MAX_BEAT_ABS.hi);
  const maxHook = clamp(targetSeconds * MAX_HOOK_FRACTION, 3, MAX_BEAT_ABS.hi);

  const candidates: Candidate[] = [];
  const skipped: StoryDraftPlan["assetsSkipped"] = [];
  footage.forEach((asset, order) => {
    if (asset.kind === "image") {
      candidates.push(imageBeat(asset, order));
      return;
    }
    const transcript = asTranscript(asset.transcript);
    if (transcript && transcript.utterances.length > 0) {
      const beats = talkingBeats(asset, transcript, maxBeat, order);
      if (beats.length > 0) {
        candidates.push(...beats);
        return;
      }
      skipped.push({
        assetId: asset.id,
        filename: asset.filename,
        reason: "every utterance was shorter than a usable beat",
      });
      return;
    }
    // Silent (or not-yet-transcribed) footage is b-roll, not story.
    const broll = brollBeats(asset, order);
    if (broll.length > 0) candidates.push(...broll);
    else skipped.push({ assetId: asset.id, filename: asset.filename, reason: "too short for a beat" });
  });
  // Montage: when NOTHING talks (scenic footage, or every transcription
  // failed) the b-roll cap below would leave a 30s ask at ~7s. With no
  // speech to protect, silent footage IS the story: re-cut it densely enough
  // to fill the target, spread across every clip.
  const anySpeech = candidates.some((c) => c.utterances.length > 0);
  if (!anySpeech) {
    const videos = footage.filter((a) => a.kind !== "image");
    if (videos.length > 0) {
      const perSource = clamp(Math.ceil(targetSeconds / BROLL_BEAT / videos.length) + 1, MAX_BROLL_PER_SOURCE, 8);
      const stills = candidates.filter((c) => c.type === "image");
      const dense: Candidate[] = [];
      footage.forEach((asset, order) => {
        if (asset.kind === "image") return;
        dense.push(...brollBeats(asset, order, perSource));
      });
      candidates.length = 0;
      candidates.push(...stills, ...dense);
    }
  }
  if (candidates.length === 0) {
    throw new StoryDraftError("NOTHING_TO_PLACE", "No usable beat could be cut from the footage.");
  }
  // Stable ids: the judge refers to candidates by these.
  candidates.forEach((c, i) => (c.id = i));
  return { footage, candidates, skipped, maxBeat, maxHook, minFill };
}

/**
 * The talking beats as the judge sees them — text, speaker, source, order.
 * Silent b-roll and stills are never sent: there is nothing to read, and the
 * planner places them itself. `speakerNames` maps diarized labels to the
 * names the user gave them.
 */
export function collectStoryCandidates(
  input: StoryDraftInput,
  speakerNames: Record<string, string> = {},
): JudgeCandidate[] {
  const { candidates } = collect(input);
  return candidates
    .filter((c) => c.utterances.length > 0 && c.text)
    .map((c) => ({
      id: c.id,
      text: c.text!,
      speaker: c.speaker ? (speakerNames[c.speaker] ?? c.speaker) : undefined,
      source: c.filename,
      order: c.sourceOrder,
      at: c.sourceTime,
      length: c.length,
      hook: c.signals.hook,
      complete: c.signals.complete === 1,
    }));
}

export function planStoryDraft(input: StoryDraftInput): StoryDraftPlan {
  const { targetSeconds } = input;
  const { footage, candidates, skipped, maxBeat, maxHook, minFill } = collect(input);
  const { assets } = input;
  const verdict = input.verdict ?? null;
  const byId = new Map(candidates.map((c) => [c.id, c]));

  const talking = candidates.filter((c) => c.utterances.length > 0);
  const chosen: Candidate[] = [];
  let budget = targetSeconds;
  const take = (c: Candidate): void => {
    chosen.push(c);
    budget -= c.length;
  };
  const free = (c: Candidate): boolean => !chosen.some((k) => overlaps(k, c));

  /* --------------------------------- hook -------------------------------- */
  // The strongest opener anywhere in the footage. The text has to actually
  // read as a hook (HOOK_FLOOR) — otherwise the earliest clean, complete
  // sentence opens the piece, which at least starts where the day started.
  let hook: Candidate | null = null;
  const judgedHook = verdict?.hook != null ? byId.get(verdict.hook) : undefined;
  const byHook = [...talking].sort(
    (a, b) =>
      b.signals.hook - a.signals.hook ||
      b.score - a.score ||
      a.sourceOrder - b.sourceOrder ||
      a.sourceTime - b.sourceTime,
  );
  const hookPick =
    judgedHook ??
    byHook.find((c) => c.signals.hook >= HOOK_FLOOR) ??
    [...talking]
      .filter((c) => c.signals.complete === 1)
      .sort((a, b) => a.sourceOrder - b.sourceOrder || a.sourceTime - b.sourceTime)[0] ??
    byHook[0];
  if (hookPick) {
    hook = fitToBudget(hookPick, Math.min(maxHook, budget));
    if (hook) take({ ...hook, role: "hook" });
  }

  /* -------------------------------- payoff ------------------------------- */
  // A complete sentence from the last third of the day. Reserve room for it
  // now so the body cannot spend the whole budget before the ending is cut.
  let payoff: Candidate | null = null;
  const lastThirdFrom = Math.floor((footage.length * 2) / 3);
  const judgedPayoff = verdict?.payoff != null ? byId.get(verdict.payoff) : undefined;
  const payoffPool = (judgedPayoff && free(judgedPayoff) ? [judgedPayoff] : []).concat(talking
    .filter((c) => free(c) && c.signals.complete === 1)
    .sort((a, b) => {
      const aLate = a.sourceOrder >= lastThirdFrom ? 1 : 0;
      const bLate = b.sourceOrder >= lastThirdFrom ? 1 : 0;
      return (
        bLate - aLate ||
        b.signals.hook + b.score - (a.signals.hook + a.score) ||
        b.sourceOrder - a.sourceOrder ||
        b.sourceTime - a.sourceTime
      );
    }));
  for (const c of payoffPool) {
    const fitted = fitToBudget(c, Math.min(maxBeat, budget));
    // The judge may close on a line that trails off if it chose to; the
    // heuristic only ever closes on a full stop.
    if (fitted && (fitted.signals.complete === 1 || c === judgedPayoff)) {
      payoff = { ...fitted, role: "payoff" };
      take(payoff);
      break;
    }
  }

  /* --------------------------------- body -------------------------------- */
  // Greedy by score with diminishing returns per source, so the middle draws
  // from across the day. B-roll is capped so a silent clip cannot crowd out
  // speech. Laid down in shot order afterwards.
  // A montage (no speech anywhere, see collect) has nothing to protect the
  // budget for, so b-roll may fill the whole target.
  const montage = !candidates.some((c) => c.utterances.length > 0);
  let brollBudget = montage ? targetSeconds : targetSeconds * MAX_BROLL_FRACTION;
  const perSource = new Map<string, number>();
  for (const c of chosen) perSource.set(c.assetId, (perSource.get(c.assetId) ?? 0) + 1);

  // The judge's body, in its play order, before any heuristic fill. Each pick
  // is still fitted to what is left of the budget; one that no longer fits
  // is dropped rather than squeezed into a fragment.
  const judgedBody: Candidate[] = [];
  for (const id of verdict?.body ?? []) {
    const c = byId.get(id);
    if (!c || !free(c) || budget < MIN_BEAT) continue;
    const fitted = fitToBudget(c, budget);
    if (!fitted) continue;
    take(fitted);
    judgedBody.push(fitted);
    perSource.set(fitted.assetId, (perSource.get(fitted.assetId) ?? 0) + 1);
  }

  const pool = candidates.filter((c) => free(c));
  while (budget >= MIN_BEAT && pool.length > 0) {
    let bestIdx = -1;
    let bestEff = -Infinity;
    let bestFit: Candidate | null = null;
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i]!;
      if (!free(c)) continue;
      if (c.utterances.length === 0 && c.length > brollBudget) continue;
      const fitted = fitToBudget(c, budget);
      if (!fitted) continue;
      const n = perSource.get(c.assetId) ?? 0;
      const eff = fitted.score * Math.pow(SAME_SOURCE_DECAY, n);
      if (eff > bestEff) {
        bestEff = eff;
        bestIdx = i;
        bestFit = fitted;
      }
    }
    if (bestIdx < 0 || !bestFit) break;
    pool.splice(bestIdx, 1);
    take(bestFit);
    perSource.set(bestFit.assetId, (perSource.get(bestFit.assetId) ?? 0) + 1);
    if (bestFit.utterances.length === 0) brollBudget -= bestFit.length;
  }

  /* -------------------------------- order -------------------------------- */
  /**
   * The judge's body stays CONTIGUOUS and in its own order.
   *
   * Fillers used to be spliced in at their chronological position between
   * judged beats, which quietly undid the selection: material the director had
   * rejected came back, and — worse — a beat could land between a question and
   * its answer, because chronological order says nothing about whether two
   * judged beats belong together. Adjacency is part of what the judge decided.
   *
   * So heuristic fill now runs AFTER the judged sequence rather than through
   * it. When there is no verdict the planner owns the order and fillers play
   * in shot order exactly as before.
   */
  const fillers = chosen
    .filter((c) => c.role !== "hook" && c.role !== "payoff" && !judgedBody.includes(c))
    .sort((a, b) => a.sourceOrder - b.sourceOrder || a.sourceTime - b.sourceTime);
  const middle: Candidate[] =
    judgedBody.length === 0 ? [...fillers] : [...judgedBody, ...fillers];
  const filledAfterJudge = judgedBody.length > 0 ? fillers.length : 0;
  const ordered: Candidate[] = [
    ...chosen.filter((c) => c.role === "hook"),
    ...middle,
    ...chosen.filter((c) => c.role === "payoff"),
  ];
  if (ordered.length === 0) {
    throw new StoryDraftError("NOTHING_TO_PLACE", "No beat fit inside the target duration.");
  }

  /* ---------------------------------- ops -------------------------------- */
  const ops: StoryDraftPlan["ops"] = [];
  let cursor = 0;
  for (const b of ordered) {
    const item: Record<string, unknown> = {
      type: b.type,
      assetId: b.assetId,
      start: round(cursor),
      end: round(cursor + b.length),
    };
    if (b.type === "video") {
      item.trimStart = b.trimStart;
      item.trimEnd = b.trimEnd;
    }
    // Fill the frame (same reasoning as planReferenceDraft): a letterboxed
    // draft reads as unfinished. Subject-aware nudging is autoReframe's job.
    const scale = coverScale(
      assets.find((x) => x.id === b.assetId),
      input.project.width,
      input.project.height,
    );
    if (scale != null && scale > 1.001) {
      item.transform = { x: 0, y: 0, scale: round(scale), rotation: 0, opacity: 1 };
    }
    ops.push({ op: "addItem", args: { item, trackId: input.trackId } });
    cursor += b.length;
  }

  const totalSeconds = round(cursor);
  const floor = targetSeconds * minFill;
  const used = [...new Set(ordered.map((b) => b.assetId))];
  for (const a of footage) {
    if (!used.includes(a.id) && !skipped.some((s) => s.assetId === a.id)) {
      skipped.push({
        assetId: a.id,
        filename: a.filename,
        reason: "nothing from it scored high enough to fit the budget",
      });
    }
  }

  return {
    ops,
    beats: ordered.map(({ utterances: _u, sourceTime: _t, ...beat }) => beat),
    targetSeconds,
    totalSeconds,
    shortfall: totalSeconds < floor ? round(floor - totalSeconds) : 0,
    assetsUsed: used,
    assetsSkipped: skipped,
    judged:
      verdict && (judgedHook || judgedPayoff || judgedBody.length > 0)
        ? { provider: verdict.provider, notes: verdict.notes }
        : undefined,
    selection:
      judgedBody.length > 0
        ? { judgedBeats: judgedBody.length, appendedBeats: filledAfterJudge }
        : undefined,
  };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), Math.max(lo, hi));
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
