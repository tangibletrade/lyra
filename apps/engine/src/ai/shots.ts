import { runFfmpeg } from "../media/ffmpeg.js";
import { scoreEmbeddingTags } from "./vision.js";
import { visionThresholds } from "./pipelines.js";

/**
 * Per-shot analysis records (item: "make a shot the unit of comparison").
 *
 * Every reference-matching signal up to this point collapses to one number
 * per ASSET: `asset.tags` keeps best-similarity-per-tag across every sampled
 * frame, `asset.motion` averages the whole file, `asset.palette` merges 8
 * frames into one triple. That is enough to say "this clip is fast-paced and
 * warm-toned" but never "shot 4 of this clip is a fast wide pan" — and
 * reference-matching needs exactly that: "reference shot 4 is a fast wide pan
 * — find the user's shot most like it".
 *
 * `asset.sceneCuts` already gives shot boundaries and `asset.clipFrames`
 * already gives per-timestamp embeddings sampled at scene midpoints
 * (ai/scenes.ts `pickFrameTimestamps`) — this module is the join: one record
 * per scene span, motion measured over that span alone, and a shot-size tag
 * read off the nearest sampled frame's embedding.
 */

export interface Shot {
  /** Span start/end, seconds (scene-cut boundaries, or [0, duration] for a
   * single-take clip with no detected cuts). */
  start: number;
  end: number;
  /** Mean per-frame scene score (0–1) measured over THIS span only — see
   * ai/rhythm.ts measureMotion, whose whole-file grid/statistic this mirrors.
   * Null when too few frames decoded to compare (very short span). */
  motion: number | null;
  /** Shot-size label(s) from vocab.ts's "shot" category (e.g. "wide shot",
   * "close-up"), read off the nearest sampled frame. Always at least one
   * entry when a clip frame was available for this span. */
  tags: string[];
  /** Index into asset.clipFrames of the frame this shot's tags/embedding came
   * from, or -1 when no clip frame was available (vision stage skipped/failed). */
  clipFrame: number;
}

// Same tiny sampling grid as ai/rhythm.ts's measureMotion — this is a
// statistic, not an image, and re-using the grid keeps per-shot motion values
// comparable to the whole-file figure that already exists on the asset.
// (rhythm.ts does not expose a span-limited variant, so this mirrors it rather
// than importing it — a shot span needs `-ss`/`-t` clamped to the file.)
const MOTION_W = 64;
const MOTION_H = 36;
const MOTION_FPS = 4;

/**
 * Mean absolute frame-to-frame difference, 0–1, measured ONLY within
 * [start, end). Returns null when the span is too short to decode ≥2 sample
 * frames (e.g. a sub-second shot) or ffmpeg fails on this range.
 */
async function measureSpanMotion(
  input: string,
  start: number,
  end: number,
): Promise<number | null> {
  const span = end - start;
  if (span <= 0.05) return null;
  try {
    const { stdout } = await runFfmpeg([
      "-ss",
      String(Math.max(0, start)),
      "-i",
      input,
      "-t",
      String(span),
      "-vf",
      `fps=${MOTION_FPS},scale=${MOTION_W}:${MOTION_H},format=gray`,
      "-f",
      "rawvideo",
      "pipe:1",
    ]);
    const frameBytes = MOTION_W * MOTION_H;
    const frameCount = Math.floor(stdout.byteLength / frameBytes);
    if (frameCount < 2) return null;

    let total = 0;
    let comparisons = 0;
    for (let f = 1; f < frameCount; f++) {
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
    return round3(total / comparisons);
  } catch {
    return null;
  }
}

/** Index of the clipFrames entry closest in time to `t` (-1 if none exist). */
function nearestClipFrame(
  clipFrames: Array<{ t: number }>,
  t: number,
): number {
  if (clipFrames.length === 0) return -1;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < clipFrames.length; i++) {
    const dist = Math.abs(clipFrames[i]!.t - t);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best;
}

/**
 * Build one shot record per scene span from stored scene cuts + clip frames.
 *
 * `clipFrames` is whatever the vision stage already persisted on the asset —
 * this does not re-embed anything, so it works identically whether vision ran
 * in this same analysis pass or was carried over from an earlier run (the
 * re-entrancy case: the vision stage skips, but shots still needs to join
 * against its output).
 */
export async function buildShots(
  input: string,
  sceneCuts: number[] | undefined,
  duration: number | undefined,
  clipFrames: Array<{ t: number; embedding: number[] }> | undefined,
): Promise<Shot[]> {
  const dur = duration && duration > 0 ? duration : 0;
  const cuts = Array.isArray(sceneCuts) ? sceneCuts : [];
  const frames = clipFrames ?? [];

  // Scene boundaries: [0, cut1, cut2, ..., duration] — identical bounds logic
  // to ai/scenes.ts pickFrameTimestamps, so shot spans line up with how frames
  // were sampled in the first place.
  const bounds = [0, ...cuts.filter((c) => c > 0 && c < dur), dur].sort(
    (a, b) => a - b,
  );
  const spans: Array<[number, number]> = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const a = bounds[i]!;
    const b = bounds[i + 1]!;
    if (b - a > 0.04) spans.push([a, b]); // ignore sub-frame slivers
  }
  // No usable cuts (a single-take clip, or scene detection found nothing) —
  // the whole clip is one shot, not zero.
  if (spans.length === 0) spans.push([0, dur]);

  const { tagFloor } = visionThresholds();
  const shots: Shot[] = [];
  for (const [start, end] of spans) {
    const motion = await measureSpanMotion(input, start, end);
    const mid = (start + end) / 2;
    const clipFrame = nearestClipFrame(frames, mid);
    let tags: string[] = [];
    if (clipFrame >= 0) {
      const scored = await scoreEmbeddingTags(frames[clipFrame]!.embedding, "shot");
      tags = scored.filter((s) => s.score >= tagFloor).map((s) => s.tag);
      // Guarantee at least one shot-size label: a shot is always SOME size,
      // even when nothing clears the (deliberately conservative) tag floor.
      if (tags.length === 0 && scored.length > 0) tags = [scored[0]!.tag];
    }
    shots.push({ start: round3(start), end: round3(end), motion, tags, clipFrame });
  }
  return shots;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
