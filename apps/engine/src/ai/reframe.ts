import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { runFfmpeg, probe } from "../media/ffmpeg.js";
import { getTransformers, clipEmbedImage, clipEmbedTexts, cosine } from "./pipelines.js";
import { loadProject } from "../mcp/helpers.js";
import { listAssets } from "../db/repo.js";
import { applyOps, type OpSpec, type MutationSource } from "../services/apply-ops.js";
import { createCheckpoint } from "../services/checkpoints.js";
import { applyOp } from "../ops-registry.js";
import type { NormBox, Project } from "@lyra/timeline";
import { MEDIA_DIR } from "../paths.js";

/**
 * Auto-reframe (Wave 13R): retarget a 16:9 (or any) source onto a different
 * aspect (e.g. vertical 1080x1920) while keeping the SUBJECT in frame.
 *
 * Pipeline per video item:
 *   1. sample frames at 3fps from the proxy, scaled to 480w (cheap detection),
 *   2. detect the subject box per frame (transformers.js object detection —
 *      DETR/YOLOS, person class prioritized; falls back to CLIP-saliency probes
 *      or frame-center when the detector is unavailable),
 *   3. EMA-smooth the subject center with shot-change resets at sceneCuts and a
 *      pan-speed clamp,
 *   4. convert the smoothed centers into transform keyframes (transform.x, and
 *      transform.y when the source is taller than the target) that pan a
 *      cover-scaled crop so the subject stays centered on the target canvas.
 *
 * TRANSFORM GEOMETRY — matched to packages/compositions/src/render-item.tsx and
 * VideoItemView.tsx:
 *   The item box is the FULL target canvas (W×H) at left:0/top:0; the <video>
 *   fills it with `objectFit: contain` (centered), then the box is CSS
 *   `translate(x,y) scale(s)` about its center. So at scale 1 the video is
 *   letterboxed to `contain`; we compute a COVER scale `s` and pan via x/y.
 *
 *     fitScale = min(W/sw, H/sh)          // contain fit at scale 1
 *     dispW0 = sw*fitScale, dispH0 = sh*fitScale
 *     s = max(W/dispW0, H/dispH0)         // scale needed to COVER the canvas
 *     dispW = dispW0*s, dispH = dispH0*s  // displayed video size after scale
 *
 *   A subject at normalized position (u,v) in [0,1]^2 of the source frame sits
 *   (pre-translate) at pixel (W/2 + (u-0.5)*dispW, H/2 + (v-0.5)*dispH). To pull
 *   it to the canvas center we translate by
 *     x = -(u-0.5)*dispW,  y = -(v-0.5)*dispH
 *   clamped to keep the canvas covered: |x| ≤ (dispW-W)/2, |y| ≤ (dispH-H)/2.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const SAMPLE_FPS = 3;
const FRAME_WIDTH = 480;
/** EMA smoothing factor (0..1): higher = snappier follow, lower = smoother. */
const EMA_ALPHA = 0.35;
/** Max normalized center movement per sampled frame (pan-speed clamp). */
const MAX_PAN_PER_FRAME = 0.06;
/** Object-detection score floor. */
const DET_SCORE_FLOOR = 0.5;
/** Shot-change reset: if a sceneCut falls within this of a sample, hard-reset. */

/** Detector selection — try DETR first, YOLOS as a fallback. */
const DETECTOR_CANDIDATES = [
  "Xenova/detr-resnet-50",
  "Xenova/yolos-tiny",
];

/** CLIP-saliency probe prompts (fallback when object detection unavailable). */
const SALIENCY_PROBE = "a person or a bright prominent subject";
const SALIENCY_ANTI = "an empty plain background";

export interface ReframePlan {
  /** transform.scale to apply (cover the target). */
  scale: number;
  /** transform.x keyframes (item-local seconds). */
  xKeyframes: Array<{ time: number; value: number }>;
  /** transform.y keyframes (present only when the source is taller-aspect). */
  yKeyframes: Array<{ time: number; value: number }>;
  /** How the subject was located. */
  detector: string;
  /** Number of frames sampled. */
  frameCount: number;
  /** Frames where a subject box was actually found (vs. fallback center). */
  detectedCount: number;
  /** Whether a vertical pan (y) was produced. */
  panY: boolean;
}

export interface ReframeOptions {
  sourceWidth: number;
  sourceHeight: number;
  targetWidth: number;
  targetHeight: number;
  /** Source-time seconds the item shows: [trimStart, trimEnd]. */
  trimStart: number;
  trimEnd: number;
  /** Scene-cut timestamps (source-time seconds) for shot-change resets. */
  sceneCuts?: number[];
  /**
   * Force the fallback (center-crop) path without loading any model. Also honored
   * via env LYRA_REFRAME_FALLBACK=1. Used by tests and offline boxes.
   */
  forceFallback?: boolean;
}

/* --------------------------- detector singleton --------------------------- */

let detectorPromise: Promise<{ pipe: any; name: string } | null> | null = null;

function fallbackForced(opts: ReframeOptions): boolean {
  return opts.forceFallback === true || process.env.LYRA_REFRAME_FALLBACK === "1";
}

/** Lazily load an object-detection pipeline; null if none loads. */
async function getDetector(): Promise<{ pipe: any; name: string } | null> {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      const mod = await getTransformers();
      for (const name of DETECTOR_CANDIDATES) {
        try {
          const t0 = Date.now();
          // Use the default dtype (fp32) — DETR/YOLOS don't ship q8 ONNX, and
          // forcing quantization fails with "Unable to get model file path".
          const pipe = await mod.pipeline("object-detection", name);
          // eslint-disable-next-line no-console
          console.log(
            `[lyra-ai] reframe detector ${name} loaded in ${(
              (Date.now() - t0) /
              1000
            ).toFixed(1)}s`,
          );
          return { pipe, name };
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn(`[lyra-ai] reframe detector ${name} failed to load:`, err);
        }
      }
      return null;
    })().catch((err) => {
      detectorPromise = null;
      throw err;
    });
  }
  return detectorPromise;
}

/* ----------------------------- frame sampling ----------------------------- */

/**
 * Extract sampled frames at SAMPLE_FPS across [trimStart, trimEnd] to `dir`,
 * scaled to FRAME_WIDTH wide. Returns the list of {file, tSource} in order.
 */
async function sampleFrames(
  input: string,
  trimStart: number,
  trimEnd: number,
  dir: string,
): Promise<Array<{ file: string; tSource: number }>> {
  const span = Math.max(0, trimEnd - trimStart);
  const out: Array<{ file: string; tSource: number }> = [];
  // Use ffmpeg's fps filter to get an even sample; then map index → source time.
  const pattern = resolve(dir, "f%05d.jpg");
  await runFfmpeg([
    "-y",
    "-ss",
    String(Math.max(0, trimStart)),
    "-t",
    String(span > 0 ? span : 1),
    "-i",
    input,
    "-vf",
    `fps=${SAMPLE_FPS},scale=${FRAME_WIDTH}:-2`,
    "-q:v",
    "5",
    pattern,
  ]);
  // Frames are named f00001.jpg.. spaced 1/SAMPLE_FPS apart.
  const { readdir } = await import("node:fs/promises");
  const files = (await readdir(dir))
    .filter((f) => /^f\d+\.jpg$/.test(f))
    .sort();
  files.forEach((f, i) => {
    out.push({
      file: resolve(dir, f),
      tSource: trimStart + i / SAMPLE_FPS,
    });
  });
  return out;
}

/* ----------------------------- subject detection -------------------------- */

interface Center {
  /** Normalized subject center in [0,1]^2, or null if not found this frame. */
  u: number | null;
  v: number | null;
}

/**
 * A detected object with its box kept, not thrown away. `box` is normalized to
 * the frame (0..1, top-left origin) — the detector is always called with
 * `percentage: true`, so its xmin/ymin/xmax/ymax already are fractions.
 */
export interface SubjectDetection {
  /** COCO class name, e.g. "person". */
  label: string;
  /** Detector confidence, 0..1. */
  score: number;
  box: NormBox;
}

/**
 * Normalize one raw detection's box to {x0,y0,x1,y1}. Returns null when the
 * detection is below the score floor, carries no box, or the box is degenerate.
 * Factored out of `bestBox` so the box survives: reframe only ever wanted the
 * CENTER, but occlusion checking needs the extent.
 */
function boxOf(d: { label: string; score: number; box: any } | null | undefined): NormBox | null {
  if (!d || !d.box) return null;
  if (!(d.score >= DET_SCORE_FLOOR)) return null;
  const b = d.box;
  const x0 = Number(b.xmin);
  const y0 = Number(b.ymin);
  const x1 = Number(b.xmax);
  const y1 = Number(b.ymax);
  if (![x0, y0, x1, y1].every((n) => Number.isFinite(n))) return null;
  // Inverted boxes are dropped; ZERO-area ones are kept, because `bestBox`
  // historically accepted them (area 0 → rank 0, still selectable when it is
  // the only detection) and this refactor must not change what it picks.
  if (x1 < x0 || y1 < y0) return null;
  return { x0, y0, x1, y1 };
}

/** Rank detections best-first: people beat objects, then bigger × more confident. */
function rankDetections(
  detections: Array<{ label: string; score: number; box: any }>,
): Array<{ det: SubjectDetection; rank: number }> {
  if (!detections || detections.length === 0) return [];
  return detections
    .map((d) => {
      const box = boxOf(d);
      if (!box) return null;
      const area = (box.x1 - box.x0) * (box.y1 - box.y0);
      const isPerson = /person/i.test(d.label);
      // Prioritize people; among people (or among all) prefer bigger + confident.
      const rank = (isPerson ? 1e6 : 0) + area * d.score;
      return { det: { label: d.label, score: d.score, box }, rank };
    })
    .filter((x): x is { det: SubjectDetection; rank: number } => x !== null)
    .sort((a, b) => b.rank - a.rank);
}

/** Pick the best subject box → normalized center. Prioritize `person`. */
function bestBox(
  detections: Array<{ label: string; score: number; box: any }>,
): Center {
  const scored = rankDetections(detections);
  if (scored.length === 0) return { u: null, v: null };
  const { box } = scored[0]!.det;
  return { u: (box.x0 + box.x1) / 2, v: (box.y0 + box.y1) / 2 };
}

/**
 * Report which object detector is available WITHOUT running one, so a caller
 * can distinguish "the model is not downloaded on this box" from "the model ran
 * and found nobody". Returns the detector's model id, or null when none loads.
 *
 * Loading a model is not free, but `getDetector()` memoizes, so a caller that
 * asks this and then calls `detectSubjectBoxes` pays once in total.
 */
export async function subjectDetectorName(): Promise<string | null> {
  if (process.env.LYRA_REFRAME_FALLBACK === "1") return null;
  try {
    const det = await getDetector();
    return det?.name ?? null;
  } catch {
    return null;
  }
}

/**
 * Detect objects in a still image and return their boxes, normalized to 0..1,
 * ranked best-first (people before objects, then bigger × more confident).
 *
 * Returns [] both when nothing is detected AND when no detector could be
 * loaded — the two are NOT distinguishable from this return value alone. Call
 * `subjectDetectorName()` first if you need to tell them apart (a verification
 * harness must, or a machine without the model silently "passes").
 */
export async function detectSubjectBoxes(
  imagePath: string,
): Promise<SubjectDetection[]> {
  if (process.env.LYRA_REFRAME_FALLBACK === "1") return [];
  const detector = await getDetector().catch(() => null);
  if (!detector) return [];
  try {
    const mod = await getTransformers();
    const image = await mod.RawImage.read(imagePath);
    const dets = await detector.pipe(image, {
      threshold: DET_SCORE_FLOOR,
      percentage: true,
    });
    return rankDetections(dets as any[]).map((x) => x.det);
  } catch {
    return [];
  }
}

/**
 * CLIP-saliency fallback: split the frame into a coarse grid, embed each cell,
 * score each cell by cosine(cell, "a person") − cosine(cell, "empty background")
 * and take the argmax cell center. Coarse but center-biased and robust.
 */
async function saliencyCenter(
  imagePath: string,
  probeVec: number[],
  antiVec: number[],
): Promise<Center> {
  try {
    const mod = await getTransformers();
    const image = await mod.RawImage.read(imagePath);
    const W = image.width as number;
    const H = image.height as number;
    const GX = 4;
    const GY = 3;
    let best = -Infinity;
    let bu = 0.5;
    let bv = 0.5;
    for (let gy = 0; gy < GY; gy++) {
      for (let gx = 0; gx < GX; gx++) {
        const x0 = Math.floor((gx / GX) * W);
        const y0 = Math.floor((gy / GY) * H);
        const cw = Math.floor(W / GX);
        const ch = Math.floor(H / GY);
        const crop =
          typeof image.crop === "function"
            ? await image.crop([x0, y0, x0 + cw, y0 + ch])
            : image;
        const emb = await clipEmbedImage(crop);
        const score = cosine(emb, probeVec) - cosine(emb, antiVec);
        if (score > best) {
          best = score;
          bu = (gx + 0.5) / GX;
          bv = (gy + 0.5) / GY;
        }
      }
    }
    return { u: bu, v: bv };
  } catch {
    return { u: null, v: null };
  }
}

/* ------------------------------- smoothing -------------------------------- */

/**
 * EMA-smooth a sequence of raw centers (with nulls) into a filled, clamped
 * path. Shot-change resets hard-snap the EMA to the raw value at that sample.
 */
function smoothPath(
  raw: number[],
  present: boolean[],
  shotResets: boolean[],
): number[] {
  const out: number[] = new Array(raw.length);
  let ema: number | null = null;
  let lastKnown = 0.5;
  for (let i = 0; i < raw.length; i++) {
    const target = present[i] ? raw[i]! : lastKnown;
    if (present[i]) lastKnown = raw[i]!;
    if (ema === null || shotResets[i]) {
      ema = target; // hard reset at first sample or shot change
    } else {
      const prev: number = ema;
      let next: number = prev + EMA_ALPHA * (target - prev);
      // Pan-speed clamp.
      const delta = next - prev;
      if (delta > MAX_PAN_PER_FRAME) next = prev + MAX_PAN_PER_FRAME;
      else if (delta < -MAX_PAN_PER_FRAME) next = prev - MAX_PAN_PER_FRAME;
      ema = next;
    }
    out[i] = Math.min(1, Math.max(0, ema));
  }
  return out;
}

/* --------------------------------- main ----------------------------------- */

/**
 * Compute a reframe plan for one video item. `input` is the proxy (or original)
 * path. Timeless: returns the transform + keyframes; the caller writes the ops.
 */
export async function computeReframePlan(
  input: string,
  opts: ReframeOptions,
): Promise<ReframePlan> {
  const { sourceWidth: sw, sourceHeight: sh, targetWidth: W, targetHeight: H } = opts;

  // Cover geometry (see file header).
  const fitScale = Math.min(W / sw, H / sh);
  const dispW0 = sw * fitScale;
  const dispH0 = sh * fitScale;
  const scale = Math.max(W / dispW0, H / dispH0);
  const dispW = dispW0 * scale;
  const dispH = dispH0 * scale;
  const panRangeX = Math.max(0, (dispW - W) / 2);
  const panRangeY = Math.max(0, (dispH - H) / 2);
  const panY = panRangeY > 0.5;
  const panX = panRangeX > 0.5;

  // Map a normalized subject center u∈[0,1] → translate value, clamped.
  const xForU = (u: number): number => clampTo(-(u - 0.5) * dispW, panRangeX);
  const yForV = (v: number): number => clampTo(-(v - 0.5) * dispH, panRangeY);

  // No pan room at all (aspect already matches, or degenerate) → static center.
  if (!panX && !panY) {
    return {
      scale: round(scale),
      xKeyframes: [{ time: 0, value: 0 }],
      yKeyframes: [],
      detector: "none (aspect match)",
      frameCount: 0,
      detectedCount: 0,
      panY: false,
    };
  }

  const dir = await mkdtemp(join(tmpdir(), "lyra-reframe-"));
  let detectorName = "center-crop (fallback)";
  let centersU: number[] = [];
  let centersV: number[] = [];
  let presentU: boolean[] = [];
  let presentV: boolean[] = [];
  let times: number[] = [];
  let detectedCount = 0;

  const pushCenter = (c: Center): void => {
    const hasU = c.u != null && Number.isFinite(c.u);
    const hasV = c.v != null && Number.isFinite(c.v);
    centersU.push(hasU ? (c.u as number) : 0.5);
    centersV.push(hasV ? (c.v as number) : 0.5);
    presentU.push(hasU);
    presentV.push(hasV);
    if (hasU || hasV) detectedCount++;
  };
  const resetCenters = (): void => {
    centersU = [];
    centersV = [];
    presentU = [];
    presentV = [];
    detectedCount = 0;
  };

  try {
    const frames = await sampleFrames(input, opts.trimStart, opts.trimEnd, dir);
    times = frames.map((f) => f.tSource - opts.trimStart); // item-local seconds

    if (frames.length === 0) {
      throw new Error("no frames sampled");
    }

    const detector = fallbackForced(opts) ? null : await getDetector();

    // CLIP-saliency runner (used as a fallback when detection is unavailable
    // OR when the object detector finds nothing across the whole clip — e.g.
    // synthetic/non-COCO subjects). Returns true if it produced any localization.
    const runSaliency = async (): Promise<boolean> => {
      let probeVec: number[] | null = null;
      let antiVec: number[] | null = null;
      try {
        const [p, a] = await clipEmbedTexts([SALIENCY_PROBE, SALIENCY_ANTI]);
        probeVec = p ?? null;
        antiVec = a ?? null;
      } catch {
        probeVec = null;
      }
      if (!probeVec || !antiVec) return false;
      resetCenters();
      for (const fr of frames) {
        pushCenter(await saliencyCenter(fr.file, probeVec, antiVec));
      }
      return detectedCount > 0;
    };

    if (detector) {
      detectorName = detector.name;
      const mod = await getTransformers();
      for (const fr of frames) {
        let center: Center = { u: null, v: null };
        try {
          const image = await mod.RawImage.read(fr.file);
          const dets = await detector.pipe(image, {
            threshold: DET_SCORE_FLOOR,
            percentage: true,
          });
          center = bestBox(dets as any[]);
        } catch {
          center = { u: null, v: null };
        }
        pushCenter(center);
      }
      // The detector loaded but recognized nothing on any frame (non-COCO or
      // synthetic subject) → fall through to CLIP-saliency rather than freeze.
      if (detectedCount === 0) {
        const ok = await runSaliency();
        detectorName = ok
          ? `${detector.name} → clip-saliency (no objects detected)`
          : "center-crop (no subject found)";
        if (!ok) {
          resetCenters();
          for (const _ of frames) pushCenter({ u: 0.5, v: 0.5 });
        }
      }
    } else if (!fallbackForced(opts)) {
      // Object detection unavailable → CLIP-saliency fallback.
      const ok = await runSaliency();
      if (ok) {
        detectorName = "clip-saliency (fallback)";
      } else {
        detectorName = "center-crop (fallback)";
        resetCenters();
        for (const _ of frames) pushCenter({ u: 0.5, v: 0.5 });
      }
    } else {
      // Forced fallback: center-crop, no model load at all.
      detectorName = "center-crop (forced fallback)";
      for (const _ of frames) pushCenter({ u: 0.5, v: 0.5 });
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  // Shot-change reset markers: mark the sample nearest each sceneCut that falls
  // inside the item's visible source window.
  const shotResets = new Array(times.length).fill(false);
  for (const cut of opts.sceneCuts ?? []) {
    if (cut <= opts.trimStart || cut >= opts.trimEnd) continue;
    const local = cut - opts.trimStart;
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < times.length; i++) {
      const d = Math.abs(times[i]! - local);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0 && bestD <= 1 / SAMPLE_FPS) shotResets[best] = true;
  }

  const smoothU = smoothPath(centersU, presentU, shotResets);
  const smoothV = smoothPath(centersV, presentV, shotResets);

  const xKeyframes = panX
    ? decimateKeyframes(times, smoothU.map(xForU))
    : [{ time: 0, value: 0 }];
  const yKeyframes = panY
    ? decimateKeyframes(times, smoothV.map(yForV))
    : [];

  return {
    scale: round(scale),
    xKeyframes,
    yKeyframes,
    detector: detectorName,
    frameCount: times.length,
    detectedCount,
    panY,
  };
}

/* --------------------------------- utils ---------------------------------- */

function clampTo(v: number, range: number): number {
  if (v > range) return range;
  if (v < -range) return -range;
  return v;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Reduce a dense per-frame value series to a compact keyframe list: keep the
 * first/last and any point that deviates from a linear interpolation of its
 * neighbors by more than `eps` pixels. Keeps motion faithful, doc small.
 */
function decimateKeyframes(
  times: number[],
  values: number[],
  eps = 2,
): Array<{ time: number; value: number }> {
  const n = times.length;
  if (n === 0) return [{ time: 0, value: 0 }];
  if (n === 1) return [{ time: round(times[0]!), value: round(values[0]!) }];
  const keep = new Array(n).fill(false);
  keep[0] = true;
  keep[n - 1] = true;
  // Ramer–Douglas–Peucker-ish: iterate, keeping points that break the line.
  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    if (b - a < 2) continue;
    const t0 = times[a]!;
    const t1 = times[b]!;
    const v0 = values[a]!;
    const v1 = values[b]!;
    let maxD = -1;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const frac = t1 === t0 ? 0 : (times[i]! - t0) / (t1 - t0);
      const lin = v0 + (v1 - v0) * frac;
      const d = Math.abs(values[i]! - lin);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > eps && idx > a && idx < b) {
      keep[idx] = true;
      stack.push([a, idx]);
      stack.push([idx, b]);
    }
  }
  const out: Array<{ time: number; value: number }> = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push({ time: round(times[i]!), value: round(values[i]!) });
  }
  return out;
}

/* ------------------------------ orchestration ----------------------------- */

/** Map an asset URL (`/media/{p}/{a}/file.ext`) to a real disk path. */
function pathForMediaUrl(url: string | undefined): string | null {
  if (!url) return null;
  const prefix = "/media/";
  if (!url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

/**
 * Whether a clip's own aspect diverges enough from the canvas to be worth
 * reframing at all — the gate the `framing` build stage (ai/framing.ts) uses
 * to decide which freshly-placed items to run `collectReframeOps` on, and
 * skip entirely (no model load, no ffmpeg) when nothing needs it.
 */
export function needsReframe(
  asset: { width?: number | null; height?: number | null } | undefined,
  canvasW: number,
  canvasH: number,
): boolean {
  const sw = asset?.width;
  const sh = asset?.height;
  if (!sw || !sh || !canvasW || !canvasH) return false;
  const srcAspect = sw / sh;
  const canvasAspect = canvasW / canvasH;
  if (!Number.isFinite(srcAspect) || !Number.isFinite(canvasAspect) || canvasAspect === 0) return false;
  return Math.abs(srcAspect / canvasAspect - 1) > 0.02;
}

export interface ReframeItemResult {
  itemId: string;
  assetId: string;
  scale: number;
  detector: string;
  frameCount: number;
  detectedCount: number;
  xKeyframeCount: number;
  yKeyframeCount: number;
  panY: boolean;
  /** x values (first/last) for a quick trend sanity check. */
  xTrend: { first: number; last: number };
}

export interface ReframeResult {
  version: number;
  checkpointId: string | null;
  targetWidth: number;
  targetHeight: number;
  results: ReframeItemResult[];
  skipped: Array<{ itemId: string; reason: string }>;
}

/**
 * Compute the reframe ops batch for a project doc + its assets. Shared by the
 * DB-mutating `reframeProject` and the in-memory `computeReframedDoc` (15-P2
 * export matrix), so both produce byte-identical crop math. Returns the ops
 * plus per-item results and skips; does NOT persist anything.
 */
export async function collectReframeOps(
  project: Project,
  assets: Awaited<ReturnType<typeof listAssets>>,
  params: { targetWidth: number; targetHeight: number; itemIds?: string[]; forceFallback?: boolean },
): Promise<{
  ops: OpSpec[];
  results: ReframeItemResult[];
  skipped: Array<{ itemId: string; reason: string }>;
}> {
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const wantIds =
    params.itemIds && params.itemIds.length ? new Set(params.itemIds) : null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const targets: Array<{ item: any }> = [];
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (item.type !== "video") continue;
      if (wantIds && !wantIds.has(item.id)) continue;
      targets.push({ item });
    }
  }

  const skipped: Array<{ itemId: string; reason: string }> = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const plans: Array<{ item: any; plan: ReframePlan; assetId: string }> = [];

  for (const { item } of targets) {
    const asset = assetById.get(item.assetId);
    if (!asset) {
      skipped.push({ itemId: item.id, reason: "asset not found" });
      continue;
    }
    const input =
      pathForMediaUrl(asset.proxyUrl) ?? pathForMediaUrl(asset.originalUrl);
    if (!input) {
      skipped.push({ itemId: item.id, reason: "no resolvable media file" });
      continue;
    }
    let sw = asset.width;
    let sh = asset.height;
    if (!sw || !sh) {
      try {
        const p = await probe(input);
        sw = p.width;
        sh = p.height;
      } catch {
        /* ignore */
      }
    }
    if (!sw || !sh) {
      skipped.push({ itemId: item.id, reason: "unknown source dimensions" });
      continue;
    }
    const trimStart = item.trimStart ?? 0;
    const trimEnd = item.trimEnd ?? (asset.duration ?? item.end - item.start);
    try {
      const plan = await computeReframePlan(input, {
        sourceWidth: sw,
        sourceHeight: sh,
        targetWidth: params.targetWidth,
        targetHeight: params.targetHeight,
        trimStart,
        trimEnd,
        sceneCuts: asset.sceneCuts,
        forceFallback: params.forceFallback,
      });
      plans.push({ item, plan, assetId: item.assetId });
    } catch (err) {
      skipped.push({
        itemId: item.id,
        reason: err instanceof Error ? err.message : "reframe failed",
      });
    }
  }

  const ops: OpSpec[] = [];
  const results: ReframeItemResult[] = [];
  for (const { item, plan, assetId } of plans) {
    ops.push({
      op: "setTransform",
      args: {
        itemId: item.id,
        transform: {
          scale: plan.scale,
          x: plan.xKeyframes[0]?.value ?? 0,
          y: plan.yKeyframes[0]?.value ?? 0,
        },
      },
    });
    const kfs = plan.xKeyframes.map((k) => ({
      property: "transform.x",
      time: k.time,
      value: k.value,
    }));
    if (plan.yKeyframes.length) {
      for (const k of plan.yKeyframes) {
        kfs.push({ property: "transform.y", time: k.time, value: k.value });
      }
    }
    ops.push({
      op: "writeKeyframes",
      args: { itemId: item.id, keyframes: kfs, mode: "merge" },
    });
    results.push({
      itemId: item.id,
      assetId,
      scale: plan.scale,
      detector: plan.detector,
      frameCount: plan.frameCount,
      detectedCount: plan.detectedCount,
      xKeyframeCount: plan.xKeyframes.length,
      yKeyframeCount: plan.yKeyframes.length,
      panY: plan.panY,
      xTrend: {
        first: plan.xKeyframes[0]?.value ?? 0,
        last: plan.xKeyframes[plan.xKeyframes.length - 1]?.value ?? 0,
      },
    });
  }
  return { ops, results, skipped };
}

export interface ReframedDocResult {
  doc: Project;
  results: ReframeItemResult[];
  skipped: Array<{ itemId: string; reason: string }>;
}

/**
 * 15-P2 export matrix: build a reframed doc entirely IN MEMORY, never touching
 * the stored project. Loads the project + assets read-only, resizes the canvas
 * to the target aspect (pure `resizeCanvas` op), computes subject-following crop
 * keyframes per video item, and applies the reframe ops with the pure op
 * registry. The returned `doc` is a fresh object — the real project's version,
 * canvas, and keyframes are untouched, so a 9:16/1:1 matrix export leaves the
 * 16:9 source project exactly as it was.
 */
export async function computeReframedDoc(
  projectId: string,
  params: {
    targetWidth: number;
    targetHeight: number;
    itemIds?: string[];
    forceFallback?: boolean;
  },
): Promise<ReframedDocResult> {
  const project = await loadProject(projectId);
  const assets = await listAssets(projectId);

  // Resize the in-memory canvas first (pure op → new doc object).
  let doc = applyOp(project, "resizeCanvas", {
    width: params.targetWidth,
    height: params.targetHeight,
  });

  const { ops, results, skipped } = await collectReframeOps(doc, assets, params);
  for (const spec of ops) {
    doc = applyOp(doc, spec.op, spec.args);
  }
  return { doc, results, skipped };
}

/**
 * Auto-reframe every (or selected) video item onto the target canvas: create a
 * "Before auto-reframe" checkpoint, compute a subject-following crop path per
 * item, then write ONE ops batch (setTransform + writeKeyframes/merge per item).
 *
 * The target canvas itself is NOT resized here — the caller (Resize popover)
 * runs `resizeCanvas` first; MCP callers may pass the current canvas dims.
 */
export async function reframeProject(
  projectId: string,
  params: {
    targetWidth: number;
    targetHeight: number;
    itemIds?: string[];
    forceFallback?: boolean;
    source?: MutationSource;
  },
): Promise<ReframeResult> {
  const project = await loadProject(projectId);
  const assets = await listAssets(projectId);

  const { ops, results, skipped } = await collectReframeOps(project, assets, params);

  if (ops.length === 0) {
    return {
      version: project.version,
      checkpointId: null,
      targetWidth: params.targetWidth,
      targetHeight: params.targetHeight,
      results: [],
      skipped,
    };
  }

  // Non-destructive: checkpoint the CURRENT doc before writing the reframe.
  const checkpoint = await createCheckpoint(projectId, "Before auto-reframe");

  const itemCount = results.length;
  const { version } = await applyOps(projectId, ops, {
    source: params.source ?? { kind: "ui", label: `auto-reframe (${itemCount} item${itemCount === 1 ? "" : "s"})` },
  });

  return {
    version,
    checkpointId: checkpoint?.id ?? null,
    targetWidth: params.targetWidth,
    targetHeight: params.targetHeight,
    results,
    skipped,
  };
}
