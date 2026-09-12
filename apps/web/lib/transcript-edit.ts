import type { Item, Project } from "@lyra/timeline";
import type { EngineAsset } from "./engine-client";

/**
 * Shared, pure logic for text-based editing of the cut (Wave 12T + Quick Cut).
 *
 * Both the desktop `TranscriptPanel` and the phone-first Quick Cut page need
 * the SAME two things:
 *   1. the ordered, timeline-mapped transcript word list for whatever is
 *      currently placed (`buildClips`), and
 *   2. turning a set of selected words (or filler/silence hits) into an ops
 *      batch that removes them and — in a second phase, once the cut ops have
 *      landed — closes the resulting gap with one ripple
 *      (`planRangeRemoval` + `composeCloseGap`).
 *
 * Keeping this in one module means a fix or tweak to the removal/ripple math
 * only has to happen once.
 */

/* ------------------------------- transcript ------------------------------- */

export interface RawWord {
  text: string;
  start: number;
  end: number;
  /** Wave 14D: diarized speaker label, when present. */
  speaker?: string;
}
export interface RawTranscript {
  words: RawWord[];
}

export function parseTranscript(t: unknown): RawTranscript | null {
  if (!t || typeof t !== "object") return null;
  const obj = t as Record<string, unknown>;
  if (!Array.isArray(obj.words)) return null;
  const words = obj.words.filter(
    (w): w is RawWord =>
      !!w &&
      typeof w === "object" &&
      typeof (w as RawWord).text === "string" &&
      typeof (w as RawWord).start === "number" &&
      typeof (w as RawWord).end === "number",
  );
  if (words.length === 0) return null;
  return { words };
}

/** A placed video/audio item — the members of Item that carry a transcript. */
export type MediaItem = Extract<Item, { type: "video" | "audio" }>;

export function isMediaItem(i: Item): i is MediaItem {
  return (
    (i.type === "video" || i.type === "audio") &&
    typeof (i as { assetId?: unknown }).assetId === "string"
  );
}

export function speedOf(i: MediaItem): number {
  return i.timeRemap?.speed && i.timeRemap.speed > 0 ? i.timeRemap.speed : 1;
}

/** A transcript word mapped onto one placed item's timeline window. */
export interface ClipWord {
  text: string;
  /** Timeline seconds. */
  start: number;
  end: number;
  /** Original asset seconds (for coverage checks). */
  assetStart: number;
  assetEnd: number;
  removed: boolean;
  /** Wave 14D: diarized speaker label, when present. */
  speaker?: string;
}

export interface Clip {
  item: MediaItem;
  asset: EngineAsset;
  words: ClipWord[];
  start: number;
  end: number;
}

/** All placed media items for an asset (used to test word coverage). */
function assetWindows(
  project: Project,
  assetId: string,
): Array<{ trimStart: number; trimEnd: number }> {
  const out: Array<{ trimStart: number; trimEnd: number }> = [];
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (isMediaItem(i) && i.assetId === assetId) {
        out.push({
          trimStart: i.trimStart ?? 0,
          trimEnd: i.trimEnd ?? Infinity,
        });
      }
    }
  }
  return out;
}

export const EPS = 1e-6;

/**
 * Build the ordered, timeline-mapped transcript for every placed video/audio
 * item whose backing asset carries a `transcript: {words, utterances}`.
 * Mirrors the engine's `timelineWords` mapping:
 *     timelineTime = item.start + (assetTime - trimStart) / speed
 */
export function buildClips(
  project: Project | null | undefined,
  assets: EngineAsset[],
): Clip[] {
  if (!project) return [];
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const clips: Clip[] = [];
  for (const track of project.tracks) {
    for (const raw of track.items) {
      if (!isMediaItem(raw)) continue;
      const asset = assetById.get(raw.assetId);
      if (!asset) continue;
      const transcript = parseTranscript(asset.transcript);
      if (!transcript) continue;
      const trimStart = raw.trimStart ?? 0;
      const trimEnd = raw.trimEnd ?? Infinity;
      const speed = speedOf(raw);
      const windows = assetWindows(project, raw.assetId);

      const words: ClipWord[] = [];
      for (const w of transcript.words) {
        // Only words whose asset-time falls in THIS item's window.
        if (w.start < trimStart - EPS || w.start > trimEnd + EPS) continue;
        const start = raw.start + (w.start - trimStart) / speed;
        const end = raw.start + (Math.min(w.end, trimEnd) - trimStart) / speed;
        // "Removed" = no placed window (of any item for this asset) still
        // covers the word's asset-time. Derived from the live doc so undo
        // restores it.
        const covered = windows.some(
          (win) =>
            w.start >= win.trimStart - EPS && w.start <= win.trimEnd + EPS,
        );
        words.push({
          text: w.text,
          start,
          end,
          assetStart: w.start,
          assetEnd: w.end,
          removed: !covered,
          speaker: w.speaker,
        });
      }
      if (words.length === 0) continue;
      words.sort((a, b) => a.assetStart - b.assetStart);
      clips.push({
        item: raw,
        asset,
        words,
        start: raw.start,
        end: raw.end,
      });
    }
  }
  return clips.sort((a, b) => a.start - b.start);
}

/* ------------------------------ range helpers ----------------------------- */

export const PADDING = 0.04; // ±40ms
// Absorb sub-120ms gaps between padded ranges so consecutive words (which sit
// ~80–100ms apart) cut as ONE clean range instead of leaving audible slivers.
export const MERGE_GAP = 0.12;

/** Merge padded, sorted timeline-second ranges (bridging tiny inter-word gaps). */
export function mergeRanges(
  ranges: Array<{ start: number; end: number }>,
  bounds: { start: number; end: number },
): Array<{ start: number; end: number }> {
  const padded = ranges
    .map((r) => ({
      start: Math.max(bounds.start, r.start - PADDING),
      end: Math.min(bounds.end, r.end + PADDING),
    }))
    .filter((r) => r.end - r.start > EPS)
    .sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const r of padded) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + MERGE_GAP) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/** Total removed span (for the close-gap ripple + duration reporting). */
export function spanOf(ranges: Array<{ start: number; end: number }>): number {
  return ranges.reduce((s, r) => s + (r.end - r.start), 0);
}

export function findItemById(project: Project, id: string): Item | undefined {
  for (const t of project.tracks) {
    for (const i of t.items) if (i.id === id) return i;
  }
  return undefined;
}

export interface RemovalPlan {
  /** removeRanges ops — apply these first, in one batch. */
  ops: Array<{ op: string; args: Record<string, unknown> }>;
  /** Total seconds removed across all items. */
  totalRemoved: number;
  /** Earliest removed timeline second (Infinity if nothing removable). */
  earliest: number;
  /** Removed span per track — feed into `composeCloseGap` once phase 1 lands. */
  trackSpans: Map<string, number>;
  /** Items whose removal would have deleted them entirely — skipped, not cut. */
  skippedWholeItem: string[];
}

/**
 * Turn a set of {itemId → ranges[]} (word selections, or filler/silence hits,
 * timeline seconds) into a `removeRanges` ops batch — merging/padding per item
 * and refusing to delete an item in its entirety (removeRanges itself guards
 * this, but skipping here keeps totals/earliest honest).
 */
export function planRangeRemoval(
  project: Project,
  byItem: Map<string, Array<{ start: number; end: number }>>,
): RemovalPlan {
  const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
  let totalRemoved = 0;
  let earliest = Infinity;
  const trackSpans = new Map<string, number>();
  const skippedWholeItem: string[] = [];

  for (const [itemId, ranges] of byItem) {
    const item = findItemById(project, itemId);
    if (!item) continue;
    const merged = mergeRanges(ranges, { start: item.start, end: item.end });
    if (merged.length === 0) continue;
    const span = spanOf(merged);
    // Never delete an entire item this way — removeRanges also refuses.
    if (span >= item.end - item.start - EPS) {
      skippedWholeItem.push(itemId);
      continue;
    }
    ops.push({ op: "removeRanges", args: { itemId, ranges: merged } });
    totalRemoved += span;
    earliest = Math.min(earliest, merged[0]!.start);
    const track = project.tracks.find((t) => t.items.some((i) => i.id === itemId));
    if (track) trackSpans.set(track.id, (trackSpans.get(track.id) ?? 0) + span);
  }

  return { ops, totalRemoved, earliest, trackSpans, skippedWholeItem };
}

/**
 * Compose the close-gap ripple moveItem batch from the POST-cut project. Every
 * survivor on each affected track starting at/after `from` shifts left by that
 * track's total removed span. Because `removeRanges` mints NEW ids for
 * trailing segments, this MUST run against the project returned by the
 * removeRanges op batch (not the pre-cut doc), so the freshly split tail
 * segments are included and the gap actually closes.
 */
export function composeCloseGap(
  postProject: Project,
  trackSpans: Map<string, number>,
  from: number,
): Array<{ op: string; args: Record<string, unknown> }> {
  const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
  for (const [trackId, span] of trackSpans) {
    if (span <= EPS) continue;
    const track = postProject.tracks.find((t) => t.id === trackId);
    if (!track) continue;
    const downstream = track.items
      .filter((i) => i.start >= from - EPS)
      .sort((a, b) => a.start - b.start);
    for (const i of downstream) {
      ops.push({
        op: "moveItem",
        args: {
          itemId: i.id,
          start: Math.max(0, i.start - span),
          trackId,
        },
      });
    }
  }
  return ops;
}

export function fmtSaved(seconds: number): string {
  return `−${seconds.toFixed(1)}s`;
}
