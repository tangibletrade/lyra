import {
  coverageOf,
  itemBoxAtTime,
  type Item,
  type NormBox,
  type Project,
} from "@lyra/timeline";

/**
 * "Is a graphic sitting on somebody's face?" — the geometry half.
 *
 * ── WHAT THIS IS NOT ───────────────────────────────────────────────────────
 * There is NO face detector in this codebase. `ai/reframe.ts` runs a COCO
 * object detector (DETR / YOLOS) whose most useful class here is `person`,
 * which boxes a whole human — head to feet, or head to waist for a talking
 * head. This module approximates the face as the TOP 35% of that person box.
 *
 * That approximation is wrong in entirely predictable ways:
 *   - a seated or waist-up subject has a head much taller than 35% of the box,
 *     so the proxy under-covers the real face and we UNDER-report,
 *   - a full-body standing subject has a head nearer 12% of the box, so the
 *     proxy includes shoulders and chest and we OVER-report,
 *   - a person lying down, upside down, or facing away breaks it entirely,
 *   - and nothing here knows whether the "face" is even pointed at camera.
 * Treat a hit as "worth looking at this frame", never as "a face is provably
 * covered". The names in this file say `subject` and `head` rather than `face`
 * for exactly that reason; `FaceOcclusion` keeps the caller-facing name the
 * verification harness reads, and this paragraph is its disclaimer.
 *
 * ── WHAT IT DOES DO ────────────────────────────────────────────────────────
 * Pure geometry over @lyra/timeline's `rects.ts`, shared with the web app's
 * preview-overlay collision checker (apps/web/components/preview-overlays/
 * collision.ts). Same item-box derivation, same overlap maths; the only
 * difference is what the item is being tested AGAINST — platform UI chrome
 * there, detected subjects here. No I/O, no model loading, no DB.
 */

/** Fraction of a `person` box's height treated as the head. See the header. */
export const HEAD_FRACTION = 0.35;

/**
 * Default "this is a problem" threshold: >15% of the head proxy covered.
 * Below that you are usually looking at a caption's ascender clipping a chin,
 * or the proxy's own slop; above it something is genuinely parked on a face.
 */
export const DEFAULT_MIN_COVERAGE = 0.15;

/**
 * Item types that can plausibly be parked ON a subject. Deliberately excludes
 * `video` and `image`: those fill the canvas as the BACKGROUND the subject was
 * detected in, so testing them would flag every frame at 100% coverage.
 */
const GRAPHIC_TYPES: ReadonlySet<string> = new Set([
  "motionGraphic",
  "text",
  "caption",
  "shape",
]);

/** A subject box that may carry the detector's confidence with it. */
export interface SubjectBox extends NormBox {
  /** Detector confidence 0..1, when the caller has one. */
  score?: number;
}

export interface GraphicRect {
  itemId: string;
  /** Human-readable: item type plus a text snippet where there is one. */
  label: string;
  /** Normalized canvas box (0..1), NOT clamped to the canvas. */
  box: NormBox;
}

export interface FaceOcclusion {
  itemId: string;
  /** Fraction of the HEAD PROXY covered by this graphic, 0..1. */
  coverage: number;
  /**
   * The occluded subject's detector confidence, or 1 when the caller passed a
   * bare `NormBox` with no score. This is the confidence that a PERSON is
   * there — nothing in this file scores whether a face is.
   */
  subjectScore: number;
}

/** `label` for a graphic: its type, plus its opening words when it has any. */
function labelOf(item: Item): string {
  if (item.type === "text") {
    const snippet = ((item as { text?: string }).text ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24);
    return snippet ? `text "${snippet}"` : "text";
  }
  if (item.type === "caption") {
    const words = (item as { words?: Array<{ text: string }> }).words ?? [];
    const snippet = words.map((w) => w.text).join(" ").trim().slice(0, 24);
    return snippet ? `caption "${snippet}"` : "caption";
  }
  if (item.type === "motionGraphic") {
    const preset = (item as { props?: Record<string, unknown> }).props?.preset;
    return typeof preset === "string" ? `motionGraphic (${preset})` : "motionGraphic";
  }
  if (item.type === "shape") {
    const shape = (item as { shape?: string }).shape;
    return shape ? `shape (${shape})` : "shape";
  }
  return item.type;
}

/**
 * Every graphic-ish item visible at `t`, as normalized canvas boxes. Background
 * media (video/image) is excluded — see GRAPHIC_TYPES.
 */
export function graphicRectsAt(project: Project, t: number): GraphicRect[] {
  const out: GraphicRect[] = [];
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (!GRAPHIC_TYPES.has(item.type)) continue;
      const box = itemBoxAtTime(item, t, project.width, project.height);
      if (!box) continue;
      out.push({ itemId: item.id, label: labelOf(item), box });
    }
  }
  return out;
}

/**
 * The head proxy for a person box: its top `HEAD_FRACTION` slice. An
 * approximation of a face's position, not a detection of one — see the header.
 */
export function headBoxOf(person: NormBox): NormBox {
  const h = Math.max(0, person.y1 - person.y0);
  return { x0: person.x0, y0: person.y0, x1: person.x1, y1: person.y0 + h * HEAD_FRACTION };
}

/**
 * For each graphic, the WORST head-proxy coverage it inflicts on any subject,
 * keeping only graphics at or above `minCoverage`. Sorted worst-first.
 *
 * Reported per GRAPHIC, not per (graphic, subject) pair: the actionable unit is
 * "move/retime this item", and a lower-third across three heads is one problem
 * with one fix, not three problems.
 */
export function faceOcclusionsAt(
  subjects: NormBox[],
  graphics: GraphicRect[],
  minCoverage: number = DEFAULT_MIN_COVERAGE,
): FaceOcclusion[] {
  const heads = subjects.map((s) => ({
    box: headBoxOf(s),
    score: (s as SubjectBox).score ?? 1,
  }));
  const out: FaceOcclusion[] = [];
  for (const g of graphics) {
    let worst: FaceOcclusion | null = null;
    for (const head of heads) {
      const coverage = coverageOf(head.box, g.box);
      if (coverage <= 0) continue;
      if (!worst || coverage > worst.coverage) {
        worst = { itemId: g.itemId, coverage, subjectScore: head.score };
      }
    }
    if (worst && worst.coverage >= minCoverage) out.push(worst);
  }
  return out.sort((a, b) => b.coverage - a.coverage);
}
