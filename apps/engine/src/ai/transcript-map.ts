import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { Transcript, TranscriptWord, TranscriptUtterance } from "./whisper.js";

/**
 * Map asset transcripts onto timeline placement. Shared by the MCP `context`
 * (transcript / transcript_words), `addCaptions`, and `detectFillers` tools.
 *
 * For a video/audio item backed by an asset with a transcript, an asset-time
 * word at `assetTime` appears on the timeline at:
 *     timelineTime = item.start + (assetTime - trimStart) / speed
 * and is only visible if `trimStart <= assetTime < trimEnd`. We ignore speed
 * unless a timeRemap is present (speed defaults to 1).
 */

export interface TimelineWord {
  itemId: string;
  assetId: string;
  text: string;
  /** Timeline-time start/end (seconds). */
  start: number;
  end: number;
  /** Original asset-time (for reference). */
  assetStart: number;
  assetEnd: number;
  /** Wave 14D: diarized speaker label ("SPEAKER_1"), when present. */
  speaker?: string;
}

export interface TimelineUtterance {
  itemId: string;
  assetId: string;
  text: string;
  start: number;
  end: number;
  words: TimelineWord[];
  /** Wave 14D: diarized speaker label ("SPEAKER_1"), when present. */
  speaker?: string;
}

interface MediaItemLike {
  id: string;
  type: string;
  start: number;
  end: number;
  assetId?: string;
  trimStart?: number;
  trimEnd?: number;
  timeRemap?: { speed?: number };
}

function assetMap(assets: AssetMeta[]): Map<string, AssetMeta> {
  const m = new Map<string, AssetMeta>();
  for (const a of assets) m.set(a.id, a);
  return m;
}

/** All video/audio items on the timeline (sorted by start). */
function mediaItems(project: Project): MediaItemLike[] {
  const out: MediaItemLike[] = [];
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (i.type === "video" || i.type === "audio") {
        out.push(i as unknown as MediaItemLike);
      }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function asTranscript(v: unknown): Transcript | undefined {
  const t = v as Transcript | undefined;
  if (t && Array.isArray(t.words) && Array.isArray(t.utterances)) return t;
  return undefined;
}

/** Convert one asset-time → timeline-time for a given item, or null if outside. */
function toTimeline(
  item: MediaItemLike,
  assetTime: number,
): number | null {
  const trimStart = item.trimStart ?? 0;
  const trimEnd = item.trimEnd ?? Infinity;
  if (assetTime < trimStart - 1e-6 || assetTime > trimEnd + 1e-6) return null;
  const speed = item.timeRemap?.speed ?? 1;
  return item.start + (assetTime - trimStart) / speed;
}

/**
 * Collect every transcript word mapped to timeline time, across all media items
 * whose backing asset has a transcript. Optionally scope to [rangeStart,
 * rangeEnd) on the timeline.
 */
export function timelineWords(
  project: Project,
  assets: AssetMeta[],
  range?: { start?: number; end?: number },
): TimelineWord[] {
  const amap = assetMap(assets);
  const out: TimelineWord[] = [];
  const rs = range?.start ?? -Infinity;
  const re = range?.end ?? Infinity;

  for (const item of mediaItems(project)) {
    if (!item.assetId) continue;
    const asset = amap.get(item.assetId);
    if (!asset) continue;
    const transcript = asTranscript(asset.transcript);
    if (!transcript) continue;

    for (const w of transcript.words as TranscriptWord[]) {
      const tStart = toTimeline(item, w.start);
      const tEnd = toTimeline(item, w.end);
      if (tStart == null) continue;
      const end = tEnd ?? tStart + (w.end - w.start);
      if (end <= rs || tStart >= re) continue;
      out.push({
        itemId: item.id,
        assetId: item.assetId,
        text: w.text,
        start: round(tStart),
        end: round(end),
        assetStart: w.start,
        assetEnd: w.end,
        speaker: (w as TranscriptWord & { speaker?: string }).speaker,
      });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Collect utterances mapped to timeline time (words within the trimmed window). */
export function timelineUtterances(
  project: Project,
  assets: AssetMeta[],
  range?: { start?: number; end?: number },
): TimelineUtterance[] {
  const amap = assetMap(assets);
  const out: TimelineUtterance[] = [];
  const rs = range?.start ?? -Infinity;
  const re = range?.end ?? Infinity;

  for (const item of mediaItems(project)) {
    if (!item.assetId) continue;
    const asset = amap.get(item.assetId);
    if (!asset) continue;
    const transcript = asTranscript(asset.transcript);
    if (!transcript) continue;

    for (const u of transcript.utterances) {
      const words: TimelineWord[] = [];
      for (const w of u.words) {
        const tStart = toTimeline(item, w.start);
        if (tStart == null) continue;
        const tEnd = toTimeline(item, w.end) ?? tStart + (w.end - w.start);
        words.push({
          itemId: item.id,
          assetId: item.assetId,
          text: w.text,
          start: round(tStart),
          end: round(tEnd),
          assetStart: w.start,
          assetEnd: w.end,
          speaker: (w as TranscriptWord & { speaker?: string }).speaker,
        });
      }
      if (words.length === 0) continue;
      const start = words[0]!.start;
      const end = words[words.length - 1]!.end;
      if (end <= rs || start >= re) continue;
      out.push({
        itemId: item.id,
        assetId: item.assetId,
        text: words.map((w) => w.text.trim()).join(" ").replace(/\s+/g, " ").trim(),
        start,
        end,
        words,
        speaker: (u as TranscriptUtterance & { speaker?: string }).speaker,
      });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
