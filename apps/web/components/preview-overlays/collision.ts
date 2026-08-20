import {
  coverageOf as normCoverageOf,
  itemBoxAtTime as normItemBoxAtTime,
  overlapArea as normOverlapArea,
  rectsOverlap as normRectsOverlap,
  type Item,
  type NormBox,
  type Project,
} from "@lyra/timeline";

/**
 * Collision geometry for the platform-preview safe-zone overlays.
 *
 * We compute an axis-aligned bounding box (in project-canvas pixels) for each
 * visible timeline item at the current playhead, then test it against a
 * platform's occlusion rectangles (also in canvas pixels). Any overlap → a
 * warning that the item is hidden under that platform UI region.
 *
 * THE MATHS LIVES IN @lyra/timeline's `rects.ts`, not here. It is shared with
 * apps/engine/src/ai/occlusion.ts, which asks the same "is this item covering
 * that region?" question about DETECTED SUBJECTS in a rendered frame rather
 * than about platform chrome. This module is now the pixel-space,
 * platform-chrome-shaped adapter over that core:
 *   - the core speaks NORMALIZED canvas coordinates ({x0,y0,x1,y1}, fractions),
 *   - this module keeps the {x,y,w,h} PIXEL `Rect` its callers and its tests
 *     have always used, converting at the boundary.
 * The item-box derivation (transform semantics, per-type base boxes, keyframe
 * resolution, rotation widening) was the fiddly, already-tested part; it is
 * deliberately NOT duplicated here. See rects.ts's header for those conventions.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * A pixel `Rect` as a `NormBox`. The core's overlap predicates are pure
 * coordinate maths and never divide by the canvas, so feeding them pixel
 * coordinates is exact — "Norm" names the units the core's *item box* is
 * produced in, it is not a precondition of `rectsOverlap`/`overlapArea`.
 */
function asBox(r: Rect): NormBox {
  return { x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h };
}

/** True if two axis-aligned rects overlap (touching edges count as overlap). */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return normRectsOverlap(asBox(a), asBox(b));
}

/** Overlap area of two rects (0 if disjoint). */
export function overlapArea(a: Rect, b: Rect): number {
  return normOverlapArea(asBox(a), asBox(b));
}

/**
 * Compute the transformed AABB (in canvas PIXELS) for an item at the given
 * timeline time. Returns null for non-visual items or items not active at that
 * time. Thin wrapper over the shared normalized core.
 */
export function itemBoxAtTime(
  item: Item,
  timelineSeconds: number,
  canvasW: number,
  canvasH: number,
): Rect | null {
  const box = normItemBoxAtTime(item, timelineSeconds, canvasW, canvasH);
  if (!box) return null;
  return {
    x: box.x0 * canvasW,
    y: box.y0 * canvasH,
    w: (box.x1 - box.x0) * canvasW,
    h: (box.y1 - box.y0) * canvasH,
  };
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
      if (box.w * box.h <= 0) continue;
      const itemAsBox = asBox(box);

      // Find the region with the largest overlap for this item. Coverage is
      // "fraction of the ITEM hidden", so the item is the coverage target.
      let best: { region: OcclusionRect; coverage: number } | null = null;
      for (const occ of occlusions) {
        const coverage = normCoverageOf(itemAsBox, asBox(occ));
        if (coverage <= 0) continue;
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
