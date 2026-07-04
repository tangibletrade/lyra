import { interpolateKeyframes, type Item, type Project } from "@lyra/timeline";

/**
 * Collision geometry for the platform-preview safe-zone overlays.
 *
 * We compute an axis-aligned bounding box (in project-canvas pixels) for each
 * visible timeline item at the current playhead, then test it against a
 * platform's occlusion rectangles (also in canvas pixels). Any overlap → a
 * warning that the item is hidden under that platform UI region.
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
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** True if two axis-aligned rects overlap (touching edges count as overlap). */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return (
    a.x <= b.x + b.w &&
    b.x <= a.x + a.w &&
    a.y <= b.y + b.h &&
    b.y <= a.y + a.h
  );
}

/** Overlap area of two rects (0 if disjoint). */
export function overlapArea(a: Rect, b: Rect): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return ix * iy;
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

/**
 * Estimate a text item's un-transformed content box (centered on canvas
 * center). Conservative: uses ~0.58×fontSize per char for width and 1.2×
 * fontSize per line for height, and never smaller than a single glyph.
 */
function textBaseBox(
  item: Extract<Item, { type: "text" }>,
  canvasW: number,
  canvasH: number,
): Rect {
  const fontSize = item.fontSize || 48;
  const lines = (item.text || "").split("\n");
  const longest = lines.reduce((m, l) => Math.max(m, l.length), 1);
  const w = Math.min(canvasW, Math.max(fontSize, longest * fontSize * 0.58));
  const h = Math.max(fontSize * 1.2, lines.length * fontSize * 1.2);
  return {
    x: (canvasW - w) / 2,
    y: (canvasH - h) / 2,
    w,
    h,
  };
}

/** Un-transformed (base) content box for an item, centered on the canvas. */
function baseBox(item: Item, canvasW: number, canvasH: number): Rect {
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

const VISUAL_TYPES = new Set(["video", "image", "text", "shape", "caption", "motionGraphic"]);

/**
 * Compute the transformed AABB (in canvas pixels) for an item at the given
 * timeline time. Returns null for non-visual items or items not active at that
 * time. `scale` scales the base box about the CANVAS CENTER; then (x,y)
 * translate it. Rotation widens the AABB about its own center conservatively.
 */
export function itemBoxAtTime(
  item: Item,
  timelineSeconds: number,
  canvasW: number,
  canvasH: number,
): Rect | null {
  if (!VISUAL_TYPES.has(item.type)) return null;
  if (timelineSeconds < item.start || timelineSeconds >= item.end) return null;

  const localTime = timelineSeconds - item.start;
  const t = resolveTransform(item, localTime);
  const box = baseBox(item, canvasW, canvasH);
  if (box.w <= 0 || box.h <= 0) return null;

  const cx = canvasW / 2;
  const cy = canvasH / 2;
  const s = t.scale > 0 ? t.scale : 1;

  // Scale each corner about the canvas center, then translate by (x,y).
  const left = cx + (box.x - cx) * s + t.x;
  const top = cy + (box.y - cy) * s + t.y;
  let w = box.w * s;
  let h = box.h * s;
  let x = left;
  let y = top;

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

  return { x, y, w, h };
}

export interface OcclusionRect extends Rect {
  /** Human label of the platform region, e.g. "TikTok action rail". */
  label: string;
}

export interface CollisionWarning {
  itemId: string;
  itemLabel: string;
  regionLabel: string;
  /** Fraction of the item's box that is occluded (0..1). */
  coverage: number;
}

/** A short human label for an item (id + a snippet when text). */
export function itemLabel(item: Item): string {
  if (item.type === "text") {
    const snippet = (item.text || "").replace(/\s+/g, " ").trim().slice(0, 24);
    return snippet ? `${item.id} "${snippet}"` : item.id;
  }
  return item.id;
}

/**
 * Compute all collision warnings for a project at `timelineSeconds` against a
 * set of platform occlusion rects. Only reports an item once per region, for
 * the region with the most overlap. Coverage below `minCoverage` is ignored
 * (avoids flagging a 1px graze).
 */
export function computeCollisions(
  project: Project,
  timelineSeconds: number,
  occlusions: OcclusionRect[],
  minCoverage = 0.04,
): CollisionWarning[] {
  const out: CollisionWarning[] = [];
  const canvasW = project.width;
  const canvasH = project.height;

  for (const track of project.tracks) {
    for (const item of track.items) {
      const box = itemBoxAtTime(item, timelineSeconds, canvasW, canvasH);
      if (!box) continue;
      const boxArea = box.w * box.h;
      if (boxArea <= 0) continue;

      // Find the region with the largest overlap for this item.
      let best: { region: OcclusionRect; coverage: number } | null = null;
      for (const occ of occlusions) {
        const area = overlapArea(box, occ);
        if (area <= 0) continue;
        const coverage = area / boxArea;
        if (coverage < minCoverage) continue;
        if (!best || coverage > best.coverage) best = { region: occ, coverage };
      }
      if (best) {
        out.push({
          itemId: item.id,
          itemLabel: itemLabel(item),
          regionLabel: best.region.label,
          coverage: best.coverage,
        });
      }
    }
  }
  return out;
}
