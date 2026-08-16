import { runFfmpeg } from "../media/ffmpeg.js";

/**
 * Edit rhythm: how fast a video cuts and how much its picture moves.
 *
 * The reference report already printed an average shot length, but an average
 * alone is a poor description of pacing — a montage of 0.5s cuts bookended by
 * two 20s talking-head shots averages out to something "moderate" that matches
 * neither half. The median and quartiles describe the actual cutting habit, and
 * motion separates a fast-cut static-camera edit from a fast-cut handheld one.
 *
 * Cut data comes from `sceneCuts`, which analysis already stores, so rhythm
 * costs nothing to compute. Motion needs one extra ffmpeg pass.
 */

export interface Rhythm {
  shotCount: number;
  avgShotLength: number;
  medianShotLength: number;
  /** 25th/75th percentile shot length — the spread the average hides. */
  p25: number;
  p75: number;
  cutsPerMinute: number;
  /**
   * Mean per-frame scene score, 0–1: how much the picture changes frame to
   * frame. Low = locked-off camera, high = handheld/whip-pans/fast motion.
   * Absent when the measuring pass failed.
   */
  motion?: number;
}

/**
 * Derive rhythm from stored scene cuts. Returns null when scene detection has
 * not run — the caller must not conflate "no cuts recorded" with "one long
 * take", which would report confident pacing derived purely from an absence.
 */
export function rhythmFromCuts(
  sceneCuts: number[] | undefined,
  duration: number | undefined,
): Rhythm | null {
  if (!Array.isArray(sceneCuts) || !duration || duration <= 0) return null;

  // Shot lengths are the gaps between successive cuts, plus the head and tail.
  const bounds = [0, ...sceneCuts.filter((t) => t > 0 && t < duration), duration];
  const lengths: number[] = [];
  for (let i = 1; i < bounds.length; i++) {
    const len = bounds[i]! - bounds[i - 1]!;
    if (len > 0.04) lengths.push(len); // ignore sub-frame slivers
  }
  if (lengths.length === 0) return null;

  const sorted = [...lengths].sort((a, b) => a - b);
  return {
    shotCount: lengths.length,
    avgShotLength: round(duration / lengths.length),
    medianShotLength: round(percentile(sorted, 0.5)),
    p25: round(percentile(sorted, 0.25)),
    p75: round(percentile(sorted, 0.75)),
    cutsPerMinute: round((sceneCuts.length / duration) * 60),
  };
}

/** Motion sampling grid — tiny on purpose; this is a statistic, not an image. */
const MOTION_W = 64;
const MOTION_H = 36;
const MOTION_FPS = 4;

/**
 * Mean absolute frame-to-frame difference, 0–1.
 *
 * Measured directly rather than by parsing ffmpeg's `lavfi.scene_score`: that
 * metadata is only emitted by `select` when the expression actually references
 * `scene`, so the obvious `select+metadata=print` incantation yields nothing and
 * fails silently. Decoding a 64×36 grey filmstrip and diffing it here is both
 * simpler and unambiguous — one pass, no log scraping.
 *
 * Returns null when too few frames decoded to compare.
 */
export async function measureMotion(input: string): Promise<number | null> {
  try {
    const { stdout } = await runFfmpeg([
      "-i",
      input,
      "-vf",
      `fps=${MOTION_FPS},scale=${MOTION_W}:${MOTION_H},format=gray`,
      "-f",
      "rawvideo",
      "pipe:1",
    ]);
    const frameBytes = MOTION_W * MOTION_H;
    const frames = Math.floor(stdout.byteLength / frameBytes);
    if (frames < 2) return null;

    let total = 0;
    let comparisons = 0;
    for (let f = 1; f < frames; f++) {
      const prev = f * frameBytes - frameBytes;
      const cur = f * frameBytes;
      let diff = 0;
      for (let i = 0; i < frameBytes; i++) {
        diff += Math.abs(stdout[cur + i]! - stdout[prev + i]!);
      }
      total += diff / frameBytes / 255;
      comparisons++;
    }
    if (comparisons === 0) return null;
    return round(total / comparisons);
  } catch {
    return null;
  }
}

/** Human label for a median shot length, matching the report's vocabulary. */
export function paceLabel(
  medianShotLength: number,
): "very fast" | "fast" | "moderate" | "slow" {
  if (medianShotLength < 1.5) return "very fast";
  if (medianShotLength < 3) return "fast";
  if (medianShotLength < 6) return "moderate";
  return "slow";
}

/** Linear-interpolated percentile of a pre-sorted array. */
function percentile(sorted: number[], q: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
