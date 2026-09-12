import { runFfmpeg } from "../media/ffmpeg.js";

/**
 * Scene-cut detection (Wave 3b) via ffmpeg's `select='gt(scene,THRESHOLD)'`
 * + `showinfo`, parsing `pts_time` from the showinfo log lines. Returns a
 * sorted list of cut timestamps (seconds). ffmpeg writes showinfo to stderr.
 */

const SCENE_THRESHOLD = 0.3;

/** Detect scene-cut timestamps in a video. Returns [] on failure. */
export async function detectSceneCuts(inputPath: string): Promise<number[]> {
  // Null muxer: we only want the showinfo side-data, not an output file.
  const { stderr } = await runFfmpeg([
    "-i",
    inputPath,
    "-filter:v",
    // Score scene change on a 320px-wide copy: the metric is a normalized frame
    // difference, so the result is the same to within noise, and decoding 4K
    // phone footage at full size was the slowest pass in analysis.
    `scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',showinfo`,
    "-f",
    "null",
    "-",
  ]);

  const cuts: number[] = [];
  // showinfo lines look like: [Parsed_showinfo_1 @ ...] n:0 pts:... pts_time:2.5 ...
  const re = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stderr)) !== null) {
    const t = Number(m[1]);
    if (Number.isFinite(t)) cuts.push(round(t));
  }
  // Dedup + sort.
  return Array.from(new Set(cuts)).sort((a, b) => a - b);
}

/**
 * Choose up to `max` frame timestamps to sample for tagging: one per scene
 * (midpoint of each scene span), always including an early frame. If there are
 * no detected cuts, sample evenly across the duration.
 */
export function pickFrameTimestamps(
  sceneCuts: number[],
  duration: number,
  max = 20,
): number[] {
  const dur = duration > 0 ? duration : 0;
  const realCuts = sceneCuts.filter((c) => c > 0 && c < dur);
  const mids: number[] = [];
  if (realCuts.length === 0) {
    // No detected cuts — the [0, duration] bounds array below would produce
    // exactly one midpoint no matter how long the clip is, so branch here
    // instead of relying on mids.length to detect "no usable scenes".
    const n = Math.min(max, Math.max(1, Math.round(dur / 2) || 1));
    for (let i = 0; i < n; i++) mids.push(round(((i + 0.5) / n) * dur));
  } else {
    // Scene boundaries: [0, cut1, cut2, ..., duration].
    const bounds = [0, ...realCuts, dur].sort((a, b) => a - b);
    for (let i = 0; i < bounds.length - 1; i++) {
      const a = bounds[i]!;
      const b = bounds[i + 1]!;
      if (b - a > 0.05) mids.push(round((a + b) / 2));
    }
  }
  if (mids.length <= max) return mids;
  // Downsample evenly to `max`.
  const out: number[] = [];
  for (let i = 0; i < max; i++) {
    out.push(mids[Math.floor((i / max) * mids.length)]!);
  }
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
