import { FFMPEG_PATH } from "../media/ffmpeg.js";
import { spawn } from "node:child_process";

/**
 * M1 — dominant-color extraction in PURE Node (no new deps).
 *
 * ffmpeg-static decodes any image (png/jpg/webp/gif/svg-as-raster via the OG
 * image) to a small raw RGB buffer; we run a tiny k-means over the pixels to
 * rank the dominant colors. This is how the brand kit pulls exact colors out of
 * a logo / OG image when the HTML yields none.
 */

/** Decode an image buffer to downscaled raw RGB24 pixels via ffmpeg. */
export async function decodeToRgb(
  input: Buffer,
  size = 64,
): Promise<{ pixels: Uint8Array; count: number } | null> {
  try {
    // Read from stdin, scale down, output raw rgb24 frames to stdout.
    const res = await runFfmpegStdin(input, [
      "-i",
      "pipe:0",
      "-vf",
      `scale=${size}:${size}:force_original_aspect_ratio=decrease`,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ]);
    if (!res || res.length < 3) return null;
    const count = Math.floor(res.length / 3);
    return { pixels: new Uint8Array(res.buffer, res.byteOffset, count * 3), count };
  } catch {
    return null;
  }
}

/** runFfmpeg variant that pipes a Buffer to stdin (for pipe:0 input). */
function runFfmpegStdin(input: Buffer, args: string[]): Promise<Buffer | null> {
  return new Promise((resolvePromise) => {
    const proc = spawn(FFMPEG_PATH, args, {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    proc.stdout.on("data", (d: Buffer) => chunks.push(d));
    proc.on("error", () => resolvePromise(null));
    proc.on("close", () => resolvePromise(Buffer.concat(chunks)));
    proc.stdin.on("error", () => {});
    proc.stdin.write(input);
    proc.stdin.end();
  });
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

function hex({ r, g, b }: RGB): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** Perceived luminance 0..255. */
function luma({ r, g, b }: RGB): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Chroma proxy: max-min across channels (0 = grey). */
function chroma({ r, g, b }: RGB): number {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

/**
 * k-means over the RGB pixels → up to k ranked dominant colors (by cluster
 * weight), skipping near-transparent pixels (already dropped by rgb24) and
 * near-white/near-black extremes only when richer colors exist. Deterministic:
 * seeds are evenly spaced, fixed iteration count.
 */
export function dominantColors(
  pixels: Uint8Array,
  count: number,
  k = 6,
): string[] {
  if (count === 0) return [];
  const pts: RGB[] = [];
  // Sample up to ~4000 pixels for speed/determinism.
  const stride = Math.max(1, Math.floor(count / 4000));
  for (let i = 0; i < count; i += stride) {
    const o = i * 3;
    pts.push({ r: pixels[o]!, g: pixels[o + 1]!, b: pixels[o + 2]! });
  }
  if (pts.length === 0) return [];

  // Seed centroids evenly across the sorted-by-luma point list (spread).
  const sorted = [...pts].sort((a, b) => luma(a) - luma(b));
  const kk = Math.min(k, sorted.length);
  let centroids: RGB[] = [];
  for (let i = 0; i < kk; i++) {
    centroids.push({ ...sorted[Math.floor((i / kk) * sorted.length)]! });
  }

  const assign = new Array(pts.length).fill(0);
  for (let iter = 0; iter < 8; iter++) {
    for (let i = 0; i < pts.length; i++) {
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const dr = pts[i]!.r - centroids[c]!.r;
        const dg = pts[i]!.g - centroids[c]!.g;
        const db = pts[i]!.b - centroids[c]!.b;
        const d = dr * dr + dg * dg + db * db;
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      assign[i] = best;
    }
    const sums = centroids.map(() => ({ r: 0, g: 0, b: 0, n: 0 }));
    for (let i = 0; i < pts.length; i++) {
      const s = sums[assign[i]]!;
      s.r += pts[i]!.r;
      s.g += pts[i]!.g;
      s.b += pts[i]!.b;
      s.n++;
    }
    centroids = centroids.map((c, idx) => {
      const s = sums[idx]!;
      return s.n ? { r: s.r / s.n, g: s.g / s.n, b: s.b / s.n } : c;
    });
  }

  // Weight = cluster size. Rank by weight, but promote chromatic (non-grey)
  // colors slightly so a brand's accent isn't buried under white/grey.
  const weights = centroids.map(() => 0);
  for (let i = 0; i < pts.length; i++) weights[assign[i]]!++;
  const ranked = centroids
    .map((c, i) => ({ c, w: weights[i]! * (1 + chroma(c) / 255) }))
    .filter((x) => x.w > 0)
    .sort((a, b) => b.w - a.w);

  // Dedupe near-identical hexes.
  const out: string[] = [];
  for (const { c } of ranked) {
    const h = hex(c);
    if (!out.some((o) => colorDist(o, h) < 24)) out.push(h);
  }
  return out;
}

function colorDist(a: string, b: string): number {
  const pa = parseHex(a);
  const pb = parseHex(b);
  if (!pa || !pb) return Infinity;
  return Math.sqrt(
    (pa.r - pb.r) ** 2 + (pa.g - pb.g) ** 2 + (pa.b - pb.b) ** 2,
  );
}

export function parseHex(h: string): RGB | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(h.trim());
  if (m) {
    const n = parseInt(m[1]!, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }
  const m3 = /^#?([0-9a-f]{3})$/i.exec(h.trim());
  if (m3) {
    const s = m3[1]!;
    return {
      r: parseInt(s[0]! + s[0]!, 16),
      g: parseInt(s[1]! + s[1]!, 16),
      b: parseInt(s[2]! + s[2]!, 16),
    };
  }
  return null;
}

export { luma, chroma, hex, runFfmpegStdin };
