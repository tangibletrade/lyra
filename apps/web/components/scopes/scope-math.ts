/**
 * scope-math — pure, dependency-free instrument math for the color scopes.
 *
 * These functions run inside the scope Web Worker (see scope-worker.ts) but are
 * kept in a plain module with no DOM/worker references so they can be unit
 * tested directly in node/vitest. All inputs are raw RGBA byte arrays (the
 * shape of ImageData.data): [r,g,b,a, r,g,b,a, ...].
 *
 * Everything here is O(pixels) single-pass and allocation-light. The caller
 * downsamples to <=256x144 before handing us data, so the arrays are small.
 */

export interface HistogramResult {
  /** 256 bins per channel, counts of pixels at each 8-bit level. */
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  /** Luma (Rec.709) histogram, 256 bins. */
  luma: Uint32Array;
  /** Max bin count across all channels — for normalizing the draw. */
  max: number;
}

/**
 * Overlaid RGB histogram: count pixels per 8-bit level, per channel, plus a
 * Rec.709 luma channel. Alpha is ignored (fully-transparent pixels still
 * counted — the compositor already flattened onto black for our sampling).
 */
export function computeHistogram(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): HistogramResult {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);
  const n = width * height;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const R = data[o];
    const G = data[o + 1];
    const B = data[o + 2];
    r[R]++;
    g[G]++;
    b[B]++;
    // Rec.709 luma, rounded to a bin.
    const y = (0.2126 * R + 0.7152 * G + 0.0722 * B) | 0;
    luma[y < 0 ? 0 : y > 255 ? 255 : y]++;
  }
  let max = 0;
  for (let i = 0; i < 256; i++) {
    if (r[i] > max) max = r[i];
    if (g[i] > max) max = g[i];
    if (b[i] > max) max = b[i];
  }
  return { r, g, b, luma, max };
}

export interface ParadeResult {
  /** Columns of the source image (== sampled width). */
  cols: number;
  /**
   * Density buckets per channel: cols * BUCKETS entries, row-major by column.
   * Index = col * BUCKETS + bucket, bucket = intensity mapped to [0,BUCKETS).
   * Value = count of pixels in that column at that intensity band.
   */
  r: Uint16Array;
  g: Uint16Array;
  b: Uint16Array;
  buckets: number;
  /** Peak density across all channels/columns — for tone-mapping the draw. */
  max: number;
}

export const PARADE_BUCKETS = 128;

/**
 * RGB parade: for each image COLUMN, accumulate a per-channel intensity
 * histogram (density). x = column, y = intensity, brightness = count. This is
 * the classic waveform/parade representation: vertical smear of where a
 * column's pixels sit on the 0..255 scale.
 */
export function computeParade(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  buckets = PARADE_BUCKETS,
): ParadeResult {
  const r = new Uint16Array(width * buckets);
  const g = new Uint16Array(width * buckets);
  const b = new Uint16Array(width * buckets);
  const scale = buckets / 256;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const o = row + x * 4;
      const base = x * buckets;
      const br = (data[o] * scale) | 0;
      const bg = (data[o + 1] * scale) | 0;
      const bb = (data[o + 2] * scale) | 0;
      r[base + (br >= buckets ? buckets - 1 : br)]++;
      g[base + (bg >= buckets ? buckets - 1 : bg)]++;
      b[base + (bb >= buckets ? buckets - 1 : bb)]++;
    }
  }
  let max = 0;
  for (let i = 0; i < r.length; i++) {
    if (r[i] > max) max = r[i];
    if (g[i] > max) max = g[i];
    if (b[i] > max) max = b[i];
  }
  return { cols: width, r, g, b, buckets, max };
}

export interface VectorscopeResult {
  /** Square accumulation grid, size x size, row-major. Value = hit count. */
  grid: Uint32Array;
  size: number;
  /** Peak accumulation — for tone-mapping. */
  max: number;
}

export const VECTORSCOPE_SIZE = 256;

/**
 * Vectorscope: plot each pixel's chroma (Cb, Cr from Rec.601) on a UV plane.
 * Center = neutral gray; angle = hue; radius = saturation. We accumulate hits
 * into a square grid so overlapping points build phosphor density.
 *
 * Mapping (matches how we draw the graticule):
 *   Cb-0.5 → +x (right), Cr-0.5 → -y (up), so pure Red lands upper-left toward
 *   the R box at ~103.5° (standard vectorscope orientation), etc. We return the
 *   raw grid; the renderer overlays the graticule. Angles are validated in the
 *   unit tests against the canonical broadcast targets.
 */
export function computeVectorscope(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  size = VECTORSCOPE_SIZE,
): VectorscopeResult {
  const grid = new Uint32Array(size * size);
  const n = width * height;
  const half = size / 2;
  // Radius scale: full-scale chroma (|Cb-0.5| or |Cr-0.5| up to 0.5) maps to
  // ~0.9 of the half-size so the primaries sit near the graticule ring.
  const rScale = half * 1.8;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const R = data[o] / 255;
    const G = data[o + 1] / 255;
    const B = data[o + 2] / 255;
    // Rec.601 Cb/Cr, centered at 0.5.
    const cb = -0.168736 * R - 0.331264 * G + 0.5 * B + 0.5;
    const cr = 0.5 * R - 0.418688 * G - 0.081312 * B + 0.5;
    const u = cb - 0.5;
    const v = cr - 0.5;
    // Screen coords: +u → right, +v (more red) → up.
    const px = (half + u * rScale) | 0;
    const py = (half - v * rScale) | 0;
    if (px >= 0 && px < size && py >= 0 && py < size) {
      grid[py * size + px]++;
    }
  }
  let max = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] > max) max = grid[i];
  return { grid, size, max };
}

/**
 * Utility for tests: the angle (degrees, 0° = +x axis / east, CCW positive) at
 * which a pure color's chroma vector points on our UV plane. Mirrors the math
 * in computeVectorscope. Skin-tone line sits at ~123° in this convention
 * (I/Q "flesh line"). Primaries: Red≈103°, Blue≈? etc — asserted in tests.
 */
export function chromaAngleDeg(R: number, G: number, B: number): number {
  const r = R / 255;
  const g = G / 255;
  const b = B / 255;
  const u = -0.168736 * r - 0.331264 * g + 0.5 * b; // cb - 0.5
  const v = 0.5 * r - 0.418688 * g - 0.081312 * b; // cr - 0.5
  // Screen: +u right, +v up → standard math angle atan2(v, u).
  let deg = (Math.atan2(v, u) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  return deg;
}
