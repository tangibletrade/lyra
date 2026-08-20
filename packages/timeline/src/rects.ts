import { interpolateKeyframes } from "./animation.js";
import type { Item } from "./schema.js";

/**
 * Pure rectangle geometry for "is this thing covering that thing?" questions.
 *
 * This is the shared core behind two callers that used to be unrelated:
 *   - apps/web/components/preview-overlays/collision.ts — timeline items vs.
 *     PLATFORM UI chrome (the TikTok action rail, the caption strip, …),
 *   - apps/engine/src/ai/occlusion.ts — timeline graphics vs. DETECTED SUBJECTS
 *     in the rendered frame.
 * Both need exactly the same two things: the axis-aligned box an item occupies
 * at a given time, and the overlap between two boxes. Only one of them is
 * fiddly (the item box), and it is the one that was already tested, so it lives
 * here once instead of being re-derived per caller.
 *
 * COORDINATES. Everything here is NORMALIZED to the canvas: x0/x1 are fractions
 * of the canvas width, y0/y1 fractions of its height, origin top-left. Values
 * are deliberately NOT clamped to [0,1] — an item pushed off-canvas has a box
 * that extends past the edge, and clamping it would silently turn "half of this
 * title is off-screen" into "this title is fine". Normalized (rather than pixel)
 * coordinates are the common currency because the engine side compares against
 * detector output, which is normalized, while the web side compares against
 * fractional platform rects; a pixel-space core would force one of them to
 * convert twice.
 *
 * TRANSFORM SEMANTICS — matched to packages/compositions/src/render-item.tsx:
 *   The item's box is the FULL CANVAS (width×height) placed at left:0,top:0,
 *   then CSS-transformed `translate(x,y) scale(s) rotate(r)` with
 *   transformOrigin `center center`; the item's actual content is CENTERED
 *   inside that box (flex center). So:
 *     - the item's *base content box* is centered on the canvas center,
 *     - `scale` scales the box about the canvas center,
 *     - `x`/`y` translate it by a pixel offset AFTER scaling (top-left origin,
 *       i.e. a raw pixel translation — same as CSS translate()).
 *   Rotation is ignored for the AABB (we widen conservatively instead — a
 *   rotated box's AABB only grows, and occlusion is a "might be hidden" hint).
 *
 * BASE CONTENT BOX per item type (pre-transform, centered on canvas center):
 *   - video / image / motionGraphic: the full canvas (they fill by default).
 *   - shape: 40% of the canvas, centered (matches ShapeItemView's default box;
 *     line/arrow use their explicit points' bbox when present).
 *   - text: estimated from fontSize + text length (conservative — see below).
 *   - caption: a bottom-anchored band (captions sit low by convention); we
 *     approximate a wide band in the lower third.
 *
 * The canvas dimensions are still parameters even though the output is
 * normalized, because two of the base boxes (text and, via `points`, shape) are
 * defined in PIXELS and only become a fraction of the canvas once you know how
 * big the canvas is. A 64px caption is most of a 320px-wide canvas and a rounding
 * error on a 4K one.
 */

/** An axis-aligned box in normalized canvas coordinates (0..1, top-left origin). */
export interface NormBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** True if two axis-aligned boxes overlap (touching edges count as overlap). */
export function rectsOverlap(a: NormBox, b: NormBox): boolean {
  return a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;
}

/** Overlap area of two boxes, in normalized units² (0 if disjoint). */
export function overlapArea(a: NormBox, b: NormBox): number {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  return ix * iy;
}

/** Area of a box in normalized units² (0 for a degenerate/inverted box). */
export function areaOf(b: NormBox): number {
  return Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
}

/**
 * Fraction of `target` that `by` covers, in [0,1]. Note the asymmetry: this
 * answers "how much of the FACE is hidden", not "how much of the graphic is
 * spent on the face" — a full-canvas lower-third covering a small head scores
 * ~1.0 here and ~0.02 the other way round, and only the first one is the
 * question worth asking. Returns 0 when `target` has no area.
 */
export function coverageOf(target: NormBox, by: NormBox): number {
  const area = areaOf(target);
  if (area <= 0) return 0;
  return overlapArea(target, by) / area;
}

/** Resolve a keyframable numeric transform prop at item-local time, else fallback. */
function kf(item: Item, property: string, localTime: number, fallback: number): number {
  const v = interpolateKeyframes(item.keyframes, property, localTime);
  return v ?? fallback;
}

interface ResolvedTransform {
  x: number;
  y: number;
  scale: number;
  rotation: number;
}

function resolveTransform(item: Item, localTime: number): ResolvedTransform {
  const base =
    "transform" in item && (item as { transform?: unknown }).transform
      ? (item as { transform: ResolvedTransform }).transform
      : { x: 0, y: 0, scale: 1, rotation: 0 };
  return {
    x: kf(item, "transform.x", localTime, base.x ?? 0),
    y: kf(item, "transform.y", localTime, base.y ?? 0),
    scale: kf(item, "transform.scale", localTime, base.scale ?? 1),
    rotation: kf(item, "transform.rotation", localTime, base.rotation ?? 0),
  };
}

/** A pixel-space rect, used only inside this module for the base-box maths. */
interface PxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Estimate a text item's un-transformed content box (centered on canvas
 * center). Conservative: uses ~0.58×fontSize per char for width and 1.2×
 * fontSize per line for height, and never smaller than a single glyph.
 */
function textBaseBox(
  item: Extract<Item, { type: "text" }>,
  canvasW: number,
  canvasH: number,
): PxRect {
  const fontSize = item.fontSize || 48;
  const lines = (item.text || "").split("\n");
  const longest = lines.reduce((m, l) => Math.max(m, l.length), 1);
  const w = Math.min(canvasW, Math.max(fontSize, longest * fontSize * 0.58));
  const h = Math.max(fontSize * 1.2, lines.length * fontSize * 1.2);
  return { x: (canvasW - w) / 2, y: (canvasH - h) / 2, w, h };
}

/** Un-transformed (base) content box for an item, centered on the canvas. */
function baseBox(item: Item, canvasW: number, canvasH: number): PxRect {
  switch (item.type) {
    case "video":
    case "image":
    case "motionGraphic":
      // These fill the canvas by default.
      return { x: 0, y: 0, w: canvasW, h: canvasH };
    case "shape": {
      const pts = (item as { points?: { x: number; y: number }[] }).points;
      const shape = (item as { shape?: string }).shape;
      if ((shape === "line" || shape === "arrow") && pts && pts.length >= 2) {
        const xs = pts.map((p) => p.x);
        const ys = pts.map((p) => p.y);
        const minX = Math.min(...xs);
        const minY = Math.min(...ys);
        const w = Math.max(1, Math.max(...xs) - minX);
        const h = Math.max(1, Math.max(...ys) - minY);
        return { x: minX, y: minY, w, h };
      }
      // Default box: centered, 40% of canvas (matches ShapeItemView).
      const bw = canvasW * 0.4;
      const bh = canvasH * 0.4;
      return { x: (canvasW - bw) / 2, y: (canvasH - bh) / 2, w: bw, h: bh };
    }
    case "text":
      return textBaseBox(item as Extract<Item, { type: "text" }>, canvasW, canvasH);
    case "caption": {
      // Captions conventionally sit in the lower third, spanning most width.
      const w = canvasW * 0.9;
      const h = canvasH * 0.18;
      return { x: (canvasW - w) / 2, y: canvasH * 0.72, w, h };
    }
    default:
      // audio and anything non-visual: no on-canvas box.
      return { x: 0, y: 0, w: 0, h: 0 };
  }
}

/** Item types that put pixels on the canvas at all. */
export const VISUAL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "video",
  "image",
  "text",
  "shape",
  "caption",
  "motionGraphic",
]);

/**
 * Compute the transformed AABB (NORMALIZED to the canvas) for an item at the
 * given timeline time. Returns null for non-visual items, items not active at
 * that time, and degenerate boxes. `scale` scales the base box about the CANVAS
 * CENTER; then (x,y) translate it. Rotation widens the AABB about its own
 * center conservatively.
 */
export function itemBoxAtTime(
  item: Item,
  timelineSeconds: number,
  canvasW: number,
  canvasH: number,
): NormBox | null {
  if (!VISUAL_ITEM_TYPES.has(item.type)) return null;
  if (timelineSeconds < item.start || timelineSeconds >= item.end) return null;
  if (!(canvasW > 0) || !(canvasH > 0)) return null;

  const localTime = timelineSeconds - item.start;
  const t = resolveTransform(item, localTime);
  const box = baseBox(item, canvasW, canvasH);
  if (box.w <= 0 || box.h <= 0) return null;

  const cx = canvasW / 2;
  const cy = canvasH / 2;
  const s = t.scale > 0 ? t.scale : 1;

  // Scale each corner about the canvas center, then translate by (x,y).
  let x = cx + (box.x - cx) * s + t.x;
  let y = cy + (box.y - cy) * s + t.y;
  let w = box.w * s;
  let h = box.h * s;

  // Conservative rotation widening: expand the AABB about its own center.
  const rot = ((t.rotation % 360) + 360) % 360;
  if (rot !== 0) {
    const rad = (rot * Math.PI) / 180;
    const bcx = x + w / 2;
    const bcy = y + h / 2;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const nw = w * cos + h * sin;
    const nh = w * sin + h * cos;
    x = bcx - nw / 2;
    y = bcy - nh / 2;
    w = nw;
    h = nh;
  }

  return {
    x0: x / canvasW,
    y0: y / canvasH,
    x1: (x + w) / canvasW,
    y1: (y + h) / canvasH,
  };
}
