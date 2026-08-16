import { resolve } from "node:path";
import { MODELS_DIR } from "../paths.js";
import { getTransformers } from "./pipelines.js";
import { maskToPolygon, type GridPoint } from "./mask-contour.js";

/**
 * SAM2 point/box-prompted segmentation, run as a raw ONNX graph pair via
 * `onnxruntime-node` — same shape of problem and same import convention as
 * `ai/text-regions.ts`'s PP-OCRv5 detection head. No new runtime.
 *
 * Model: `onnx-community/sam2-hiera-tiny`, split encoder/decoder per the
 * SamExporter convention (smallest published SAM2 ONNX export). Confirmed by
 * actually running both graphs during feasibility (see SAM2-SPEC.md):
 *
 *   encoder  pixel_values [1,3,1024,1024] f32
 *            → high_res_feats_0 [1,32,256,256], high_res_feats_1 [1,64,128,128],
 *              image_embeddings [1,256,64,64]
 *   decoder  image_embeddings, high_res_feats_0, high_res_feats_1,
 *            input_points [1,P,2] f32 (rank 3), input_labels [1,P] f32 (rank 2),
 *            input_masks [1,1,256,256] f32, has_input_masks [1] f32
 *            → pred_masks [1,3,256,256], iou_scores [1,3]
 *
 * Text prompting is NOT supported by this export — SamExporter's split graphs
 * only expose the point/box prompt path (no text encoder tower in either
 * ONNX file's input list). A point or box prompt is the v1 surface; a text
 * prompt would need a separate grounding step (e.g. the existing vision
 * encoder) upstream of this to produce a point, which is out of scope here.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const MODEL_DIR = resolve(MODELS_DIR, "onnx-community/sam2-hiera-tiny/onnx");
const ENCODER_PATH = resolve(MODEL_DIR, "vision_encoder.onnx");
const DECODER_PATH = resolve(MODEL_DIR, "prompt_encoder_mask_decoder.onnx");

/** Fixed square input side the encoder was exported for. */
const NET_SIZE = 1024;
/** Decoder's mask-plane side (NET_SIZE / 4, per the SAM2 architecture). */
const MASK_SIZE = 256;
/** SAM's own preprocessing stats (preprocessor_config.json), applied in RGB order. */
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

export interface Sam2Point {
  /** Normalized 0..1, origin top-left, fraction of the source frame. */
  x: number;
  y: number;
}

export type Sam2Prompt =
  | { kind: "point"; point: Sam2Point; label?: 0 | 1 }
  | {
      kind: "box";
      /** Normalized 0..1 box, x0<x1, y0<y1. */
      box: { x0: number; y0: number; x1: number; y1: number };
    };

export interface Sam2SegmentOptions {
  /** Probability threshold for the contour trace. Default 0.5. */
  threshold?: number;
  /** Max polygon points a `path` Mask carries. Default 40. */
  maxPoints?: number;
  /**
   * OPTIONAL STRETCH (mask-track.ts): feed a previous call's raw 256x256
   * logit plane (see `Sam2SegmentResult.maskLogits`) back in as `input_masks`
   * with `has_input_masks=1`, the cheapest available stabilizer for
   * re-prompting the same subject on a nearby frame. Omit for the original,
   * proven single-frame behavior — this field is additive-only and leaves
   * `smartMask`'s call path byte-identical (zero plane, `has_input_masks=0`).
   */
  previousMaskLogits?: Float32Array;
  /**
   * OPTIONAL STRETCH: also return the chosen proposal's raw 256x256 logit
   * plane (pre-sigmoid, uncropped) in the result, for a caller to pass back
   * in as `previousMaskLogits` on the next frame. Costs one extra typed-array
   * copy; default false.
   */
  returnLogits?: boolean;
}

export interface Sam2SegmentResult {
  /** Normalized 0..1 polygon points — drop straight into `Mask.points` for shape:"path". */
  points: { x: number; y: number }[];
  /** The chosen mask proposal's predicted IoU (SAM2 gives 3 per prompt). */
  score: number;
  /** Rough confidence signal: fraction of the (unpadded) frame the mask covers. */
  areaFraction: number;
  /** Only present when `opts.returnLogits` was set. Raw 256x256 logits, pre-sigmoid, uncropped. */
  maskLogits?: Float32Array;
}

/* ------------------------------ lazy sessions ------------------------------ */

let encoderPromise: Promise<any> | null = null;
let decoderPromise: Promise<any> | null = null;

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[lyra-ai] ${msg}`);
}

/** Lazy singleton for the vision encoder session (mirrors text-regions.ts's getSession). */
async function getEncoder(): Promise<any> {
  if (!encoderPromise) {
    encoderPromise = (async () => {
      const t0 = Date.now();
      log("loading SAM2 vision encoder (onnx-community/sam2-hiera-tiny)…");
      const ort: any = await import("onnxruntime-node");
      const session = await ort.InferenceSession.create(ENCODER_PATH);
      log(`SAM2 encoder loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return session;
    })().catch((err) => {
      encoderPromise = null; // allow retry on a later job
      throw err;
    });
  }
  return encoderPromise;
}

/** Lazy singleton for the prompt-encoder + mask-decoder session. */
async function getDecoder(): Promise<any> {
  if (!decoderPromise) {
    decoderPromise = (async () => {
      const t0 = Date.now();
      log("loading SAM2 prompt/mask decoder…");
      const ort: any = await import("onnxruntime-node");
      const session = await ort.InferenceSession.create(DECODER_PATH);
      log(`SAM2 decoder loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return session;
    })().catch((err) => {
      decoderPromise = null;
      throw err;
    });
  }
  return decoderPromise;
}

/** Load both sessions up front (used by callers that want to fail fast, e.g. warmup). */
export async function loadSam2(): Promise<void> {
  await Promise.all([getEncoder(), getDecoder()]);
}

/* -------------------------------- preprocess -------------------------------- */

interface PreparedFrame {
  tensorData: Float32Array;
  /** Resized (pre-pad) dimensions — the crop window inside the 1024x1024 canvas. */
  resizedW: number;
  resizedH: number;
}

/**
 * Decode + resize (longest edge → NET_SIZE, aspect preserved) + top-left pad
 * to NET_SIZE² + normalize (RGB, SAM's ImageNet mean/std). Uses
 * transformers.js's RawImage for decode/resize (sharp-backed on Node), same
 * as `ai/remove-bg.ts`, rather than a bespoke decoder.
 */
async function prepareFrame(framePath: string): Promise<PreparedFrame> {
  const mod = await getTransformers();
  const image = (await mod.RawImage.read(framePath)).rgb();
  const origW: number = image.width;
  const origH: number = image.height;
  const scale = NET_SIZE / Math.max(origW, origH);
  const resizedW = Math.max(1, Math.round(origW * scale));
  const resizedH = Math.max(1, Math.round(origH * scale));
  const resized = await image.resize(resizedW, resizedH);
  const src: Uint8ClampedArray = resized.data; // HWC, RGB, resizedW x resizedH

  const plane = NET_SIZE * NET_SIZE;
  const data = new Float32Array(3 * plane); // CHW, zero-padded beyond resizedW/H
  for (let y = 0; y < resizedH; y++) {
    for (let x = 0; x < resizedW; x++) {
      const i = (y * resizedW + x) * 3;
      const o = y * NET_SIZE + x;
      data[o] = (src[i]! / 255 - MEAN[0]!) / STD[0]!; // R
      data[plane + o] = (src[i + 1]! / 255 - MEAN[1]!) / STD[1]!; // G
      data[2 * plane + o] = (src[i + 2]! / 255 - MEAN[2]!) / STD[2]!; // B
    }
  }
  return { tensorData: data, resizedW, resizedH };
}

/* --------------------------------- inference --------------------------------- */

const sigmoid = (v: number): number => 1 / (1 + Math.exp(-v));

/**
 * Segment a single frame under a point or box prompt. Returns a simplified
 * polygon in normalized 0..1 frame-space, ready to become a `path` Mask's
 * `points` — or null if the model produced no region above `threshold`
 * (a real "nothing there" answer, not a failure).
 */
export async function segment(
  framePath: string,
  prompt: Sam2Prompt,
  opts: Sam2SegmentOptions = {},
): Promise<Sam2SegmentResult | null> {
  const ort: any = await import("onnxruntime-node");
  const [encoder, decoder] = await Promise.all([getEncoder(), getDecoder()]);

  const { tensorData, resizedW, resizedH } = await prepareFrame(framePath);
  const pixelValues = new ort.Tensor("float32", tensorData, [1, 3, NET_SIZE, NET_SIZE]);
  const encOut = await encoder.run({ pixel_values: pixelValues });

  // Prompt → point coordinates in the resized (pre-pad) 1024-space, which is
  // where SAM2 expects them since padding is added at the bottom-right only.
  let coords: number[];
  let labels: number[];
  let seedGrid: GridPoint;
  if (prompt.kind === "point") {
    const px = prompt.point.x * resizedW;
    const py = prompt.point.y * resizedH;
    coords = [px, py];
    labels = [prompt.label ?? 1];
    seedGrid = { x: px / 4, y: py / 4 };
  } else {
    const { x0, y0, x1, y1 } = prompt.box;
    coords = [x0 * resizedW, y0 * resizedH, x1 * resizedW, y1 * resizedH];
    labels = [2, 3]; // SAM box-corner convention: top-left=2, bottom-right=3
    seedGrid = {
      x: ((x0 + x1) / 2) * resizedW / 4,
      y: ((y0 + y1) / 2) * resizedH / 4,
    };
  }
  const numPoints = labels.length;

  const inputPoints = new ort.Tensor("float32", Float32Array.from(coords), [1, numPoints, 2]);
  const inputLabels = new ort.Tensor("float32", Float32Array.from(labels), [1, numPoints]);
  // Stretch stabilizer (default off, see Sam2SegmentOptions.previousMaskLogits):
  // when absent this is byte-identical to the original zero-plane behavior.
  const inputMasks = new ort.Tensor(
    "float32",
    opts.previousMaskLogits ?? new Float32Array(MASK_SIZE * MASK_SIZE),
    [1, 1, MASK_SIZE, MASK_SIZE],
  );
  const hasInputMasks = new ort.Tensor(
    "float32",
    Float32Array.from([opts.previousMaskLogits ? 1 : 0]),
    [1],
  );

  const decOut = await decoder.run({
    image_embeddings: encOut.image_embeddings,
    high_res_feats_0: encOut.high_res_feats_0,
    high_res_feats_1: encOut.high_res_feats_1,
    input_points: inputPoints,
    input_labels: inputLabels,
    input_masks: inputMasks,
    has_input_masks: hasInputMasks,
  });

  const predMasks = decOut.pred_masks; // [1,3,256,256]
  const iouScores = decOut.iou_scores as { data: ArrayLike<number> }; // [1,3]
  const numMasks = (predMasks.dims as number[])[1]!;
  let bestIdx = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < numMasks; i++) {
    const s = iouScores.data[i] as number;
    if (s > bestScore) {
      bestScore = s;
      bestIdx = i;
    }
  }

  // Crop the 256x256 logit plane to the region that actually corresponds to
  // the resized (unpadded) image — padding was added bottom-right at 1024
  // scale, so at 1/4 scale it's the same corner.
  const validW = Math.max(1, Math.round((resizedW / NET_SIZE) * MASK_SIZE));
  const validH = Math.max(1, Math.round((resizedH / NET_SIZE) * MASK_SIZE));
  const planeOffset = bestIdx * MASK_SIZE * MASK_SIZE;
  const probs = new Float32Array(validW * validH);
  for (let y = 0; y < validH; y++) {
    for (let x = 0; x < validW; x++) {
      const logit = predMasks.data[planeOffset + y * MASK_SIZE + x] as number;
      probs[y * validW + x] = sigmoid(logit);
    }
  }

  const clampedSeed: GridPoint = {
    x: Math.min(validW - 1, Math.max(0, seedGrid.x)),
    y: Math.min(validH - 1, Math.max(0, seedGrid.y)),
  };

  const polygon = maskToPolygon(probs, validW, validH, {
    threshold: opts.threshold ?? 0.5,
    maxPoints: opts.maxPoints ?? 40,
    seed: clampedSeed,
  });
  if (!polygon) return null;

  let maskLogits: Float32Array | undefined;
  if (opts.returnLogits) {
    maskLogits = new Float32Array(MASK_SIZE * MASK_SIZE);
    const raw = predMasks.data as ArrayLike<number>;
    for (let i = 0; i < maskLogits.length; i++) {
      maskLogits[i] = raw[planeOffset + i] as number;
    }
  }

  return {
    points: polygon.points,
    score: bestScore,
    areaFraction: polygon.areaFraction,
    ...(maskLogits ? { maskLogits } : {}),
  };
}
