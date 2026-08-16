import { runFfmpeg } from "../media/ffmpeg.js";

/**
 * Dominant-colour extraction for reference-driven styling.
 *
 * A reference video is supposed to steer how the edit *looks*, but nothing was
 * ever derived from its pixels — the style report only ever described it in
 * words. This samples frames and reduces them to a small palette, plus the three
 * roles a CaptionStyle actually needs (background / text / accent), so the
 * reference can drive caption colour the same way a brand kit does.
 *
 * Deliberately model-free: ffmpeg decodes a handful of tiny frames and the
 * quantisation is plain arithmetic, so this costs milliseconds and adds no
 * download. It runs inside the existing vision stage.
 */

export interface Palette {
  /** Most prominent colours, most common first (hex). */
  colors: string[];
  /** Darkest prominent colour — reads as the ground/stroke. */
  background: string;
  /** Highest-contrast colour against `background` — reads as body text. */
  text: string;
  /** Most saturated colour that is not the background — the highlight. */
  accent: string;
}

/**
 * A reference's overall "look" reduced to four scalars — the picture-grading
 * counterpart to `Palette`'s caption roles. Measured from the same rgb24
 * samples so a caller can compare a reference and a placed clip cheaply
 * without decoding twice (see ai/grade-ops.ts).
 */
export interface GradeProfile {
  /** Mean relative luminance across sampled pixels, 0 (black) – 1 (white). */
  luma: number;
  /** RMS contrast: stddev of per-pixel luma — tonal spread, not just range. */
  contrast: number;
  /** Mean chroma ((max−min channel)/255) — how colourful the shot is. */
  saturation: number;
  /** Warm/cool balance: mean (r−b)/255. Positive = warm, negative = cool. */
  warmth: number;
}

/** Frames are decoded this wide; colour is all we want, so tiny is plenty. */
const SAMPLE_WIDTH = 64;
/** Bits per channel kept when bucketing (5 → 32 levels → 32768 buckets). */
const BITS = 5;
const LEVELS = 1 << BITS;
/** Minimum squared RGB distance between two reported palette entries. */
const MIN_SEPARATION_SQ = 60 * 60;
const MAX_COLORS = 6;

/** Decode one frame at `t` as raw rgb24 bytes. */
async function sampleFrame(input: string, t: number): Promise<Buffer | null> {
  try {
    const { stdout } = await runFfmpeg([
      "-ss",
      String(Math.max(0, t)),
      "-i",
      input,
      "-frames:v",
      "1",
      "-vf",
      `scale=${SAMPLE_WIDTH}:-2`,
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ]);
    return stdout.byteLength >= 3 ? stdout : null;
  } catch {
    return null; // unextractable frame — the caller just uses fewer samples
  }
}

/**
 * Build a palette from frames sampled at `timestamps`. Returns null when no
 * frame could be decoded, so callers can record "skipped" rather than invent a
 * palette (an invented one would silently restyle the user's captions).
 */
export async function extractPalette(
  input: string,
  timestamps: number[],
): Promise<Palette | null> {
  // bucket key -> {count, r, g, b} accumulating true colour sums for the mean.
  const buckets = new Map<
    number,
    { n: number; r: number; g: number; b: number }
  >();

  for (const t of timestamps) {
    const buf = await sampleFrame(input, t);
    if (!buf) continue;
    const px = Math.floor(buf.byteLength / 3);
    for (let i = 0; i < px; i++) {
      const r = buf[i * 3]!;
      const g = buf[i * 3 + 1]!;
      const b = buf[i * 3 + 2]!;
      const key =
        ((r >> (8 - BITS)) << (BITS * 2)) |
        ((g >> (8 - BITS)) << BITS) |
        (b >> (8 - BITS));
      const cur = buckets.get(key);
      if (cur) {
        cur.n++;
        cur.r += r;
        cur.g += g;
        cur.b += b;
      } else {
        buckets.set(key, { n: 1, r, g, b });
      }
    }
  }
  if (buckets.size === 0) return null;

  // Bucket means, most populous first.
  const ranked = [...buckets.values()]
    .map((v) => ({
      n: v.n,
      rgb: [
        Math.round(v.r / v.n),
        Math.round(v.g / v.n),
        Math.round(v.b / v.n),
      ] as [number, number, number],
    }))
    .sort((a, b) => b.n - a.n);

  // Keep prominent colours that are visually distinct from those already kept,
  // so a gradient does not fill the palette with six near-identical greys.
  const kept: Array<{ n: number; rgb: [number, number, number] }> = [];
  for (const cand of ranked) {
    if (kept.length >= MAX_COLORS) break;
    if (kept.every((k) => distSq(k.rgb, cand.rgb) >= MIN_SEPARATION_SQ)) {
      kept.push(cand);
    }
  }
  if (kept.length === 0) kept.push(ranked[0]!);

  const background = kept.reduce((lo, c) =>
    luma(c.rgb) < luma(lo.rgb) ? c : lo,
  ).rgb;
  const text = kept.reduce((hi, c) =>
    contrast(c.rgb, background) > contrast(hi.rgb, background) ? c : hi,
  ).rgb;
  // The accent becomes the active-word highlight, drawn against the background
  // as a stroke — so saturation alone is the wrong test. The most saturated
  // colour in a warm, dark reference is often a near-black brown, which is
  // vivid on paper and invisible on screen. Score colour AND legibility, and
  // require real contrast before using it at all.
  const MIN_ACCENT_CONTRAST = 3;
  const MIN_ACCENT_CHROMA = 0.12;
  const accentCand = kept
    .filter(
      (c) =>
        distSq(c.rgb, background) >= MIN_SEPARATION_SQ &&
        contrast(c.rgb, background) >= MIN_ACCENT_CONTRAST &&
        chroma(c.rgb) >= MIN_ACCENT_CHROMA,
    )
    // Among legible, genuinely coloured candidates, prefer the most colourful.
    .sort((a, b) => chroma(b.rgb) - chroma(a.rgb))[0];
  // Fall back to `text` when the reference is essentially monochrome — a grey
  // "accent" reads as a bug, whereas reusing the text colour reads as a choice.
  const accent = accentCand ? accentCand.rgb : text;

  return {
    colors: kept.map((k) => hex(k.rgb)),
    background: hex(background),
    text: hex(text),
    accent: hex(accent),
  };
}

/**
 * Build a grade profile from frames sampled at `timestamps` — the same
 * decode path `extractPalette` uses, just reduced to scalars instead of
 * bucketed into a swatch list. Returns null when no frame could be decoded,
 * mirroring `extractPalette`'s "skip, don't invent" contract.
 */
export async function extractGradeProfile(
  input: string,
  timestamps: number[],
): Promise<GradeProfile | null> {
  let n = 0;
  let lumaSum = 0;
  let lumaSqSum = 0;
  let chromaSum = 0;
  let warmthSum = 0;

  for (const t of timestamps) {
    const buf = await sampleFrame(input, t);
    if (!buf) continue;
    const px = Math.floor(buf.byteLength / 3);
    for (let i = 0; i < px; i++) {
      const rgb: [number, number, number] = [
        buf[i * 3]!,
        buf[i * 3 + 1]!,
        buf[i * 3 + 2]!,
      ];
      const l = luma(rgb);
      lumaSum += l;
      lumaSqSum += l * l;
      chromaSum += chroma(rgb);
      warmthSum += (rgb[0] - rgb[2]) / 255;
      n++;
    }
  }
  if (n === 0) return null;

  const meanLuma = lumaSum / n;
  // RMS contrast — the stddev of the luma distribution, not max−min. A shot
  // with a couple of blown highlights over otherwise flat mid-tones should
  // read as LOW contrast, which only the spread of the whole distribution
  // captures; max−min would call that shot high-contrast on one hot pixel.
  const variance = Math.max(0, lumaSqSum / n - meanLuma * meanLuma);

  return {
    luma: round4(meanLuma),
    contrast: round4(Math.sqrt(variance)),
    saturation: round4(chromaSum / n),
    warmth: round4(warmthSum / n),
  };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/* --------------------------------- colour --------------------------------- */

function hex([r, g, b]: [number, number, number]): string {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

function distSq(
  a: [number, number, number],
  b: [number, number, number],
): number {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return dr * dr + dg * dg + db * db;
}

/** Relative luminance (sRGB, gamma-corrected) — 0 black, 1 white. */
function luma([r, g, b]: [number, number, number]): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** WCAG contrast ratio between two colours (1–21). */
function contrast(
  a: [number, number, number],
  b: [number, number, number],
): number {
  const la = luma(a);
  const lb = luma(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * Chroma (max−min channel), 0–1 — "how much colour is here".
 *
 * NOT HSL saturation, which divides by `2−max−min` and so explodes near white:
 * #fdfcf3 scores 0.71 HSL saturation despite being off-white, which beat a
 * genuinely blue #9cabe4 (0.57) and made every accent come out white — the
 * highlight ended up identical to the fill. Chroma rates that off-white at 0.04
 * and the blue at 0.28, which is what the eye agrees with.
 */
function chroma([r, g, b]: [number, number, number]): number {
  return (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
}

/** Unused levels guard — keeps BITS/LEVELS honest if someone edits BITS. */
export const PALETTE_BUCKET_LEVELS = LEVELS;
