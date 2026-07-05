/**
 * scope-math tests (vitest). Run from repo root:
 *   npx vitest run -c apps/web/components/scopes/vitest.scopes.config.ts
 *
 * Verifies the instrument math against hand-computed expectations:
 *  - histogram of a known 4-pixel image (bins land on exact levels),
 *  - parade columns of a horizontal gradient (each column peaks at its value),
 *  - vectorscope chroma angles of pure R/G/B/Cy/Mg/Yl land on the canonical
 *    broadcast graticule targets (within tolerance).
 */
import { describe, it, expect } from "vitest";
import {
  computeHistogram,
  computeParade,
  computeVectorscope,
  chromaAngleDeg,
  PARADE_BUCKETS,
} from "./scope-math";

/** Build an RGBA buffer from [r,g,b] triples (alpha forced 255). */
function rgba(pixels: Array<[number, number, number]>): Uint8ClampedArray {
  const out = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach(([r, g, b], i) => {
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = 255;
  });
  return out;
}

describe("computeHistogram", () => {
  it("bins a known 4-pixel image", () => {
    // Pixels: black, white, pure red(255,0,0), mid-gray(128,128,128).
    const data = rgba([
      [0, 0, 0],
      [255, 255, 255],
      [255, 0, 0],
      [128, 128, 128],
    ]);
    const h = computeHistogram(data, 4, 1);
    // Red channel: level 0 appears once (black) — wait: black R=0, gray R=128,
    // white R=255, red R=255 → level 0:1, 128:1, 255:2.
    expect(h.r[0]).toBe(1);
    expect(h.r[128]).toBe(1);
    expect(h.r[255]).toBe(2);
    // Green channel: black G=0, red G=0, gray G=128, white G=255 → 0:2,128:1,255:1
    expect(h.g[0]).toBe(2);
    expect(h.g[128]).toBe(1);
    expect(h.g[255]).toBe(1);
    // Blue channel same as green here.
    expect(h.b[0]).toBe(2);
    expect(h.b[255]).toBe(1);
    // Total per channel == pixel count.
    const sum = (a: Uint32Array) => a.reduce((s, v) => s + v, 0);
    expect(sum(h.r)).toBe(4);
    expect(sum(h.g)).toBe(4);
    // Luma of pure red = round(0.2126*255) = 54.
    expect(h.luma[54]).toBe(1);
    // Luma of white = floor(255*1.0) = 254 (float truncation via |0), black = 0,
    // gray(128) = floor(128) = 128.
    expect(h.luma[254]).toBe(1);
    expect(h.luma[0]).toBe(1);
    expect(h.luma[128]).toBe(1);
    expect(h.max).toBe(2); // red 255 bin
  });
});

describe("computeParade", () => {
  it("each column of a horizontal gradient peaks at its own value", () => {
    // 4-wide, 3-tall. Column x has gray value x*80 (0,80,160,240) in all rows.
    const w = 4;
    const hgt = 3;
    const px: Array<[number, number, number]> = [];
    for (let y = 0; y < hgt; y++) {
      for (let x = 0; x < w; x++) {
        const v = x * 80;
        px.push([v, v, v]);
      }
    }
    const par = computeParade(rgba(px), w, hgt);
    expect(par.cols).toBe(w);
    const B = PARADE_BUCKETS; // 128
    const scale = B / 256;
    for (let x = 0; x < w; x++) {
      const v = x * 80;
      const bucket = Math.min(B - 1, (v * scale) | 0);
      const base = x * B;
      // All 3 rows of this column sit in the same bucket → count 3.
      expect(par.r[base + bucket]).toBe(3);
      // Neighboring buckets are empty.
      if (bucket > 0) expect(par.r[base + bucket - 1]).toBe(0);
    }
    expect(par.max).toBe(3);
  });
});

describe("computeVectorscope chroma angles", () => {
  // Canonical broadcast vectorscope targets in our atan2(v,u) convention
  // (0deg = +x/east, CCW positive). Derived from the same Rec.601 matrix.
  const cases: Array<{ name: string; rgb: [number, number, number]; deg: number }> = [
    { name: "red", rgb: [255, 0, 0], deg: 108.6 },
    { name: "green", rgb: [0, 255, 0], deg: 231.6 },
    { name: "blue", rgb: [0, 0, 255], deg: 350.8 },
    { name: "cyan", rgb: [0, 255, 255], deg: 288.6 },
    { name: "magenta", rgb: [255, 0, 255], deg: 51.6 },
    { name: "yellow", rgb: [255, 255, 0], deg: 170.8 },
  ];

  for (const c of cases) {
    it(`${c.name} points at ~${c.deg}deg`, () => {
      const got = chromaAngleDeg(...c.rgb);
      // Angular distance, tolerant to a few degrees (graticule box width).
      let d = Math.abs(got - c.deg) % 360;
      if (d > 180) d = 360 - d;
      expect(d).toBeLessThan(4);
    });
  }

  it("pure red accumulates upper-left of center in the grid", () => {
    // 100 pure-red pixels → all land in one grid cell above+left of center.
    const px: Array<[number, number, number]> = Array.from(
      { length: 100 },
      () => [255, 0, 0] as [number, number, number],
    );
    const vs = computeVectorscope(rgba(px), 100, 1);
    // Find the single hot cell.
    let hot = -1;
    let hotCount = 0;
    for (let i = 0; i < vs.grid.length; i++) {
      if (vs.grid[i] > hotCount) {
        hotCount = vs.grid[i];
        hot = i;
      }
    }
    expect(hotCount).toBe(100);
    const size = vs.size;
    const gy = Math.floor(hot / size);
    const gx = hot % size;
    // Red target ~103.5deg → up (gy < center) and slightly left (gx < center).
    expect(gy).toBeLessThan(size / 2); // above center (up)
    expect(gx).toBeLessThan(size / 2); // left of center
  });
});
