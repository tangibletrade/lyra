import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFfmpeg } from "../media/ffmpeg.js";
import { segment as sam2Segment, type Sam2Prompt, type Sam2Point } from "./sam2.js";
import { pointInPolygon } from "./mask-contour.js";
import { resampleContour, contourCentroid, type ContourPoint } from "./contour-resample.js";

/**
 * Per-frame subject tracker over SAM2 (SAM2-SPEC.md), producing a fixed-length
 * `pointTrack` for `Mask.pointTrack` (packages/timeline/src/schema.ts).
 *
 * HONEST LIMIT, stated here and in the `trackMask` tool description: this is
 * NOT SAM2 video propagation. Only `vision_encoder.onnx` and
 * `prompt_encoder_mask_decoder.onnx` exist under
 * `data/models/onnx-community/sam2-hiera-tiny/onnx` — the memory encoder and
 * memory-attention graphs that make SAM2 a video tracker are not on disk.
 * This is per-frame re-prompting with a propagated seed: frame k+1's prompt
 * point is the area centroid of frame k's contour (falling back to a
 * vertex-adjacent interior point when the centroid lands outside a concave
 * silhouette, per `mask-contour.ts#pointInPolygon`).
 *
 * Cost is inherent: the vision encoder runs once per sampled frame; embeddings
 * are per-frame and cannot be reused. Bounded by `samplesPerSec` (default 2)
 * and `maxSamples` (default 30, hard cap 60). All sample frames are extracted
 * in ONE ffmpeg call via `-vf fps=`, not one seek per frame.
 *
 * A failed segmentation on a middle frame is SKIPPED, not fatal — the caller
 * ends up with a sparser `pointTrack`, which `interpolateMaskPoints` bridges
 * by holding/lerping across the gap.
 *
 * PLAUSIBILITY GUARD: naive centroid propagation has a compounding failure
 * mode — if frame k's re-segmentation jumps onto a wrong region (a nearby
 * lookalike subject, or empty background the decoder was still confident
 * about), its centroid becomes frame k+1's seed, and the error compounds
 * for the rest of the window instead of ever recovering. We guard against
 * this the same way a failed decode is handled: comparing each accepted
 * segmentation's area fraction against the last ACCEPTED one (not simply the
 * previous attempt) and treating an implausible jump (>3.5x growth/shrink)
 * as a skip — the seed for the next frame stays the last known-good point
 * instead of the bad one, so a transient miss doesn't poison every frame
 * after it. This does not fix tracking through real occlusion/fast motion
 * (still an honest limit); it only stops one bad frame from cascading.
 */

export const HARD_CAP_SAMPLES = 60;
export const DEFAULT_SAMPLES_PER_SEC = 2;
export const DEFAULT_MAX_SAMPLES = 30;
export const DEFAULT_POINT_COUNT = 64;

export interface TrackMaskParams {
  /** Path to the source media file on disk. */
  srcPath: string;
  /** Seconds into the SOURCE file where the tracking window begins. */
  sourceStart: number;
  /** Item-local seconds (same timebase as Keyframe.time) corresponding to `sourceStart`. */
  itemLocalStart: number;
  /** Length of the tracking window, in seconds. */
  durationSec: number;
  /** Prompt used to seed the FIRST sampled frame only; later frames are re-seeded from tracking. */
  initialPrompt: Sam2Prompt;
  samplesPerSec?: number;
  maxSamples?: number;
  pointCount?: number;
  threshold?: number;
  /** Contour point budget BEFORE fixed-length resampling (SAM2's own simplification). Default 100. */
  maxContourPoints?: number;
}

export interface TrackedSample {
  /** Item-local seconds. */
  time: number;
  points: ContourPoint[];
}

export interface TrackMaskResult {
  samples: TrackedSample[];
  attempted: number;
  failed: number;
  pointCount: number;
}

/** Nearest contour vertex to `centroid`, pulled halfway toward it — a simple interior fallback for a concave silhouette whose area centroid falls outside it. */
function nearestInteriorFallback(centroid: ContourPoint, contour: ContourPoint[]): ContourPoint {
  let best = contour[0]!;
  let bestDist = Infinity;
  for (const v of contour) {
    const d = Math.hypot(v.x - centroid.x, v.y - centroid.y);
    if (d < bestDist) {
      bestDist = d;
      best = v;
    }
  }
  return { x: (best.x + centroid.x) / 2, y: (best.y + centroid.y) / 2 };
}

/**
 * Run the per-frame tracker over `[sourceStart, sourceStart + durationSec)`.
 * Extracts all sample frames in one ffmpeg call, then walks them in order,
 * re-segmenting each with a prompt point propagated from the previous
 * frame's contour centroid.
 */
export async function trackMask(params: TrackMaskParams): Promise<TrackMaskResult> {
  const samplesPerSec = Math.max(0.1, params.samplesPerSec ?? DEFAULT_SAMPLES_PER_SEC);
  const pointCount = Math.max(3, params.pointCount ?? DEFAULT_POINT_COUNT);
  const maxContourPoints = params.maxContourPoints ?? 100;
  const threshold = params.threshold ?? 0.5;
  const maxSamples = Math.min(
    HARD_CAP_SAMPLES,
    Math.max(1, Math.round(params.maxSamples ?? DEFAULT_MAX_SAMPLES)),
  );

  const fps = samplesPerSec;
  const wantedFrames = Math.max(2, Math.floor(params.durationSec * fps));
  const frameCount = Math.min(maxSamples, wantedFrames);

  const tmpDir = await mkdtemp(join(tmpdir(), "lyra-trackmask-"));
  try {
    await runFfmpeg([
      "-ss",
      params.sourceStart.toFixed(3),
      "-i",
      params.srcPath,
      "-t",
      (params.durationSec + 1 / fps).toFixed(3),
      "-vf",
      `fps=${fps}`,
      "-frames:v",
      String(frameCount),
      join(tmpDir, "f_%04d.png"),
    ]);

    const files = (await readdir(tmpDir)).filter((f) => f.endsWith(".png")).sort();

    const samples: TrackedSample[] = [];
    let seedPrompt: Sam2Prompt = params.initialPrompt;
    let lastGoodArea: number | undefined;
    let attempted = 0;
    let failed = 0;

    // Implausible-jump guard (see header comment): an accepted area more than
    // this factor larger/smaller than the last ACCEPTED area is treated as a
    // skip, so a single bad re-segmentation can't drag the seed (and every
    // frame after it) off the real subject.
    const MAX_AREA_JUMP = 3.5;

    for (let i = 0; i < files.length; i++) {
      attempted++;
      const framePath = join(tmpDir, files[i]!);
      const itemLocalTime = params.itemLocalStart + i / fps;
      try {
        const seg = await sam2Segment(framePath, seedPrompt, {
          threshold,
          maxPoints: maxContourPoints,
        });
        if (!seg || seg.points.length < 3) {
          failed++;
          continue;
        }
        if (lastGoodArea !== undefined && lastGoodArea > 0) {
          const ratio = seg.areaFraction / lastGoodArea;
          if (ratio > MAX_AREA_JUMP || ratio < 1 / MAX_AREA_JUMP) {
            // Implausible jump — skip this sample WITHOUT updating the seed,
            // so the next frame is retried from the last known-good point
            // rather than compounding the error forward.
            failed++;
            continue;
          }
        }
        const resampled = resampleContour(seg.points, pointCount);
        if (!resampled) {
          failed++;
          continue;
        }
        samples.push({ time: itemLocalTime, points: resampled });
        lastGoodArea = seg.areaFraction;

        // Propagate the seed: next frame's prompt point is this frame's area
        // centroid, falling back to a vertex-adjacent interior point when the
        // centroid falls outside a concave silhouette.
        const centroid = contourCentroid(seg.points);
        const seedPoint: Sam2Point = pointInPolygon(centroid, seg.points)
          ? centroid
          : nearestInteriorFallback(centroid, seg.points);
        seedPrompt = { kind: "point", point: seedPoint, label: 1 };
      } catch {
        // Skip this sample and continue — a time gap is fine, the
        // interpolator bridges it. Aborting mid-run is the worst outcome.
        failed++;
      }
    }

    return { samples, attempted, failed, pointCount };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
