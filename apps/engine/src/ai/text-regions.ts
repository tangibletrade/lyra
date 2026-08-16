import { runFfmpeg } from "../media/ffmpeg.js";

/**
 * On-screen text detection for reference matching.
 *
 * Recognising *what* burned-in captions say needs OCR (and identifying their
 * typeface is not honestly possible from compressed frames at all). But the
 * things you actually need to match a reference's caption look — where the text
 * sits, how big it is, and how it behaves over time — are geometry, and geometry
 * is measurable without a model.
 *
 * Text has a distinctive signature: dense strong gradients packed into a few
 * scanlines. So per frame we build a row-wise edge profile, find the tallest
 * sustained band of texty rows, then bound it horizontally. Aggregating those
 * boxes across frames gives position, size, and — from how the box comes and
 * goes — the movement class.
 *
 * This CANNOT distinguish captions from slides, signage or UI. The caller must
 * treat the result as a proposal to confirm, never as something to apply
 * silently: `confidence` and `presenceRate` are there to be shown, not hidden.
 */

/**
 * Sampling width; height follows the source aspect (see decodeStrip).
 *
 * Forcing a fixed 320×180 was a real bug: on a 9:16 source it squashed the
 * frame vertically ~3× harder than horizontally, so a caption band measured
 * ~1.7% of frame height instead of ~6% and every derived font size was wrong.
 */
const W = 320;
/** Gradient magnitude above which a pixel counts as an edge. */
const EDGE_T = 40;
/** A row is "texty" when this fraction of its pixels are edges. */
const ROW_EDGE_FRACTION = 0.06;
/** Max median spacing (px, at W=320) between edges for a row to read as type. */
const MAX_STROKE_GAP = 6;
/** Minimum edges in a row before spacing is even meaningful. */
const MIN_ROW_EDGES = 12;
/** Reject bands taller than this fraction of frame height (not a caption). */
const MAX_BAND_H = 0.35;
/** Reject bands narrower than this fraction of frame width. */
const MIN_BAND_W = 0.08;
/** Frames sampled per second. */
const SAMPLE_FPS = 2;
const MAX_FRAMES = 160;

export interface TextBox {
  /** Normalised 0–1, origin top-left. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TextLayout {
  /** Median box across frames where text was found. */
  box: TextBox;
  /** Named zone the box centre falls in (matches LayoutZone vocabulary). */
  zone: string;
  /** Text height as a fraction of frame height — multiply by canvas height. */
  heightFraction: number;
  /** Fraction of sampled frames that contained text at all. */
  presenceRate: number;
  /**
   * How much the box changes between consecutive frames that both have text
   * (mean IoU). ~1 = pinned in place, lower = moving/resizing.
   */
  stability: number;
  /** Movement reading derived from presenceRate + stability. */
  movement: "static" | "per-word" | "animated" | "none";
  /** Suggested caption windowing: 0 = whole line, else words at a time. */
  suggestedMaxWords: number;
  /** Left/center/right from the box centre. */
  align: "left" | "center" | "right";
  /**
   * Regions present in nearly every frame — logo bugs, permanent lower-third
   * plates. Position and size only; nothing is known about their content.
   */
  persistentRegions: TextBox[];
  /** 0–1. Low means the detection disagreed with itself across frames. */
  confidence: number;
  framesAnalyzed: number;
}

/**
 * Decode the clip as a grey filmstrip at SAMPLE_FPS, preserving aspect.
 * Returns the buffer plus the frame height ffmpeg chose.
 */
async function decodeStrip(
  input: string,
): Promise<{ buf: Buffer; h: number } | null> {
  try {
    const { stdout, stderr } = await runFfmpeg([
      "-i",
      input,
      "-vf",
      `fps=${SAMPLE_FPS},scale=${W}:-2,format=gray`,
      "-f",
      "rawvideo",
      "pipe:1",
    ]);
    // `scale=W:-2` picks the height; read it back rather than assuming, since
    // every downstream measurement is normalised against it.
    const m = /Stream #.*Video:.* (\d+)x(\d+)/.exec(stderr ?? "");
    let h = 0;
    if (m) {
      const srcW = Number(m[1]);
      const srcH = Number(m[2]);
      if (srcW > 0 && srcH > 0) h = Math.round((srcH / srcW) * W / 2) * 2;
    }
    if (!h) return null;
    return stdout.byteLength >= W * h ? { buf: stdout, h } : null;
  } catch {
    return null;
  }
}

/**
 * Median gap between edges in a row — the discriminator between type and
 * architecture. Glyph strokes put edges a few pixels apart, dozens of times per
 * line; railings, window bars and door frames put a handful of very strong
 * edges tens of pixels apart. Edge COUNT alone cannot tell them apart, which is
 * how the first version of this reported a background handrail as a
 * lower-third caption at 0.88 confidence.
 */
function medianEdgeGap(buf: Buffer, base: number): { gap: number; count: number } {
  let prev = -1;
  const gaps: number[] = [];
  let count = 0;
  for (let x = 1; x < W; x++) {
    if (Math.abs(buf[base + x]! - buf[base + x - 1]!) > EDGE_T) {
      count++;
      if (prev >= 0) gaps.push(x - prev);
      prev = x;
    }
  }
  if (gaps.length === 0) return { gap: Infinity, count };
  gaps.sort((a, b) => a - b);
  return { gap: gaps[Math.floor(gaps.length / 2)]!, count };
}

/** Find the dominant text band in one grey frame, or null. */
function bandOf(buf: Buffer, off: number, H: number): TextBox | null {
  // Row edge counts from the horizontal gradient, but only for rows whose edge
  // SPACING looks like type. A row of bars scores zero here however strong it is.
  const rowCounts = new Int32Array(H);
  for (let y = 0; y < H; y++) {
    const base = off + y * W;
    const { gap, count } = medianEdgeGap(buf, base);
    rowCounts[y] = gap <= MAX_STROKE_GAP && count >= MIN_ROW_EDGES ? count : 0;
  }

  const rowMin = Math.floor(W * ROW_EDGE_FRACTION);
  // Close small gaps in the row mask before looking for runs. A line of text is
  // NOT uniformly edge-dense down its height: rows through the x-height are
  // busy, rows through counters and between ascenders are not. Without closing,
  // one caption line fragments into slivers and the tallest "run" comes out ~3px
  // — which then reports a caption as 1.7% of frame height instead of ~6%.
  const CLOSE_GAP = 3;
  const texty = new Uint8Array(H);
  for (let y = 0; y < H; y++) texty[y] = rowCounts[y]! >= rowMin ? 1 : 0;
  for (let y = 0; y < H; y++) {
    if (texty[y]) continue;
    // Bridge this row if a texty row sits within CLOSE_GAP on both sides.
    let before = false;
    let after = false;
    for (let k = 1; k <= CLOSE_GAP && y - k >= 0; k++) if (texty[y - k]) { before = true; break; }
    for (let k = 1; k <= CLOSE_GAP && y + k < H; k++) if (texty[y + k]) { after = true; break; }
    if (before && after) texty[y] = 1;
  }

  // Longest run of consecutive texty rows, scored by total edge energy so a
  // dense two-line caption beats a long faint run of busy background.
  let best: { start: number; end: number; score: number } | null = null;
  let runStart = -1;
  let runScore = 0;
  for (let y = 0; y <= H; y++) {
    const isTexty = y < H && texty[y] === 1;
    if (isTexty) {
      if (runStart < 0) {
        runStart = y;
        runScore = 0;
      }
      runScore += rowCounts[y]!;
    } else if (runStart >= 0) {
      const height = y - runStart;
      if (height / H <= MAX_BAND_H && (!best || runScore > best.score)) {
        best = { start: runStart, end: y, score: runScore };
      }
      runStart = -1;
    }
  }
  if (!best) return null;
  // A band only a pixel or two tall at this scale is noise, not type.
  if (best.end - best.start < 3) return null;

  // Horizontal extent: columns inside the band carrying edges.
  const colCounts = new Int32Array(W);
  for (let y = best.start; y < best.end; y++) {
    const base = off + y * W;
    for (let x = 1; x < W; x++) {
      if (Math.abs(buf[base + x]! - buf[base + x - 1]!) > EDGE_T) colCounts[x]!++;
    }
  }
  const colMin = Math.max(1, Math.floor((best.end - best.start) * 0.15));
  let x0 = -1;
  let x1 = -1;
  for (let x = 0; x < W; x++) {
    if (colCounts[x]! >= colMin) {
      if (x0 < 0) x0 = x;
      x1 = x;
    }
  }
  if (x0 < 0 || (x1 - x0) / W < MIN_BAND_W) return null;

  return {
    x: x0 / W,
    y: best.start / H,
    w: (x1 - x0) / W,
    h: (best.end - best.start) / H,
  };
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

/** Map a box centre onto the LayoutZone vocabulary. */
function zoneOf(box: TextBox): string {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  // Creator-specific zones win when the box sits in the classic caption band.
  if (cy >= 0.6 && cy <= 0.85 && box.w > 0.3) return "lower-third";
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

export async function detectTextLayout(
  input: string,
): Promise<TextLayout | null> {
  const decoded = await decodeStrip(input);
  if (!decoded) return null;
  const { buf: strip, h: H } = decoded;
  const frameBytes = W * H;
  const total = Math.min(Math.floor(strip.byteLength / frameBytes), MAX_FRAMES);
  if (total < 2) return null;

  const boxes: Array<TextBox | null> = [];
  for (let f = 0; f < total; f++) {
    boxes.push(bandOf(strip, f * frameBytes, H));
  }
  const found = boxes.filter((b): b is TextBox => b !== null);
  if (found.length === 0) return null;

  const presenceRate = found.length / total;

  // Stability across consecutive frames that BOTH had text — comparing against
  // empty frames would conflate "text moved" with "text was absent".
  const ious: number[] = [];
  for (let i = 1; i < boxes.length; i++) {
    const a = boxes[i - 1];
    const b = boxes[i];
    if (a && b) ious.push(iou(a, b));
  }
  const stability = ious.length ? ious.reduce((s, v) => s + v, 0) / ious.length : 0;

  const box: TextBox = {
    x: round(median(found.map((b) => b.x))),
    y: round(median(found.map((b) => b.y))),
    w: round(median(found.map((b) => b.w))),
    h: round(median(found.map((b) => b.h))),
  };

  // Movement reading. Text that vanishes and returns constantly while staying
  // in one place is word-by-word karaoke; text that stays put is a static
  // block; text that persists but drifts is animated.
  let movement: TextLayout["movement"];
  if (presenceRate < 0.15) movement = "none";
  else if (stability >= 0.75 && presenceRate > 0.8) movement = "static";
  else if (presenceRate < 0.75) movement = "per-word";
  else movement = "animated";

  // Narrow, frequently-reappearing text is a few words at a time; a wide
  // persistent band is a full line.
  const suggestedMaxWords =
    movement === "per-word" ? (box.w < 0.45 ? 2 : 3) : movement === "animated" ? 4 : 0;

  const cx = box.x + box.w / 2;
  const align = cx < 0.4 ? "left" : cx > 0.6 ? "right" : "center";

  // Regions in nearly every frame that are NOT the main band: logo bugs and
  // permanent plates. Detected as bands whose IoU with the median box is ~0.
  const persistent = found.filter((b) => iou(b, box) < 0.05);
  const persistentRegions =
    persistent.length / total > 0.6
      ? [
          {
            x: round(median(persistent.map((b) => b.x))),
            y: round(median(persistent.map((b) => b.y))),
            w: round(median(persistent.map((b) => b.w))),
            h: round(median(persistent.map((b) => b.h))),
          },
        ]
      : [];

  // Confidence: agreement between frames, tempered by how often text appeared
  // at all. A band seen in three frames out of a hundred is not a caption style.
  const confidence = round(
    Math.min(1, stability * 0.6 + Math.min(presenceRate * 2, 1) * 0.4),
  );

  return {
    box,
    zone: zoneOf(box),
    heightFraction: box.h,
    presenceRate: round(presenceRate),
    stability: round(stability),
    movement,
    suggestedMaxWords,
    align,
    persistentRegions,
    confidence,
    framesAnalyzed: total,
  };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
