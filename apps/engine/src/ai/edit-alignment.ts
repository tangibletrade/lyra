import type { Transcript, TranscriptUtterance, TranscriptWord } from "./whisper.js";

/**
 * "Learn from my editing: my raw footage and the one I posted."
 *
 * When a project holds raw clips AND the finished video the creator posted
 * (the project's reference asset), both already transcribed by Whisper, this
 * module aligns the posted transcript back onto the raw utterances it was cut
 * from. That recovers which lines survived the edit, in what order, how much
 * got cut, and what the creator opened and closed with — the raw material
 * for `editNotesFrom`'s house-style notes fed to the story judge.
 *
 * Pure and synchronous: no I/O, no DB. Callers (personas/learn.ts, the
 * `/projects/:id/edit-alignment` route) gather the transcripts; this module
 * only measures them.
 */

/** One raw (unedited) source clip's transcript, in shooting order. */
export interface RawSource {
  assetId: string;
  filename: string;
  /** Chronological rank among the day's footage (by recordedAt, else asset order). */
  order: number;
  transcript: Transcript;
}

/** A run of posted speech mapped back to where it came from in the raw footage. */
export interface AlignedSpan {
  rawAssetId: string;
  rawStart: number;
  rawEnd: number;
  postedStart: number;
  postedEnd: number;
  /** The posted (kept) wording — may differ slightly from the raw take (paraphrase, retake). */
  text: string;
  /** Token-overlap match confidence (0..1) that produced this span. */
  score: number;
}

export interface EditAlignment {
  /** In POSTED order. */
  spans: AlignedSpan[];
  /** Kept raw speech seconds / total raw speech seconds (0..1). */
  keptFraction: number;
  /** Share of consecutive posted spans whose raw (order, start) go backwards. */
  reorderedFraction: number;
  hookText?: string;
  payoffText?: string;
  medianSpanSeconds?: number;
  rawSpeechSeconds: number;
  postedSpeechSeconds: number;
  /** Posted speech with no raw match (voice-over, added lines). */
  unmatchedPostedSeconds: number;
}

const DEFAULT_MIN_SCORE = 0.6;
/** Threshold for utterances too short (<3 tokens) for the ordinary score bar to be reliable. */
const SHORT_UTTERANCE_MIN_SCORE = 0.9;
const SHORT_UTTERANCE_TOKEN_FLOOR = 3;
/** Max gap (seconds), in both raw and posted time, for two matched spans from the same raw asset to merge into one. */
const MERGE_GAP_SECONDS = 0.6;

/* -------------------------------------------------------------------------- */
/* Small pure helpers                                                        */
/* -------------------------------------------------------------------------- */

/** Lowercase, strip everything but letters/digits — "Day one!" → "day"/"one". */
function normalizeToken(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function wordTokens(words: TranscriptWord[]): string[] {
  const out: string[] = [];
  for (const w of words) {
    const tok = normalizeToken(w.text);
    if (tok) out.push(tok);
  }
  return out;
}

function multiset(tokens: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

/** 2·|common tokens| / (|a| + |b|) over token multisets (Sorensen-Dice, with repetition). */
function diceScore(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const ma = multiset(a);
  const mb = multiset(b);
  let common = 0;
  for (const [tok, ca] of ma) {
    const cb = mb.get(tok);
    if (cb) common += Math.min(ca, cb);
  }
  return (2 * common) / (a.length + b.length);
}

/** Longest run of consecutive equal tokens shared by `a` and `b`, in order. */
function longestCommonRun(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  let best = 0;
  let prevRow = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const row = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        row[j] = prevRow[j - 1]! + 1;
        if (row[j]! > best) best = row[j]!;
      }
    }
    prevRow = row;
  }
  return best;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function median(nums: number[]): number | undefined {
  if (!nums.length) return undefined;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Truncate to `n` chars, adding an ellipsis when clipped. */
function clip(s: string, n: number): string {
  const t = s.trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

/**
 * First/last raw word whose normalized text is available in `otherTokens`
 * (a multiset of the posted utterance's tokens, respecting counts so one
 * repeated word in the raw take isn't double-claimed). Falls back to the
 * whole utterance's own start/end when nothing lines up (should not happen
 * once a match has already cleared the score threshold, but the utterance
 * itself is always a safe bound).
 */
function matchedWordBounds(
  utterance: TranscriptUtterance,
  otherTokens: string[],
): { start: number; end: number } {
  const avail = multiset(otherTokens);
  let first = -1;
  let last = -1;
  utterance.words.forEach((w, i) => {
    const tok = normalizeToken(w.text);
    if (!tok) return;
    const c = avail.get(tok);
    if (c && c > 0) {
      avail.set(tok, c - 1);
      if (first === -1) first = i;
      last = i;
    }
  });
  if (first === -1) return { start: utterance.start, end: utterance.end };
  return { start: utterance.words[first]!.start, end: utterance.words[last]!.end };
}

/* -------------------------------------------------------------------------- */
/* alignPostedToRaw                                                           */
/* -------------------------------------------------------------------------- */

interface WorkingSpan {
  rawAssetId: string;
  rawStart: number;
  rawEnd: number;
  postedStart: number;
  postedEnd: number;
  text: string;
  score: number;
  /** Carried through merging for reorderedFraction; stripped before returning. */
  order: number;
}

export function alignPostedToRaw(
  raw: RawSource[],
  posted: Transcript,
  opts: { minScore?: number } = {},
): EditAlignment {
  const minScore = opts.minScore ?? DEFAULT_MIN_SCORE;

  interface RawRef {
    source: RawSource;
    utterance: TranscriptUtterance;
    tokens: string[];
  }
  const rawRefs: RawRef[] = [];
  for (const source of raw) {
    for (const u of source.transcript.utterances) {
      rawRefs.push({ source, utterance: u, tokens: wordTokens(u.words) });
    }
  }

  const rawSpeechSeconds = rawRefs.reduce(
    (sum, r) => sum + Math.max(0, r.utterance.end - r.utterance.start),
    0,
  );
  const postedSpeechSeconds = posted.utterances.reduce(
    (sum, u) => sum + Math.max(0, u.end - u.start),
    0,
  );

  const preSpans: WorkingSpan[] = [];
  let unmatchedPostedSeconds = 0;

  for (const pu of posted.utterances) {
    const postedTokens = wordTokens(pu.words);
    let best: { ref: RawRef; score: number; run: number } | null = null;
    for (const ref of rawRefs) {
      if (!ref.tokens.length) continue;
      const score = diceScore(postedTokens, ref.tokens);
      if (score <= 0) continue;
      const run = longestCommonRun(postedTokens, ref.tokens);
      if (!best || score > best.score || (score === best.score && run > best.run)) {
        best = { ref, score, run };
      }
    }

    const threshold = postedTokens.length >= SHORT_UTTERANCE_TOKEN_FLOOR ? minScore : SHORT_UTTERANCE_MIN_SCORE;
    if (!best || best.score < threshold) {
      unmatchedPostedSeconds += Math.max(0, pu.end - pu.start);
      continue;
    }

    const bounds = matchedWordBounds(best.ref.utterance, postedTokens);
    preSpans.push({
      rawAssetId: best.ref.source.assetId,
      rawStart: bounds.start,
      rawEnd: bounds.end,
      postedStart: pu.start,
      postedEnd: pu.end,
      text: pu.text.trim(),
      score: best.score,
      order: best.ref.source.order,
    });
  }

  // Merge consecutive (in posted order) spans from the same raw asset that
  // are contiguous in both raw and posted time — one raw take cut in as one
  // piece shouldn't read as several separate beats.
  const merged: WorkingSpan[] = [];
  for (const span of preSpans) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.rawAssetId === span.rawAssetId &&
      Math.abs(span.rawStart - prev.rawEnd) <= MERGE_GAP_SECONDS &&
      Math.abs(span.postedStart - prev.postedEnd) <= MERGE_GAP_SECONDS
    ) {
      prev.rawStart = Math.min(prev.rawStart, span.rawStart);
      prev.rawEnd = Math.max(prev.rawEnd, span.rawEnd);
      prev.postedStart = Math.min(prev.postedStart, span.postedStart);
      prev.postedEnd = Math.max(prev.postedEnd, span.postedEnd);
      prev.text = `${prev.text} ${span.text}`.trim();
      prev.score = (prev.score + span.score) / 2;
      continue;
    }
    merged.push({ ...span });
  }

  const keptFraction = computeKeptFraction(merged, rawSpeechSeconds);
  const reorderedFraction = computeReorderedFraction(merged);
  const medianSpanSeconds = median(merged.map((s) => Math.max(0, s.postedEnd - s.postedStart)));

  const hookText = merged.length ? clip(merged[0]!.text, 120) : undefined;
  const payoffText = merged.length ? clip(merged[merged.length - 1]!.text, 120) : undefined;

  return {
    spans: merged.map(({ order: _order, ...s }) => {
      void _order;
      return s;
    }),
    keptFraction,
    reorderedFraction,
    hookText,
    payoffText,
    medianSpanSeconds,
    rawSpeechSeconds,
    postedSpeechSeconds,
    unmatchedPostedSeconds,
  };
}

/** Kept raw seconds (deduplicated by overlap, per raw asset) / total raw speech seconds. */
function computeKeptFraction(
  spans: Array<{ rawAssetId: string; rawStart: number; rawEnd: number }>,
  totalRawSeconds: number,
): number {
  if (totalRawSeconds <= 0) return 0;
  const byAsset = new Map<string, Array<[number, number]>>();
  for (const s of spans) {
    const arr = byAsset.get(s.rawAssetId) ?? [];
    arr.push([s.rawStart, s.rawEnd]);
    byAsset.set(s.rawAssetId, arr);
  }
  let kept = 0;
  for (const intervals of byAsset.values()) {
    intervals.sort((a, b) => a[0] - b[0]);
    let curStart = -Infinity;
    let curEnd = -Infinity;
    for (const [s, e] of intervals) {
      if (s > curEnd) {
        if (curEnd > curStart) kept += curEnd - curStart;
        curStart = s;
        curEnd = e;
      } else {
        curEnd = Math.max(curEnd, e);
      }
    }
    if (curEnd > curStart) kept += curEnd - curStart;
  }
  return clamp01(kept / totalRawSeconds);
}

/** Share of consecutive posted spans whose raw (order, start) go backwards. */
function computeReorderedFraction(spans: Array<{ order: number; rawStart: number }>): number {
  if (spans.length < 2) return 0;
  let backwards = 0;
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1]!;
    const cur = spans[i]!;
    if (cur.order < prev.order || (cur.order === prev.order && cur.rawStart < prev.rawStart)) {
      backwards++;
    }
  }
  return backwards / (spans.length - 1);
}

/* -------------------------------------------------------------------------- */
/* editNotesFrom                                                             */
/* -------------------------------------------------------------------------- */

const MAX_EDIT_NOTES_LEN = 350;
const OPENER_CLOSER_CLIP_LEN = 60;

/**
 * Turn one or more `EditAlignment`s (typically one per posted vlog the
 * creator has ever exported) into a short house-style brief for the story
 * judge: how much of the talking survives a cut, how long a kept beat runs,
 * whether the order is mostly preserved, and a couple of remembered
 * openers/closers. Empty input → "" (nothing learned yet).
 */
export function editNotesFrom(alignments: EditAlignment[]): string {
  if (!alignments.length) return "";

  const kept = alignments.map((a) => a.keptFraction).filter((n) => Number.isFinite(n));
  const reordered = alignments.map((a) => a.reorderedFraction).filter((n) => Number.isFinite(n));
  const spanSeconds = alignments
    .map((a) => a.medianSpanSeconds)
    .filter((n): n is number => n != null && Number.isFinite(n));

  const avgKept = kept.length ? kept.reduce((a, b) => a + b, 0) / kept.length : 0;
  const avgReordered = reordered.length ? reordered.reduce((a, b) => a + b, 0) / reordered.length : 0;
  const pct = Math.round(clamp01(avgKept) * 100);

  let beatsPhrase = "";
  if (spanSeconds.length) {
    const low = Math.max(1, Math.round(Math.min(...spanSeconds)));
    const high = Math.max(low, Math.round(Math.max(...spanSeconds)));
    beatsPhrase = low === high ? `in about ${low} second beats` : `in ${low} to ${high} second beats`;
  }

  const orderPhrase =
    avgReordered < 0.25
      ? "mostly in the order it was shot"
      : avgReordered < 0.5
        ? "with some reordering from how it was shot"
        : "heavily reordered from how it was shot";

  const parts: string[] = [
    `This creator keeps about ${pct}% of the talking${beatsPhrase ? `, ${beatsPhrase}` : ""}, ${orderPhrase}.`,
  ];

  const openers = alignments
    .map((a) => a.hookText)
    .filter((t): t is string => !!t)
    .slice(0, 2)
    .map((t) => clip(t, OPENER_CLOSER_CLIP_LEN));
  if (openers.length) {
    parts.push(`Past openers: ${openers.map((t) => `"${t}"`).join(" / ")}.`);
  }

  const closers = alignments
    .map((a) => a.payoffText)
    .filter((t): t is string => !!t)
    .slice(0, 2)
    .map((t) => clip(t, OPENER_CLOSER_CLIP_LEN));
  if (closers.length) {
    parts.push(`Past closers: ${closers.map((t) => `"${t}"`).join(" / ")}.`);
  }

  const notes = parts.join(" ");
  return notes.length > MAX_EDIT_NOTES_LEN ? notes.slice(0, MAX_EDIT_NOTES_LEN - 1) + "…" : notes;
}
