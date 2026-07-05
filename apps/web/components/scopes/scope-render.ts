/**
 * scope-render — draws computed scope data onto 2D canvases with the Lyra
 * "broadcast instrument" look: warm-black field, faint graticule hairlines,
 * muted broadcast channel tints (NOT saturated web RGB), mono micro-labels,
 * and zero glow/blur. Traces are additive-composited so overlapping density
 * builds a phosphor accumulation, but with a hard ceiling (no bloom).
 *
 * All draws take a raw CanvasRenderingContext2D already scaled to devicePixel-
 * ratio by the caller; `w`/`h` are CSS pixels (logical drawing size).
 */
import type {
  HistogramResult,
  ParadeResult,
  VectorscopeResult,
} from "./scope-math";

/* ---- palette (muted broadcast, read from tokens where practical) --------- */
// Channel tints: desaturated so no single channel screams "web red". These are
// deliberately dimmed toward the phosphor family.
const CH = {
  r: "rgba(232, 110, 110, 0.85)",
  g: "rgba(110, 214, 150, 0.85)",
  b: "rgba(120, 160, 232, 0.85)",
  luma: "rgba(168, 179, 174, 0.7)", // --ink-1-ish
};
const FIELD = "#0b0d0c"; // --bg-0
const GRAT = "rgba(55, 64, 60, 0.55)"; // --line-1 @ low alpha — hairline graticule
const GRAT_STRONG = "rgba(55, 64, 60, 0.85)";
const LABEL = "rgba(108, 119, 114, 0.9)"; // --ink-2
const ACCENT = "#46d48c"; // --accent phosphor

const MONO =
  '10px var(--font-mono, ui-monospace, "SF Mono", Consolas, monospace)';

function clearField(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = FIELD;
  ctx.fillRect(0, 0, w, h);
}

/* ============================ Histogram ================================== */
export function drawHistogram(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  hist: HistogramResult,
  opts: { log: boolean; luma: boolean },
) {
  clearField(ctx, w, h);
  const pad = 0.5;
  const innerH = h - 12; // leave a strip for labels
  // Graticule: vertical quartile hairlines at 0/64/128/192/255.
  ctx.strokeStyle = GRAT;
  ctx.lineWidth = 1;
  ctx.font = MONO;
  ctx.fillStyle = LABEL;
  ctx.textBaseline = "bottom";
  for (const level of [0, 64, 128, 192, 255]) {
    const x = Math.round((level / 255) * (w - 1)) + pad;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, innerH);
    ctx.stroke();
  }
  ctx.textAlign = "left";
  ctx.fillText("0", 2, h - 1);
  ctx.textAlign = "center";
  ctx.fillText("128", w / 2, h - 1);
  ctx.textAlign = "right";
  ctx.fillText("255", w - 2, h - 1);

  const max = hist.max || 1;
  const norm = (v: number) =>
    opts.log ? Math.log1p(v) / Math.log1p(max) : v / max;

  const plot = (bins: Uint32Array, color: string) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * (w - 1) + pad;
      const y = innerH - norm(bins[i]) * (innerH - 2);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };

  // Additive channel traces for phosphor overlap.
  ctx.globalCompositeOperation = "lighter";
  plot(hist.r, CH.r);
  plot(hist.g, CH.g);
  plot(hist.b, CH.b);
  if (opts.luma) plot(hist.luma, CH.luma);
  ctx.globalCompositeOperation = "source-over";
}

/* ============================ RGB Parade ================================= */
export function drawParade(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  par: ParadeResult,
) {
  clearField(ctx, w, h);
  const gap = 6;
  const panelW = (w - gap * 2) / 3;
  const innerH = h - 12;
  const channels: Array<{ bins: Uint16Array; rgb: [number, number, number] }> = [
    { bins: par.r, rgb: [232, 110, 110] },
    { bins: par.g, rgb: [110, 214, 150] },
    { bins: par.b, rgb: [120, 160, 232] },
  ];
  const max = par.max || 1;
  const logMax = Math.log1p(max);

  ctx.font = MONO;
  ctx.textBaseline = "bottom";
  ctx.textAlign = "center";

  for (let ci = 0; ci < 3; ci++) {
    const ox = ci * (panelW + gap);
    // Graticule: 0/25/50/75/100% horizontal hairlines.
    ctx.strokeStyle = GRAT;
    ctx.lineWidth = 1;
    for (let q = 0; q <= 4; q++) {
      const y = Math.round((q / 4) * (innerH - 1)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(ox, y);
      ctx.lineTo(ox + panelW, y);
      ctx.stroke();
    }
    // Density render: per column, per bucket, brightness = log(count).
    const { bins, rgb } = channels[ci];
    const buckets = par.buckets;
    const img = ctx.createImageData(Math.max(1, Math.round(panelW)), Math.round(innerH));
    const iw = img.width;
    const ih = img.height;
    for (let px = 0; px < iw; px++) {
      // Map panel pixel column → source column.
      const srcCol = Math.min(par.cols - 1, Math.floor((px / iw) * par.cols));
      const base = srcCol * buckets;
      for (let py = 0; py < ih; py++) {
        // py=0 top → intensity 255; py=ih-1 bottom → intensity 0.
        const bucket = Math.min(
          buckets - 1,
          Math.floor(((ih - 1 - py) / (ih - 1)) * (buckets - 1)),
        );
        const count = bins[base + bucket];
        if (count === 0) continue;
        const a = Math.min(1, Math.log1p(count) / logMax);
        const o = (py * iw + px) * 4;
        img.data[o] = rgb[0];
        img.data[o + 1] = rgb[1];
        img.data[o + 2] = rgb[2];
        img.data[o + 3] = Math.round(a * 235);
      }
    }
    ctx.putImageData(img, Math.round(ox), 0);
    // Channel label.
    ctx.fillStyle = LABEL;
    ctx.fillText(["R", "G", "B"][ci], ox + panelW / 2, h - 1);
  }
}

/* ============================ Vectorscope =============================== */
// Graticule target boxes (angle in our atan2(v,u) convention, radius as a
// fraction of the plot radius at 75% bars ~ 0.75). Angles validated in tests.
const VS_TARGETS: Array<{ label: string; deg: number }> = [
  { label: "R", deg: 108.6 },
  { label: "Mg", deg: 51.6 },
  { label: "B", deg: 350.8 },
  { label: "Cy", deg: 288.6 },
  { label: "G", deg: 231.6 },
  { label: "Yl", deg: 170.8 },
];
// Skin-tone / flesh "I" line at ~123° from +x in this convention (sits between
// the Red and Yellow targets — verified in scope-math.test.ts).
const SKIN_DEG = 123;

export function drawVectorscope(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  vs: VectorscopeResult,
) {
  clearField(ctx, w, h);
  const cx = w / 2;
  const cy = h / 2;
  const radius = Math.min(w, h) / 2 - 10;

  // Graticule rings (25/50/75/100%).
  ctx.strokeStyle = GRAT;
  ctx.lineWidth = 1;
  for (const f of [0.25, 0.5, 0.75, 1]) {
    ctx.beginPath();
    ctx.arc(cx, cy, radius * f, 0, Math.PI * 2);
    ctx.stroke();
  }
  // Crosshair.
  ctx.beginPath();
  ctx.moveTo(cx - radius, cy);
  ctx.lineTo(cx + radius, cy);
  ctx.moveTo(cx, cy - radius);
  ctx.lineTo(cx, cy + radius);
  ctx.stroke();

  // Skin-tone line (accent, dashed hairline).
  ctx.save();
  ctx.strokeStyle = "rgba(70, 212, 140, 0.5)";
  ctx.setLineDash([3, 3]);
  const sa = (SKIN_DEG * Math.PI) / 180;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(sa) * radius, cy - Math.sin(sa) * radius);
  ctx.stroke();
  ctx.restore();

  // Primary / secondary target boxes.
  ctx.font = MONO;
  ctx.fillStyle = LABEL;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const t of VS_TARGETS) {
    const a = (t.deg * Math.PI) / 180;
    const tr = radius * 0.75; // 75% bars target ring
    const tx = cx + Math.cos(a) * tr;
    const ty = cy - Math.sin(a) * tr;
    ctx.strokeStyle = GRAT_STRONG;
    ctx.strokeRect(tx - 4, ty - 4, 8, 8);
    ctx.fillText(t.label, tx, ty - 10);
  }

  // Accumulated points — phosphor trace in accent, additive.
  const max = vs.max || 1;
  const logMax = Math.log1p(max);
  const size = vs.size;
  // Draw into a temp ImageData sized to the plot bounding box for speed.
  const boxSize = Math.round(radius * 2);
  const img = ctx.createImageData(boxSize, boxSize);
  const scale = boxSize / size;
  // accent rgb ~ (70,212,140)
  for (let gy = 0; gy < size; gy++) {
    for (let gx = 0; gx < size; gx++) {
      const count = vs.grid[gy * size + gx];
      if (count === 0) continue;
      const a = Math.min(1, Math.log1p(count) / logMax);
      const px = (gx * scale) | 0;
      const py = (gy * scale) | 0;
      const o = (py * boxSize + px) * 4;
      // Additive: brighten toward accent.
      img.data[o] = 70;
      img.data[o + 1] = 212;
      img.data[o + 2] = 140;
      img.data[o + 3] = Math.max(img.data[o + 3], Math.round(a * 230));
    }
  }
  // putImageData writes pixels directly (ignores composite op); the field is
  // already black and trace pixels carry their own alpha, so this reads as a
  // phosphor accumulation without any glow/bloom.
  ctx.putImageData(img, Math.round(cx - radius), Math.round(cy - radius));
  void ACCENT;
}
