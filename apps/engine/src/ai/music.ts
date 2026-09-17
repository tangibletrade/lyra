import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { searchStock, stockStatus, type StockResult } from "../media/stock.js";
import type { StoryBeat } from "./story-draft.js";

/**
 * Music for the cut: what it should feel like, how fast, and where to get it.
 *
 * Picking a track was the slowest manual step left in the vlog flow: scrub a
 * library until something matches the pace, then trim it by hand. The cut
 * already knows its own tempo (how often it cuts) and its own mood (what is
 * being said), so the brief writes itself:
 *
 *   - TEMPO from the cut's median beat length. A cut every two seconds sits
 *     naturally on a bar at 120 BPM; longer beats want a slower song.
 *   - MOOD from the transcript and delivery — exclamations and energy words
 *     pull toward energetic, reflective words toward chill or emotional —
 *     nudged by how fast the cut is.
 *
 * Then, in order: a track already in the project's library whose measured
 * BPM (ai/beats.ts) fits, else Freesound suggestions when a key is set, else
 * the brief alone so the user searches once with the right words. The bed is
 * laid under the whole cut at a low level and the audio stage ducks it under
 * speech, same as any other bed.
 */

export type Mood = "energetic" | "upbeat" | "chill" | "emotional" | "cinematic";

export interface MusicBrief {
  mood: Mood;
  /** 0–1: how much drive the cut asks for. */
  energy: number;
  bpm: { target: number; min: number; max: number };
  /** Length of the picture the bed must cover. */
  durationSeconds: number;
  /** A search string for a library or stock provider. */
  query: string;
  rationale: string;
}

export interface MusicPick {
  assetId: string;
  filename: string;
  bpm?: number;
  /** 0–1 fit to the brief. */
  score: number;
  reason: string;
}

export interface MusicSuggestion {
  brief: MusicBrief;
  /** A library track that fits, when one exists. */
  pick?: MusicPick;
  /** Stock candidates when no library track fits and a provider is configured. */
  stock?: StockResult[];
  /** Why there is no pick and no stock: "no library track fits", "Freesound not configured", "stock search failed". */
  note?: string;
}

/* ------------------------------- the brief -------------------------------- */

const ENERGY_WORDS = [
  "let's go",
  "insane",
  "crazy",
  "wow",
  "no way",
  "oh my god",
  "best",
  "amazing",
  "finally",
  "we did it",
  "run",
  "fast",
  "party",
  "hype",
  "unreal",
];
const CALM_WORDS = [
  "tired",
  "calm",
  "quiet",
  "peace",
  "beautiful",
  "sunset",
  "sunrise",
  "slow",
  "rest",
  "morning",
  "home",
  "miss",
  "grateful",
  "thank",
  "love",
  "goodbye",
  "last day",
  "remember",
];

const MOOD_QUERY: Record<Mood, string> = {
  energetic: "upbeat energetic electronic",
  upbeat: "upbeat indie pop",
  chill: "chill lo-fi",
  emotional: "emotional piano",
  cinematic: "cinematic ambient",
};

/** Median beat length of the placed picture, in seconds. */
function medianBeatLength(project: Project, beats?: StoryBeat[]): number {
  const lengths = beats?.length
    ? beats.map((b) => b.length)
    : project.tracks
        .flatMap((t) => t.items)
        .filter((i) => i.type === "video" || i.type === "image")
        .map((i) => i.end - i.start);
  if (lengths.length === 0) return 3;
  const sorted = [...lengths].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function pictureEnd(project: Project): number {
  return Math.max(
    0,
    ...project.tracks.flatMap((t) =>
      t.items.filter((i) => i.type === "video" || i.type === "image").map((i) => i.end),
    ),
  );
}

/** Pure: read tempo and mood off the cut itself. */
export function musicBrief(project: Project, beats?: StoryBeat[]): MusicBrief {
  const beat = medianBeatLength(project, beats);
  const duration = Math.round(pictureEnd(project) * 100) / 100;

  // A cut every N seconds sits on a bar at 240/N BPM; keep it in the range
  // where vlog music actually lives.
  const paceBpm = clamp(240 / Math.max(0.8, beat), 80, 140);

  const text = (beats ?? [])
    .map((b) => b.text ?? "")
    .join(" ")
    .toLowerCase();
  let hot = 0;
  let cool = 0;
  for (const w of ENERGY_WORDS) if (text.includes(w)) hot++;
  for (const w of CALM_WORDS) if (text.includes(w)) cool++;
  const bangs = (text.match(/!/g) ?? []).length;
  hot += Math.min(3, bangs / 2);

  // Pace carries half the vote, words the other half.
  const paceEnergy = (paceBpm - 80) / 60; // 0 at 80, 1 at 140
  const wordEnergy = hot + cool === 0 ? 0.5 : hot / (hot + cool);
  const energy = clamp(0.5 * paceEnergy + 0.5 * wordEnergy, 0, 1);

  let mood: Mood;
  if (energy >= 0.7) mood = "energetic";
  else if (energy >= 0.5) mood = "upbeat";
  else if (cool >= 2 && energy < 0.35) mood = "emotional";
  else if (energy < 0.3) mood = "cinematic";
  else mood = "chill";

  const target = Math.round(paceBpm + (mood === "energetic" ? 8 : mood === "chill" || mood === "emotional" ? -8 : 0));
  const bpm = { target, min: Math.max(60, target - 12), max: Math.min(160, target + 12) };

  return {
    mood,
    energy: Math.round(energy * 100) / 100,
    bpm,
    durationSeconds: duration,
    query: `${MOOD_QUERY[mood]} ${target} bpm`,
    rationale:
      `cuts every ${beat.toFixed(1)}s → ~${Math.round(paceBpm)} BPM; ` +
      (hot + cool > 0 ? `${hot} energetic vs ${cool} calm cues in the words` : "no strong mood cues in the words") +
      ` → ${mood}`,
  };
}

/* ------------------------------ library pick ------------------------------ */

/** Distance between a track's BPM and the target, allowing half/double time. */
function bpmDistance(bpm: number, target: number): number {
  return Math.min(Math.abs(bpm - target), Math.abs(bpm * 2 - target), Math.abs(bpm / 2 - target)) / target;
}

/** Pure: the best music track already in the project for this brief, if any. */
/**
 * Does this asset contain speech?
 *
 * "Any ready audio over five seconds" was the whole test for music, so a
 * voice-over, an interview or a piece of room tone with a plausible measured
 * tempo could be chosen as the background bed and mixed UNDER the dialogue it
 * duplicates. Transcribed words are the strongest signal already on the asset:
 * a music track does not come back with sentences.
 *
 * This is a guard, not a classifier. The real fix is an explicit asset role
 * (music / voice / sfx) set at ingest, so selection can require CONFIRMED
 * music rather than infer it.
 */
function hasSpeech(a: AssetMeta): boolean {
  const t = a.transcript as { words?: unknown[]; text?: string } | undefined;
  if (!t) return false;
  if (Array.isArray(t.words) && t.words.length >= 3) return true;
  return typeof t.text === "string" && t.text.trim().split(/\s+/).length >= 3;
}

export function pickLibraryMusic(brief: MusicBrief, assets: AssetMeta[]): MusicPick | null {
  const eligible = (a: AssetMeta): boolean => {
    if (a.kind !== "audio" || a.status !== "ready" || (a.duration ?? 0) <= 5) return false;
    // An explicit role is the truth and ends the guessing: `music` is in,
    // anything else stated is out.
    if (a.audioRole) return a.audioRole === "music";
    // Unknown role: fall back to the guards. Still better than "any long audio".
    return !a.sfxName && !hasSpeech(a);
  };
  // Prefer assets that are DECLARED music over ones that merely survived the
  // heuristics, so a confirmed track always beats a lucky guess.
  const declared = assets.filter((a) => a.audioRole === "music" && eligible(a));
  const tracks = declared.length > 0 ? declared : assets.filter(eligible);
  let best: MusicPick | null = null;
  for (const a of tracks) {
    const bpm = a.beats?.bpm;
    const dur = a.duration ?? 0;
    let score = 0.35;
    const why: string[] = [];
    if (bpm) {
      const d = bpmDistance(bpm, brief.bpm.target);
      score = 1 - clamp(d / 0.35, 0, 1) * 0.7;
      why.push(`${Math.round(bpm)} BPM vs ${brief.bpm.target} wanted`);
    } else {
      why.push("tempo not measured");
    }
    const name = `${a.filename} ${(a.tags ?? []).join(" ")}`.toLowerCase();
    if (name.includes(brief.mood)) {
      score += 0.15;
      why.push(`named ${brief.mood}`);
    }
    if (dur < brief.durationSeconds * 0.8) {
      score -= 0.3;
      why.push(`only ${dur.toFixed(0)}s long`);
    }
    score = clamp(score, 0, 1);
    if (!best || score > best.score) {
      best = { assetId: a.id, filename: a.filename, bpm, score: Math.round(score * 100) / 100, reason: why.join(", ") };
    }
  }
  // The floor exists to stop a weak HEURISTIC match becoming the bed. A track
  // the user has explicitly marked as music is not a guess: the worst case
  // there is a tempo mismatch, not a voice-over mixed under the dialogue. So
  // declared material is held to a lower bar than something we inferred.
  const floor = declared.length > 0 ? 0.2 : 0.45;
  return best && best.score >= floor ? best : null;
}

/* --------------------------------- stock ---------------------------------- */

/** Freesound suggestions for the brief, or null when not configured / failed. */
export async function suggestStockMusic(brief: MusicBrief, perPage = 5): Promise<StockResult[] | null> {
  try {
    const status = await stockStatus();
    if (!status.freesound) return null;
    const res = await Promise.race([
      searchStock({ provider: "freesound", query: brief.query, type: "audio", perPage: perPage * 3 }),
      new Promise<null>((r) => setTimeout(() => r(null), 8000)),
    ]);
    if (!res) return null;
    // Prefer tracks long enough to cover the cut; a 12s loop under 60s of
    // picture is a loop the viewer will hear.
    return res.results
      .filter((r) => (r.duration ?? 0) >= brief.durationSeconds * 0.8)
      .concat(res.results.filter((r) => (r.duration ?? 0) < brief.durationSeconds * 0.8))
      .slice(0, perPage);
  } catch {
    return null;
  }
}

/* ---------------------------------- ops ----------------------------------- */

export interface MusicBedPlan {
  ops: Array<{ op: string; args: Record<string, unknown> }>;
  /** Bed level before ducking (the audio stage lowers it further under speech). */
  volume: number;
}

/** Lay `pick` under the whole picture: low level, short fade in, longer fade out. */
export function planMusicBed(project: Project, pick: MusicPick, asset: AssetMeta | undefined, trackId?: string): MusicBedPlan {
  const end = pictureEnd(project);
  const srcLen = asset?.duration ?? end;
  const length = Math.min(end, srcLen);
  if (length <= 0.5) return { ops: [], volume: 0 };
  const volume = 0.22;
  const item: Record<string, unknown> = {
    type: "audio",
    assetId: pick.assetId,
    start: 0,
    end: round(length),
    trimStart: 0,
    trimEnd: round(length),
    volume,
    fadeIn: 0.6,
    fadeOut: Math.min(2, length / 4),
  };
  return { ops: [{ op: "addItem", args: { item, trackId } }], volume };
}

/** Everything the vlog build needs in one call. */
export async function suggestMusic(
  project: Project,
  assets: AssetMeta[],
  beats?: StoryBeat[],
): Promise<MusicSuggestion> {
  const brief = musicBrief(project, beats);
  const pick = pickLibraryMusic(brief, assets);
  if (pick) return { brief, pick };
  const status = await stockStatus().catch(() => ({ freesound: false }));
  if (!status.freesound) return { brief, note: "no library track fits and Freesound is not configured" };
  const stock = await suggestStockMusic(brief);
  if (!stock) return { brief, note: "no library track fits; stock search failed" };
  return { brief, stock, note: stock.length === 0 ? "no library track fits; stock returned nothing" : undefined };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), hi);
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
