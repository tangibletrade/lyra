import { resolve } from "node:path";
import { MEDIA_DIR } from "../paths.js";
import { runFfmpeg } from "../media/ffmpeg.js";
import { cosine } from "./pipelines.js";
import { rhythmFromCuts } from "./rhythm.js";
import type { AssetMeta } from "../db/repo.js";

/**
 * Moves profile: read the specific EDITING TRICKS off a reference video's
 * existing analysis (scene cuts, per-shot CLIP embeddings, beats) plus one
 * cheap ffmpeg freeze-frame pass, instead of only the aggregate pacing figures
 * `ai/rhythm.ts` reports. "I saw a cool edit on Instagram" usually means one or
 * two specific moves — a jump-cut cadence, cuts landing on the beat, a freeze
 * for a punchline — not just "fast". This is the join that names them, and
 * (via `suggest.punchIns`) turns the read into settings the vlog builder can
 * actually apply (`ai/../meme/punch-ins.ts`).
 */

export interface FreezeSpan {
  start: number;
  end: number;
}

export interface MovesProfile {
  durationSeconds?: number;
  shotCount: number;
  medianShotSeconds?: number;
  cutsPerMinute?: number;
  /** Adjacent shots whose framing content is near-identical — a jump cut. */
  jumpCuts: number;
  jumpCutsPerMinute: number;
  /** Fraction of scene cuts within 0.08s of a beat. Undefined with no beats. */
  cutsOnBeatFraction?: number;
  /** cutsOnBeatFraction >= 0.6 with >= 4 cuts. */
  beatSynced: boolean;
  freezes: FreezeSpan[];
  freezesPerMinute: number;
  energy: "static" | "gentle" | "energetic" | "unknown";
  /** Human summary, one sentence each. Only lines with evidence. */
  lines: string[];
  suggest: {
    punchIns?: { cadence: number; intensity: 0 | 1 | 2 | 3; maxPerMinute: number };
    freezes: number;
  };
}

/** How close a cut has to land to a beat to count as "on the beat". */
const BEAT_TOLERANCE = 0.08;
/** Cosine similarity above which two adjacent shots read as a jump cut. */
const JUMP_CUT_SIMILARITY = 0.92;

/**
 * Parse ffmpeg's freezedetect log into freeze spans. Pure, so it is testable
 * without ffmpeg — mirrors `ai/speech-regions.ts`'s `parseSilences`. Lines
 * look like:
 *   [freezedetect @ 0x...] lavfi.freezedetect.freeze_start: 2.000000
 *   [freezedetect @ 0x...] lavfi.freezedetect.freeze_end: 3.020000
 * A freeze_start left open at EOF (no matching freeze_end) would close at
 * +Infinity, which is not a real span, so it is dropped rather than emitted.
 */
export function parseFreezes(stderr: string): FreezeSpan[] {
  const out: FreezeSpan[] = [];
  let open: number | null = null;
  for (const line of stderr.split("\n")) {
    const s = /freeze_start:\s*(-?[\d.]+)/.exec(line);
    if (s) {
      open = Math.max(0, Number(s[1]));
      continue;
    }
    const e = /freeze_end:\s*(-?[\d.]+)/.exec(line);
    if (e && open != null) {
      const end = Number(e[1]);
      if (Number.isFinite(end) && end > open) out.push({ start: open, end });
      open = null;
    }
  }
  return out;
}

/**
 * Detect held/freeze frames with one cheap ffmpeg pass (downscaled, no audio
 * decode). Never throws — a detector failure is only a missed trick, not a
 * reason to fail the whole moves profile.
 */
export async function detectFreezes(
  inputPath: string,
  opts: { minSeconds?: number; noise?: number } = {},
): Promise<FreezeSpan[]> {
  const minSeconds = opts.minSeconds ?? 0.3;
  const noise = opts.noise ?? 0.003;
  try {
    const { stderr } = await runFfmpeg([
      "-i",
      inputPath,
      "-vf",
      `scale=160:-2,freezedetect=n=${noise}:d=${minSeconds}`,
      "-an",
      "-f",
      "null",
      "-",
    ]);
    return parseFreezes(stderr);
  } catch {
    return [];
  }
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Derive the moves profile from an asset's stored analysis plus (optionally)
 * a freeze-frame pass. Pure — everything here is a function of data already
 * on the asset, save for `freezes` which the caller measures separately
 * (`referenceMoves` below; `buildReferenceReport` omits it to stay pure).
 */
export function profileMoves(
  asset: Pick<AssetMeta, "duration" | "sceneCuts" | "clipFrames" | "shots" | "beats" | "motion">,
  freezes: FreezeSpan[] = [],
): MovesProfile {
  const duration = asset.duration;
  const cuts = Array.isArray(asset.sceneCuts) ? asset.sceneCuts : undefined;
  const shots = asset.shots ?? [];
  const frames = asset.clipFrames ?? [];

  const rhythm = rhythmFromCuts(cuts, duration);
  const shotCount = cuts ? cuts.length + 1 : 0;

  // Jump cuts: consecutive shots whose nearest-sampled-frame embeddings are
  // near-identical — the framing barely changed even though the cut did.
  let jumpCuts = 0;
  for (let i = 0; i + 1 < shots.length; i++) {
    const a = shots[i]!;
    const b = shots[i + 1]!;
    if (a.clipFrame < 0 || b.clipFrame < 0) continue;
    const ea = frames[a.clipFrame]?.embedding;
    const eb = frames[b.clipFrame]?.embedding;
    if (!ea || !eb) continue;
    if (cosine(ea, eb) >= JUMP_CUT_SIMILARITY) jumpCuts++;
  }
  const jumpCutsPerMinute = duration && duration > 0 ? round((jumpCuts / duration) * 60) : 0;

  // Cuts on the beat: fraction of scene cuts within tolerance of any beat.
  let cutsOnBeatFraction: number | undefined;
  const beatTimes = asset.beats?.beats;
  if (cuts && cuts.length > 0 && Array.isArray(beatTimes) && beatTimes.length > 0) {
    let onBeat = 0;
    for (const c of cuts) {
      if (beatTimes.some((b) => Math.abs(c - b) <= BEAT_TOLERANCE)) onBeat++;
    }
    cutsOnBeatFraction = round(onBeat / cuts.length);
  }
  const beatSynced = cutsOnBeatFraction != null && cutsOnBeatFraction >= 0.6 && (cuts?.length ?? 0) >= 4;

  const freezesPerMinute = duration && duration > 0 ? round((freezes.length / duration) * 60) : 0;

  let energy: MovesProfile["energy"] = "unknown";
  if (asset.motion != null) {
    energy = asset.motion < 0.02 ? "static" : asset.motion < 0.06 ? "gentle" : "energetic";
  }

  const lines: string[] = [];
  if (cuts) {
    if (rhythm) {
      lines.push(
        `Shots: ${rhythm.shotCount} (median ${rhythm.medianShotLength}s, ${rhythm.cutsPerMinute} cuts/min).`,
      );
    } else {
      lines.push(`Shots: ${shotCount}.`);
    }
  }
  if (jumpCuts > 0) {
    const cadence =
      jumpCutsPerMinute >= 8
        ? "punchy talking-head cadence"
        : jumpCutsPerMinute >= 3
          ? "moderate jump-cut cadence"
          : "occasional jump cuts";
    lines.push(`Jump cuts: ${jumpCuts} (${jumpCutsPerMinute} per minute), ${cadence}.`);
  }
  if (cutsOnBeatFraction != null) {
    lines.push(`Cuts land on the beat (${Math.round(cutsOnBeatFraction * 100)}%).`);
  }
  if (freezes.length > 0) {
    const interval = freezesPerMinute > 0 ? Math.round(60 / freezesPerMinute) : undefined;
    lines.push(`Freeze frames: ${freezes.length}${interval ? ` (one every ${interval}s)` : ""}.`);
  }
  if (energy !== "unknown") {
    const label = energy === "static" ? "static camera" : energy === "gentle" ? "gentle movement" : "energetic camera";
    lines.push(`Energy: ${label}.`);
  }

  const suggest: MovesProfile["suggest"] = {
    freezes: Math.min(3, Math.round(freezesPerMinute)),
  };
  if (jumpCutsPerMinute > 0) {
    const cadence = Math.round(clamp(60 / jumpCutsPerMinute, 1.2, 6) * 10) / 10;
    const intensity: 0 | 1 | 2 | 3 = jumpCutsPerMinute >= 12 ? 3 : jumpCutsPerMinute >= 6 ? 2 : 1;
    const maxPerMinute = clamp(Math.round(jumpCutsPerMinute * 1.25), 4, 40);
    suggest.punchIns = { cadence, intensity, maxPerMinute };
  }

  return {
    durationSeconds: duration,
    shotCount,
    medianShotSeconds: rhythm?.medianShotLength,
    cutsPerMinute: rhythm?.cutsPerMinute,
    jumpCuts,
    jumpCutsPerMinute,
    cutsOnBeatFraction,
    beatSynced,
    freezes,
    freezesPerMinute,
    energy,
    lines,
    suggest,
  };
}

/** Map an asset URL (`/media/{p}/{a}/file.ext`) to a real disk path. */
function pathForMediaUrl(url: string | undefined): string | null {
  if (!url) return null;
  const prefix = "/media/";
  if (!url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

// Freeze detection is a real ffmpeg pass over the whole file — cache it
// per (asset id, duration) so repeated report/panel/build calls in one
// process don't re-run it. Keyed on duration too, so a re-analyzed/replaced
// asset (same id, new file) doesn't serve a stale result.
const freezeCache = new Map<string, Promise<FreezeSpan[]>>();

/**
 * Full moves profile for a reference asset, including a live freeze-frame
 * detection pass (run against the proxy when there is one, else the
 * original). Never throws — a detector failure just yields no freezes.
 */
export async function referenceMoves(asset: AssetMeta): Promise<MovesProfile> {
  const key = `${asset.id}:${asset.duration ?? 0}`;
  let cached = freezeCache.get(key);
  if (!cached) {
    const path = pathForMediaUrl(asset.proxyUrl) ?? pathForMediaUrl(asset.originalUrl);
    cached = path ? detectFreezes(path) : Promise.resolve([]);
    freezeCache.set(key, cached);
  }
  let freezes: FreezeSpan[];
  try {
    freezes = await cached;
  } catch {
    freezes = [];
  }
  return profileMoves(asset, freezes);
}
