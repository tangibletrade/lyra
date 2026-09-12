import { rename, rm } from "node:fs/promises";
import { runFfmpeg, probe } from "../media/ffmpeg.js";

/**
 * The programme limiter — the LAST thing that touches an exported file.
 *
 * Remotion mixes audio server-side inside `renderMedia`, and until now nothing
 * ran after it: whatever sum of dialogue + music + SFX the composition produced
 * went straight out, clipping and all. This is deliberately an ffmpeg pass over
 * the finished mp4 and NOT a Web Audio `DynamicsCompressorNode` in the
 * composition, because the composition's Web Audio graph only exists in the
 * PREVIEW — the server-side mix ignores it, so an in-composition compressor
 * would look like it worked while changing nothing about the exported file.
 *
 * Video is stream-copied (`-c:v copy`), so this costs an audio re-encode and a
 * remux, not a re-render.
 *
 * Two things about the filter string are measured, not assumed:
 *
 *  - `level=disabled` is REQUIRED. `alimiter`'s `level` option defaults to
 *    ENABLED, which auto-normalizes the result back up to 0 dBFS — so
 *    `alimiter=limit=0.977` alone is not a limiter at all, it is a normalizer
 *    that lands the programme at exactly 0.0 dBFS. Measured on a real export:
 *    -0.00 dBFS sample / +0.0 dBTP with the default, -0.20 dBFS / -0.1 dBTP
 *    with `level=disabled`.
 *
 *  - `limit=0.891` (-1.0 dBFS), not 0.977 (-0.2 dBFS). `alimiter` bounds the
 *    SAMPLE peak; the true (inter-sample) peak of the same signal sits above
 *    it, and the AAC encode below adds more overshoot on decode. Measured on
 *    the same export: a -0.2 dBFS sample ceiling came back at -0.0 dBTP after
 *    AAC, which fails the -0.2 dBTP contract that
 *    scripts/verify-sound-design.mjs asserts. -1.0 dBFS lands at -0.40 dBTP,
 *    which passes with margin — and -1 dBTP is the usual headroom for lossy
 *    delivery anyway.
 */

/** -1.0 dBFS as a linear amplitude — the limiter's SAMPLE-peak ceiling. */
const LIMIT = "0.891";

export interface MasterBusResult {
  /** False when the pass was skipped (no audio) — NOT an error. */
  applied: boolean;
  /** EBU R128 true peak of the limited file, dBTP (omitted if unmeasured). */
  truePeakDb?: number;
  /** Integrated loudness of the limited file, LUFS (omitted if unmeasured). */
  lufs?: number;
}

/**
 * Limit `inPath` to `outPath`. `outPath` is written whole or not at all — on
 * any ffmpeg failure the partial file is removed and the error propagates, so
 * `inPath` (the unlimited render) is always left intact for the caller to fall
 * back to.
 *
 * Callers MUST treat a throw as non-fatal: a limiter must never fail an export.
 */
export async function applyMasterBus(
  inPath: string,
  outPath: string,
): Promise<MasterBusResult> {
  // No audio stream → alimiter has nothing to work on and ffmpeg would fail on
  // the missing `-c:a` input. Skipping is the correct answer, not an error.
  let hasAudio = true;
  try {
    hasAudio = (await probe(inPath)).hasAudio;
  } catch {
    // Unprobeable but present: let ffmpeg be the judge.
    hasAudio = true;
  }
  if (!hasAudio) return { applied: false };

  try {
    await runFfmpeg([
      "-hide_banner",
      "-nostats",
      "-y",
      "-i",
      inPath,
      "-c:v",
      "copy",
      "-af",
      `alimiter=limit=${LIMIT}:attack=5:release=50:level=disabled`,
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      outPath,
    ]);
  } catch (err) {
    await rm(outPath, { force: true }).catch(() => {});
    throw err;
  }

  const measured = await measureLoudness(outPath);
  return { applied: true, ...measured };
}

/**
 * Convenience wrapper for the export path: limit in place via a sibling temp
 * file, then rename over the original so `outputPathFor(jobId)` stays the
 * contract. A crash before the rename leaves the unlimited render untouched.
 *
 * Never throws — returns `{ applied: false }` and logs on any failure.
 */
export async function applyMasterBusInPlace(
  path: string,
  tempPath: string,
): Promise<MasterBusResult> {
  try {
    const res = await applyMasterBus(path, tempPath);
    if (!res.applied) return res;
    await rename(tempPath, path);
    return res;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[lyra-render] master bus skipped for ${path}:`, err);
    return { applied: false };
  } finally {
    // No-op after a successful rename; cleans up a half-written file otherwise.
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

/**
 * EBU R128 true peak + integrated loudness of a finished file. Audio-only
 * decode (`-vn`), so it is cheap next to the render. Measurement failure is
 * never fatal — the limiting already happened.
 */
export async function measureLoudness(
  path: string,
): Promise<{ truePeakDb?: number; lufs?: number }> {
  try {
    const { stderr } = await runFfmpeg([
      "-hide_banner",
      "-nostats",
      "-i",
      path,
      "-vn",
      "-af",
      "ebur128=peak=true",
      "-f",
      "null",
      "-",
    ]);
    // The Summary block is printed last, so the final match of each is it.
    // Note ebur128 prints "True peak:" as a section HEADER with the number on
    // the following "Peak:" line; the inline form is the fallback.
    const peaks = [
      ...stderr.matchAll(/True peak:[^\S\n]*\n\s*Peak:\s*(-?\d+(?:\.\d+)?|-?inf)/gi),
    ];
    const trues = [...stderr.matchAll(/True peak:\s*(-?\d+(?:\.\d+)?|-?inf)/gi)];
    const louds = [...stderr.matchAll(/\bI:\s*(-?\d+(?:\.\d+)?|-?inf)\s*LUFS/gi)];
    const pick = (m: RegExpMatchArray[] | undefined): number | undefined => {
      if (!m || m.length === 0) return undefined;
      const raw = (m[m.length - 1]![1] ?? "").toLowerCase();
      if (raw === "-inf" || raw === "inf") return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };
    return {
      truePeakDb: pick(trues.length ? trues : peaks),
      lufs: pick(louds),
    };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[lyra-render] loudness measurement failed for ${path}:`, err);
    return {};
  }
}
