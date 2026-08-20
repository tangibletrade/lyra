import { execFile } from "node:child_process";
import { FFPROBE_PATH, runFfmpeg } from "./ffmpeg.js";

/**
 * Keyframe-gap probing and the render-safe mezzanine.
 *
 * WHAT THIS IS FOR — and, just as importantly, what it is not.
 *
 * Remotion's OffthreadVideo seeks to an arbitrary timestamp for every frame it
 * composites. A seek can only land on a keyframe and then decode forward, so
 * the cost and the accuracy of a seek are both set by how far apart the source's
 * keyframes are. Phone footage is the bad case: HEVC off an Android or iPhone
 * commonly carries a keyframe every 3-4 seconds, because the encoder is
 * optimising for file size on a device, not for random access.
 *
 * Measured on real footage from this project: an HEVC source had 4 keyframes
 * across 404 frames — a ~3.4s gap — where a re-encode at `-g 30` had 14, a ~1.0s
 * gap. Same resolution, same frame count.
 *
 * HISTORICAL NOTE, because it matters for how much you should trust this:
 * a version of this was built once before and REVERTED. It was built on the
 * theory that sparse keyframes were causing `No frame found at position` export
 * failures. They were not. That bug was memory — Remotion sizes its
 * decoded-frame cache against INSTALLED rather than free RAM, and the machine
 * had 0.78 GB free of 31.7 GB — and it is fixed elsewhere, in
 * render/queue.ts's `offthreadCacheBytes()` and `preflightMemory()`. Do not
 * touch those; they are the actual fix.
 *
 * So this is a SEEK ACCURACY improvement and nothing more. It is worth having
 * on its own terms, but the previous attempt cost a full-resolution second copy
 * of every asset on disk for a benefit it could not demonstrate, which is why
 * it was reverted rather than kept. This version only builds the copy for
 * sources that actually probe sparse, which is the difference.
 */

/** Sample window for the probe. A sparse encoder is sparse from the start. */
const DEFAULT_SAMPLE_SECONDS = 30;

/** Gap thresholds beyond which seeking is meaningfully degraded. */
const MAX_GAP_TRIGGER = 2.0;
const MEAN_GAP_TRIGGER = 1.5;

export interface KeyframeStats {
  /** Keyframes seen in the sampled window. */
  count: number;
  /** Mean seconds between consecutive keyframes. 0 when fewer than 2 were seen. */
  meanGap: number;
  /** Largest gap seen, in seconds. This is what a worst-case seek pays. */
  maxGap: number;
  /** How much of the file was actually sampled. */
  probedSeconds: number;
}

function execFileAsync(cmd: string, args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) rej(err);
      else res(stdout);
    });
  });
}

/**
 * Measure keyframe spacing over the first `sampleSeconds` of a video.
 *
 * Reads packet flags rather than frame data — `-show_entries packet=...` with
 * `-read_intervals` is cheap because ffprobe never decodes. A packet flagged
 * `K` is a keyframe.
 */
export async function probeKeyframeGap(
  input: string,
  sampleSeconds: number = DEFAULT_SAMPLE_SECONDS,
): Promise<KeyframeStats> {
  const stdout = await execFileAsync(FFPROBE_PATH, [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "packet=pts_time,flags",
    "-read_intervals",
    `%+${sampleSeconds}`,
    "-of",
    "csv=print_section=0",
    input,
  ]);

  const times: number[] = [];
  let lastPts = 0;
  for (const line of stdout.split("\n")) {
    const row = line.trim();
    if (!row) continue;
    // "pts_time,flags" — flags look like "K__" for a keyframe.
    const [ptsRaw, flags = ""] = row.split(",");
    const pts = Number(ptsRaw);
    if (!Number.isFinite(pts)) continue;
    if (pts > lastPts) lastPts = pts;
    if (flags.includes("K")) times.push(pts);
  }

  times.sort((a, b) => a - b);
  if (times.length < 2) {
    // One keyframe (or none) in the window is as sparse as it gets: the whole
    // sampled span is a single gap.
    return {
      count: times.length,
      meanGap: lastPts,
      maxGap: lastPts,
      probedSeconds: lastPts,
    };
  }

  let maxGap = 0;
  let total = 0;
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!;
    total += gap;
    if (gap > maxGap) maxGap = gap;
  }
  // A trailing partial gap between the last keyframe and the end of the window
  // counts too — otherwise a file with two keyframes at 0s and 0.5s inside a
  // 30s window looks dense.
  const tail = lastPts - times[times.length - 1]!;
  if (tail > maxGap) maxGap = tail;

  return {
    count: times.length,
    meanGap: total / (times.length - 1),
    maxGap,
    probedSeconds: lastPts,
  };
}

/**
 * Is this source sparse enough that per-frame seeking is degraded?
 *
 * Deliberately conservative: most footage answers no, and every yes costs a
 * full-resolution copy on disk.
 */
export function needsMezzanine(stats: KeyframeStats): boolean {
  if (stats.probedSeconds <= 0) return false;
  return stats.maxGap > MAX_GAP_TRIGGER || stats.meanGap > MEAN_GAP_TRIGGER;
}

/**
 * Build the render-safe intermediate: same resolution as the source, H.264,
 * constant frame rate, a keyframe every second.
 *
 * FULL RESOLUTION IS THE POINT. render/input-props.ts promises that exports are
 * never silently capped — that is why `preferProxy` is opt-in and the renderer
 * reads originals. The mezzanine can substitute for the original only because
 * it is not a downgrade in resolution; it trades file size for seekability.
 *
 * `-sc_threshold 0` stops the encoder inserting its own scene-change keyframes,
 * so the spacing is exactly `-g`; `-vsync cfr` pins the output to a constant
 * frame rate so a frame index maps linearly to a timestamp.
 *
 * Deliberately NO `-r`. Forcing an output rate RESAMPLES: a 25fps source told
 * to be 30fps has frames duplicated (measured: 1961 frames became 2353). The
 * point here is seekability, not retiming, so the source's own rate is kept and
 * `-g` is derived from it — a slightly-off `fps` argument then just means
 * keyframes land a little either side of one second, which is harmless.
 */
export async function buildMezzanine(
  input: string,
  outPath: string,
  hasAudio: boolean,
  fps: number,
): Promise<void> {
  const rate = Number.isFinite(fps) && fps > 0 ? Math.round(fps) : 30;
  const args = [
    "-y",
    "-i",
    input,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-g",
    String(rate),
    "-keyint_min",
    String(rate),
    "-sc_threshold",
    "0",
    "-vsync",
    "cfr",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
  ];
  if (hasAudio) args.push("-c:a", "aac", "-b:a", "192k");
  else args.push("-an");
  args.push(outPath);
  await runFfmpeg(args);
}
