import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { timelineWords, type TimelineWord } from "./transcript-map.js";

/**
 * Filler-word + dead-air detection (Wave 3). Scans transcript words mapped to
 * timeline time for common filler tokens, and flags silence gaps > 1.5s between
 * consecutive words within the same item. Returns ranges (timeline seconds) an
 * agent can pass to `removeRanges`.
 */

export interface FillerHit {
  itemId: string;
  kind: "filler" | "silence";
  text?: string;
  start: number;
  end: number;
}

/** Filler tokens (normalized, punctuation-stripped, lowercased). */
const FILLER_TOKENS = new Set([
  "um",
  "uh",
  "erm",
  "hmm",
  "like",
  "so",
  "actually",
  "basically",
  "literally",
  "you-know",
  "youknow",
  "i-mean",
]);

/** Multi-word filler phrases (checked on a sliding window). */
const FILLER_PHRASES = [
  ["you", "know"],
  ["i", "mean"],
  ["sort", "of"],
  ["kind", "of"],
];

const SILENCE_GAP = 1.5;

function norm(text: string): string {
  return text.toLowerCase().replace(/[^a-z']/g, "");
}

export function detectFillers(
  project: Project,
  assets: AssetMeta[],
  range?: { start?: number; end?: number },
): FillerHit[] {
  const words = timelineWords(project, assets, range);
  const hits: FillerHit[] = [];

  // Group words by item to detect per-item silence gaps.
  const byItem = new Map<string, TimelineWord[]>();
  for (const w of words) {
    const arr = byItem.get(w.itemId) ?? [];
    arr.push(w);
    byItem.set(w.itemId, arr);
  }

  for (const [, list] of byItem) {
    list.sort((a, b) => a.start - b.start);

    // Single-token fillers.
    for (const w of list) {
      const n = norm(w.text);
      if (n.length > 0 && FILLER_TOKENS.has(n)) {
        hits.push({
          itemId: w.itemId,
          kind: "filler",
          text: w.text.trim(),
          start: w.start,
          end: w.end,
        });
      }
    }

    // Multi-word filler phrases (sliding window).
    for (let i = 0; i < list.length - 1; i++) {
      for (const phrase of FILLER_PHRASES) {
        if (
          norm(list[i]!.text) === phrase[0] &&
          norm(list[i + 1]!.text) === phrase[1]
        ) {
          hits.push({
            itemId: list[i]!.itemId,
            kind: "filler",
            text: `${list[i]!.text.trim()} ${list[i + 1]!.text.trim()}`,
            start: list[i]!.start,
            end: list[i + 1]!.end,
          });
        }
      }
    }

    // Silence gaps between consecutive words.
    for (let i = 1; i < list.length; i++) {
      const gap = list[i]!.start - list[i - 1]!.end;
      if (gap > SILENCE_GAP) {
        hits.push({
          itemId: list[i]!.itemId,
          kind: "silence",
          start: round(list[i - 1]!.end),
          end: round(list[i]!.start),
        });
      }
    }
  }

  return hits.sort((a, b) => a.start - b.start);
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
