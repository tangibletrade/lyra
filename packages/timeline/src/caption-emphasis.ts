/**
 * Caption emphasis detection.
 *
 * Vyra's caption templates highlight "key phrases, hooks, and important
 * moments" without a model — this mirrors that with a pure, deterministic
 * scoring function over word *text* alone (no timing, no audio, no network).
 * It intentionally duplicates the filler-token list from
 * `apps/engine/src/ai/fillers.ts` rather than importing it: this package has
 * zero runtime deps and must stay importable from both the Remotion renderer
 * (per-frame, in a worker) and the engine, so the signal lives here and the
 * engine list stays the source of truth for filler *removal* (a different,
 * timing-based op) while this one stays the source of truth for emphasis.
 *
 * Deliberately NOT stored on the schema (see CaptionWord) — emphasis is
 * re-derived from `text` every time it's needed, so it can never drift out of
 * sync with the words and adds no migration surface.
 */

/** Filler/connective tokens that read as low-signal even when spoken. */
const DEEMPHASIZE_TOKENS = new Set([
  // filler words (mirrors ai/fillers.ts FILLER_TOKENS)
  "um",
  "uh",
  "erm",
  "hmm",
  "like",
  "so",
  "actually",
  "basically",
  "literally",
  "you",
  "know",
  "i",
  "mean",
  // common function/connector words: high-frequency, low-signal on their own.
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "am",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "that",
  "this",
  "it",
  "as",
  "at",
  "or",
  "if",
  "just",
  "really",
  "very",
  "then",
  "than",
  "because",
  "about",
  "into",
  "from",
  "by",
  "but",
  "also",
  "and",
  "not",
  "no",
  "yes",
  "we",
  "you're",
  "im",
]);

/** Score at/above this is emphasised. Tuned against proj_Nm34PQwEyQ caption_1. */
const EMPHASIS_THRESHOLD = 2;

/** Strip leading/trailing punctuation but keep interior digits/letters/apostrophes. */
function normalize(text: string): string {
  return text.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/gi, "");
}

/**
 * Score a single word's emphasis signal. Exported (alongside the batch
 * version below) so callers that already have a normalized-frequency map
 * (e.g. scoring one new word against an existing caption) can reuse it.
 */
export function scoreWordEmphasis(
  text: string,
  frequency: number,
): number {
  const norm = normalize(text);
  if (norm.length === 0) return 0;
  let score = 0;
  if (DEEMPHASIZE_TOKENS.has(norm)) score -= 2;
  if (/\d/.test(norm)) score += 3;
  if (norm.length >= 6) score += 1;
  // All-caps in the *original* text (not the normalized form) signals a
  // deliberate shout/acronym; single letters don't count.
  if (text.length > 1 && text === text.toUpperCase() && text !== text.toLowerCase()) {
    score += 2;
  }
  // In-caption rarity: a word that doesn't repeat within this caption reads
  // as the one carrying new information; one that repeats is likely a
  // connector or a stutter, not a hook.
  score += frequency <= 1 ? 1 : -1;
  return score;
}

/**
 * Mark which words in a caption (or any word list) should render emphasised.
 * Pure function of word text — no timing, no model, no network — so it is
 * identical whether called from the Remotion renderer (every frame) or the
 * engine (once, when building caption ops).
 */
export function detectCaptionEmphasis(
  words: ReadonlyArray<{ text: string }>,
): boolean[] {
  const counts = new Map<string, number>();
  for (const w of words) {
    const n = normalize(w.text);
    if (n.length === 0) continue;
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  return words.map((w) => {
    const n = normalize(w.text);
    const frequency = n.length === 0 ? 1 : (counts.get(n) ?? 1);
    return scoreWordEmphasis(w.text, frequency) >= EMPHASIS_THRESHOLD;
  });
}

/**
 * Resolve which words in a caption should render emphasised, preferring an
 * explicit per-word `emphasis` flag (set by the engine from vocal stress —
 * see CaptionWord in schema.ts) over the text-only heuristic above.
 *
 * The flags win as a SET, not per-word: if any word in the caption carries
 * `emphasis`, every word's rendered state comes from its own flag (defaulting
 * to false when absent), because a caption built with stress data marks
 * "no stressed word here" by omitting the flag on every word, not by leaving
 * it undefined on some and set on others. Captions with no flags at all
 * (every document created before this field existed, and any chunk the
 * engine didn't find a stressed word in) fall back to `detectCaptionEmphasis`
 * so they keep rendering exactly as they always have.
 */
export function resolveEmphasis(
  words: ReadonlyArray<{ text: string; emphasis?: boolean }>,
): boolean[] {
  const hasExplicit = words.some((w) => w.emphasis !== undefined);
  if (hasExplicit) return words.map((w) => !!w.emphasis);
  return detectCaptionEmphasis(words);
}
