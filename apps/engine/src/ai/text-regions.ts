import { runFfmpeg } from "../media/ffmpeg.js";
import { resolve } from "node:path";
import { MODELS_DIR } from "../paths.js";

/**
 * On-screen text detection for reference matching, via PP-OCRv5's DB detection
 * head run directly on onnxruntime-node.
 *
 * Recognising what the text SAYS needs OCR and identifying its typeface is not
 * honestly possible from compressed frames — but neither is needed. What makes
 * a reference's captions matchable is geometry: where they sit, how big they
 * are, how they behave over time. This measures exactly that.
 *
 * An earlier version tried to find text with pure CV (per-row edge density) and
 * had to be abandoned: it reported a background handrail as a lower-third at
 * 0.85 confidence, and no threshold tuning fixed it, because edge density
 * genuinely cannot separate type from architecture. A real detector can.
 *
 * Two things about this model are easy to get wrong and both produce silent
 * garbage rather than errors:
 *   - PaddleOCR decodes BGR and applies mean/std POSITIONALLY, so mean[0]=0.485
 *     lands on the B channel. Feeding the stats in RGB order is the intuitive
 *     reading and is wrong.
 *   - DB predicts SHRUNK text regions. Boxes come back roughly half the true
 *     glyph height, so a size taken straight from the mask under-reports by ~2×
 *     (see UNCLIP, calibrated against known-size render tests).
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const MODEL_PATH = resolve(
  MODELS_DIR,
  "PaddlePaddle/PP-OCRv5_mobile_det_onnx/inference.onnx",
);

/** Net input: long side ~960, both dims a multiple of 32 (per inference.yml). */
const NET_LONG = 960;
/** Probability above which a pixel belongs to a text region. */
const PROB_T = 0.3;
/** Minimum connected-component size, in probability-map pixels. */
const MIN_COMPONENT = 12;
/**
 * Minimum width/height ratio for a region to be a line of text. Real caption
 * lines run 20–50:1; the false positives this model produces on skin and
 * window panes are 1–3:1, so this separates them without threshold tuning.
 */
const MIN_ASPECT = 4;
/** Reject regions taller than this fraction of the frame — not a caption line. */
const MAX_REGION_H = 0.2;
/**
 * DB shrink compensation. Measured against rendered controls: 54px type on a
 * 1080px frame detected at 0.025 (≈27px), 46px detected at 0.019 (≈21px) —
 * a consistent ~2.1× under-report.
 */
const UNCLIP = 2.1;

/**
 * Frames to sample across the whole clip. RGB frames at net resolution are
 * ~1.6MB each and runFfmpeg buffers stdout with a 64MB cap, so the sample rate
 * is derived from duration rather than fixed — a flat 1fps blew the buffer on a
 * 78s clip (122MB) and failed the whole detection.
 */
const TARGET_FRAMES = 30;
const MAX_FRAMES = 40;

export interface TextBox {
  /** Normalised 0–1, origin top-left. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TextLayout {
  /** Median box across frames that contained a caption-shaped region. */
  box: TextBox;
  /** Named zone the box centre falls in (LayoutZone vocabulary). */
  zone: string;
  /** Glyph height as a fraction of frame height, unclip-corrected. */
  heightFraction: number;
  /** Fraction of sampled frames containing text. */
  presenceRate: number;
  /** Mean IoU between consecutive text-bearing frames. 1 = pinned. */
  stability: number;
  movement: "static" | "per-word" | "animated";
  /** Suggested caption windowing: 0 = whole line, else words at a time. */
  suggestedMaxWords: number;
  align: "left" | "center" | "right";
  confidence: number;
  framesAnalyzed: number;
  framesWithText: number;
}

let sessionPromise: Promise<any> | null = null;

/** Lazy singleton for the detection session (model is ~4.6MB, CPU). */
async function getSession(): Promise<any> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ort: any = await import("onnxruntime-node");
      return ort.InferenceSession.create(MODEL_PATH);
    })().catch((err) => {
      sessionPromise = null; // allow retry on a later job
      throw err;
    });
  }
  return sessionPromise;
}

/** Net dimensions for a source aspect: long side NET_LONG, both /32. */
function netSize(srcW: number, srcH: number): { w: number; h: number } {
  const scale = NET_LONG / Math.max(srcW, srcH);
  const round32 = (v: number) => Math.max(32, Math.round((v * scale) / 32) * 32);
  return { w: round32(srcW), h: round32(srcH) };
}

/** Probe the source's pixel dimensions and duration from ffmpeg's own output. */
async function probeSize(
  input: string,
): Promise<{ w: number; h: number; duration: number } | null> {
  try {
    const { stderr } = await runFfmpeg(["-i", input, "-f", "null", "-"]);
    const s = stderr ?? "";
    const m = /Stream #.*Video:.* (\d{2,5})x(\d{2,5})/.exec(s);
    if (!m) return null;
    const d = /Duration: (\d+):(\d+):(\d+\.?\d*)/.exec(s);
    const duration = d
      ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])
      : 0;
    return { w: Number(m[1]), h: Number(m[2]), duration };
  } catch {
    return null;
  }
}

/** Connected components of the thresholded probability map → normalised boxes. */
function componentsOf(
  prob: Float32Array | Uint8Array | number[],
  pw: number,
  ph: number,
): TextBox[] {
  const n = pw * ph;
  const bin = new Uint8Array(n);
  for (let i = 0; i < n; i++) if ((prob[i] as number) > PROB_T) bin[i] = 1;

  const seen = new Uint8Array(n);
  const boxes: TextBox[] = [];
  const stack: number[] = [];
  for (let s = 0; s < n; s++) {
    if (!bin[s] || seen[s]) continue;
    stack.length = 0;
    stack.push(s);
    seen[s] = 1;
    let x0 = pw, y0 = ph, x1 = 0, y1 = 0, count = 0;
    while (stack.length) {
      const p = stack.pop()!;
      const px = p % pw;
      const py = (p / pw) | 0;
      count++;
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
      if (px + 1 < pw && bin[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
      if (px > 0 && bin[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
      if (py + 1 < ph && bin[p + pw] && !seen[p + pw]) { seen[p + pw] = 1; stack.push(p + pw); }
      if (py > 0 && bin[p - pw] && !seen[p - pw]) { seen[p - pw] = 1; stack.push(p - pw); }
    }
    if (count < MIN_COMPONENT) continue;
    const w = (x1 - x0 + 1) / pw;
    const h = (y1 - y0 + 1) / ph;
    // Caption lines are elongated; the model's false positives are blobby.
    if (h > MAX_REGION_H || w / h < MIN_ASPECT) continue;
    boxes.push({ x: x0 / pw, y: y0 / ph, w, h });
  }
  return boxes;
}

function iou(a: TextBox, b: TextBox): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  return inter / (a.w * a.h + b.w * b.h - inter);
}

function zoneOf(box: TextBox): string {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  if (cy >= 0.6 && cy <= 0.88 && box.w > 0.3) return "lower-third";
  if (cy <= 0.3 && box.w > 0.3) return "upper-third";
  const col = cx < 0.34 ? "left" : cx > 0.66 ? "right" : "";
  const row = cy < 0.34 ? "top" : cy > 0.66 ? "bottom" : "";
  if (!row && !col) return "center";
  if (!row) return col;
  if (!col) return row;
  return `${row}-${col}`;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Detect the caption geometry of a video. Returns null when the model is
 * unavailable or no caption-shaped text was found in any sampled frame — the
 * absence of burned-in captions is a real answer and must not be dressed up as
 * a low-confidence detection.
 */
export async function detectTextLayout(
  input: string,
): Promise<TextLayout | null> {
  const size = await probeSize(input);
  if (!size) return null;
  const net = netSize(size.w, size.h);

  // Spread TARGET_FRAMES across the clip rather than sampling at a fixed rate,
  // so a long clip does not overrun the ffmpeg stdout buffer.
  const fps =
    size.duration > 0
      ? Math.min(2, Math.max(0.1, TARGET_FRAMES / size.duration))
      : 1;
  const { stdout } = await runFfmpeg([
    "-i",
    input,
    "-vf",
    `fps=${fps.toFixed(3)},scale=${net.w}:${net.h},format=rgb24`,
    "-f",
    "rawvideo",
    "pipe:1",
  ]);
  const frameBytes = net.w * net.h * 3;
  const total = Math.min(Math.floor(stdout.byteLength / frameBytes), MAX_FRAMES);
  if (total < 1) return null;

  const ort: any = await import("onnxruntime-node");
  const session = await getSession();
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];

  // PaddleOCR: BGR, scale 1/255, ImageNet mean/std applied POSITIONALLY.
  const mean = [0.485, 0.456, 0.406];
  const std = [0.229, 0.224, 0.225];
  const plane = net.w * net.h;

  const perFrame: Array<TextBox[]> = [];
  for (let f = 0; f < total; f++) {
    const off = f * frameBytes;
    const data = new Float32Array(3 * plane);
    for (let y = 0; y < net.h; y++) {
      for (let x = 0; x < net.w; x++) {
        const i = off + (y * net.w + x) * 3;
        const o = y * net.w + x;
        data[o] = (stdout[i + 2]! / 255 - mean[0]!) / std[0]!; // B
        data[plane + o] = (stdout[i + 1]! / 255 - mean[1]!) / std[1]!; // G
        data[2 * plane + o] = (stdout[i]! / 255 - mean[2]!) / std[2]!; // R
      }
    }
    const out = await session.run({
      [inputName]: new ort.Tensor("float32", data, [1, 3, net.h, net.w]),
    });
    const t = out[outputName];
    const dims = t.dims as number[];
    perFrame.push(componentsOf(t.data, dims[3]!, dims[2]!));
  }

  // The widest caption-shaped region per frame is the caption line.
  const primary: Array<TextBox | null> = perFrame.map((boxes) =>
    boxes.length ? boxes.reduce((a, b) => (b.w > a.w ? b : a)) : null,
  );
  const found = primary.filter((b): b is TextBox => b !== null);
  if (found.length === 0) return null;

  const presenceRate = found.length / total;
  const ious: number[] = [];
  for (let i = 1; i < primary.length; i++) {
    const a = primary[i - 1];
    const b = primary[i];
    if (a && b) ious.push(iou(a, b));
  }
  const stability = ious.length
    ? ious.reduce((s, v) => s + v, 0) / ious.length
    : 0;

  const box: TextBox = {
    x: round(median(found.map((b) => b.x))),
    y: round(median(found.map((b) => b.y))),
    w: round(median(found.map((b) => b.w))),
    h: round(median(found.map((b) => b.h))),
  };

  let movement: TextLayout["movement"];
  if (stability >= 0.7 && presenceRate > 0.7) movement = "static";
  else if (presenceRate < 0.7) movement = "per-word";
  else movement = "animated";

  const suggestedMaxWords =
    movement === "per-word" ? (box.w < 0.5 ? 2 : 3) : movement === "animated" ? 4 : 0;

  const cx = box.x + box.w / 2;
  const align = cx < 0.4 ? "left" : cx > 0.6 ? "right" : "center";

  return {
    box,
    zone: zoneOf(box),
    heightFraction: round(Math.min(box.h * UNCLIP, MAX_REGION_H)),
    presenceRate: round(presenceRate),
    stability: round(stability),
    movement,
    suggestedMaxWords,
    align,
    confidence: round(Math.min(1, stability * 0.5 + Math.min(presenceRate * 1.5, 1) * 0.5)),
    framesAnalyzed: total,
    framesWithText: found.length,
  };
}
