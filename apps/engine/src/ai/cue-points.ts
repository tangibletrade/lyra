import { resolve } from "node:path";
import type { Project } from "@lyra/timeline";
import { MEDIA_DIR } from "../paths.js";
import { decodeAudio22k } from "./beats.js";
import { timelineWords, timelineUtterances } from "./transcript-map.js";
import type { AssetMeta } from "../db/repo.js";

/**
 * Shared "cue points" for the retention layers.
 *
 * Every layer that wants to land ON something the viewer already perceives — a
 * hard cut, a caption swap, the start of a clause, a stressed word — reads its
 * timing from HERE. Punch-in framing and (later) sound design therefore agree
 * on cut points *by construction* rather than by coincidence: two planners that
 * each re-derived cuts from the project would drift the moment one of them
 * rounded differently.
 *
 * Everything is on the TIMELINE clock (seconds), sorted ascending, deduped and
 * rounded to milliseconds so the output is a stable, comparable value.
 */

/** Intra-utterance silence that reads as a new clause to the ear. */
export const CLAUSE_GAP_SECONDS = 0.28;

/** PCM sample rate produced by `decodeAudio22k`. */
const SR = 22050;

export interface CueKeyword {
  /** Timeline time of the word's START (not its centre). */
  t: number;
  word: string;
  /** PCM RMS over the word window. 0 when the audio could not be decoded. */
  rms: number;
  itemId: string;
}

export interface CuePoints {
  /** Hard cuts: video/image item starts. */
  cuts: number[];
  /** Caption item starts. */
  captionCuts: number[];
  /** Utterance starts + words that follow an intra-utterance gap >= 0.28s. */
  clauseStarts: number[];
  /**
   * Content words ranked by vocal stress, loudest first. The HEAD of this list
   * is the "stressed" set; consumers threshold it themselves (see
   * `stressCutoff`) because "how stressed is stressed enough" is a per-layer
   * decision — punch-ins want a handful per minute, sound design wants more.
   */
  keywords: CueKeyword[];
  fps: number;
}

/* --------------------------- loudness ranking ----------------------------- */

export interface LoudWord {
  itemId: string;
  assetId: string;
  text: string;
  /** Timeline start/end of the word. */
  start: number;
  end: number;
  /** Timeline centre of the word — the natural "hit" point for a zoom. */
  atSeconds: number;
  rms: number;
}

export interface LoudnessRanking {
  /** Words in TIMELINE order (not rank order) with their RMS attached. */
  words: LoudWord[];
  /** False when no backing audio could be decoded — every `rms` is then 0. */
  hasAudio: boolean;
}

interface MediaItemLike {
  id: string;
  type: string;
  start: number;
  end: number;
  assetId?: string;
  trimStart?: number;
  timeRemap?: { speed?: number };
}

function mediaItemIndex(project: Project): Map<string, MediaItemLike> {
  const m = new Map<string, MediaItemLike>();
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (i.type === "video" || i.type === "audio") {
        m.set(i.id, i as unknown as MediaItemLike);
      }
    }
  }
  return m;
}

function originalPathFor(asset: AssetMeta): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

/**
 * THE loudness ranker. Scores every transcript word by the PCM RMS of the
 * backing audio over that word's window, mapping timeline time -> source
 * seconds -> sample index while respecting `trimStart` and `timeRemap.speed`.
 *
 * This is the one implementation — `planEmphasisZooms` (meme/moves.ts) and
 * `collectCuePoints` both call it, so "the loudest words" means exactly the
 * same thing everywhere. Audio is decoded once per asset and cached for the
 * duration of the call.
 */
export async function rankWordsByLoudness(
  project: Project,
  assets: AssetMeta[],
  opts: { itemId?: string; minChars?: number } = {},
): Promise<LoudnessRanking> {
  const minChars = opts.minChars ?? 0;
  let words = timelineWords(project, assets, {});
  if (opts.itemId) words = words.filter((w) => w.itemId === opts.itemId);
  if (minChars > 0) words = words.filter((w) => w.text.trim().length >= minChars);
  if (words.length === 0) return { words: [], hasAudio: false };

  const items = mediaItemIndex(project);
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const pcmCache = new Map<string, Promise<Float32Array | null>>();

  const pcmFor = (assetId: string): Promise<Float32Array | null> => {
    let p = pcmCache.get(assetId);
    if (!p) {
      const asset = assetById.get(assetId);
      const input = asset ? originalPathFor(asset) : null;
      p = input ? decodeAudio22k(input).catch(() => null) : Promise.resolve(null);
      pcmCache.set(assetId, p);
    }
    return p;
  };

  let hasAudio = false;
  const out: LoudWord[] = [];
  for (const w of words) {
    const item = items.get(w.itemId);
    const pcm = await pcmFor(w.assetId);
    if (pcm) hasAudio = true;
    let rms = 0;
    if (pcm && item) {
      const trimStart = item.trimStart ?? 0;
      const speed = item.timeRemap?.speed ?? 1;
      // Timeline time -> source seconds -> PCM sample index.
      const srcStart = trimStart + (w.start - item.start) * speed;
      const srcEnd = trimStart + (w.end - item.start) * speed;
      const i0 = Math.max(0, Math.floor(srcStart * SR));
      const i1 = Math.min(pcm.length, Math.ceil(srcEnd * SR));
      if (i1 > i0) {
        let sum = 0;
        for (let i = i0; i < i1; i++) sum += pcm[i]! * pcm[i]!;
        rms = Math.sqrt(sum / (i1 - i0));
      }
    }
    out.push({
      itemId: w.itemId,
      assetId: w.assetId,
      text: w.text,
      start: w.start,
      end: w.end,
      atSeconds: round3((w.start + w.end) / 2),
      rms,
    });
  }
  return { words: out, hasAudio };
}

/**
 * The stress threshold for a ranked keyword list: the mean RMS. Words at or
 * above it are "stressed". When no audio was decodable every RMS is 0, so the
 * cutoff is 0 and the (duration-ordered) head of the list is used instead.
 */
export function stressCutoff(keywords: CueKeyword[]): number {
  if (keywords.length === 0) return 0;
  let sum = 0;
  for (const k of keywords) sum += k.rms;
  return sum / keywords.length;
}

/* ------------------------------ cue points -------------------------------- */

/**
 * Collect every "the viewer just perceived something" moment in the project.
 *
 * `projectId` is accepted for symmetry with the other planners; the analysis
 * itself is pure over (project, assets).
 */
export async function collectCuePoints(
  projectId: string,
  project: Project,
  assets: AssetMeta[],
): Promise<CuePoints> {
  void projectId;
  const fps = project.fps || 30;

  const cuts: number[] = [];
  const captionCuts: number[] = [];
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (item.type === "video" || item.type === "image") {
        cuts.push(round3(item.start));
      } else if (item.type === "caption") {
        captionCuts.push(round3(item.start));
      }
    }
  }

  // Clause starts: every utterance start, plus any word that opens after a
  // >= 0.28s hole inside an utterance (a breath mid-sentence is a new clause
  // to the ear even though the transcript calls it one utterance).
  const clauseStarts: number[] = [];
  for (const u of timelineUtterances(project, assets, {})) {
    clauseStarts.push(round3(u.start));
    for (let i = 1; i < u.words.length; i++) {
      const prev = u.words[i - 1]!;
      const cur = u.words[i]!;
      if (cur.start - prev.end >= CLAUSE_GAP_SECONDS) clauseStarts.push(round3(cur.start));
    }
  }

  // Keywords: content words ranked by vocal stress. Words shorter than three
  // characters are dropped ("a", "to", "is" are never the stressed beat).
  const ranked = await rankWordsByLoudness(project, assets, { minChars: 3 });
  const keywords: CueKeyword[] = ranked.words
    .map((w) => ({
      t: round3(w.start),
      word: w.text.trim(),
      rms: round4(w.rms),
      itemId: w.itemId,
      // Fallback ordering key when there is no audio: a word held longer is
      // the word the speaker leaned on. Not part of the public shape.
      dur: Math.round((w.end - w.start) * 1000),
    }))
    .sort((a, b) => b.rms - a.rms || b.dur - a.dur || a.t - b.t)
    .map(({ t, word, rms, itemId }) => ({ t, word, rms, itemId }));

  return {
    cuts: dedupeSorted(cuts),
    captionCuts: dedupeSorted(captionCuts),
    clauseStarts: dedupeSorted(clauseStarts),
    keywords,
    fps,
  };
}

function dedupeSorted(xs: number[]): number[] {
  const out: number[] = [];
  for (const x of [...xs].sort((a, b) => a - b)) {
    if (out.length === 0 || out[out.length - 1] !== x) out.push(x);
  }
  return out;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
