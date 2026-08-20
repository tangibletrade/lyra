import { describe, it, expect } from "vitest";
import {
  areaOf,
  coverageOf,
  itemBoxAtTime,
  overlapArea,
  rectsOverlap,
  type NormBox,
} from "../rects.js";
import type { Item } from "../schema.js";

/**
 * Tests for the shared rect core. These deliberately cover the NORMALIZED
 * contract (what apps/engine/src/ai/occlusion.ts consumes); the pixel-space
 * behaviour the web overlay depends on is covered by its own suite at
 * apps/web/components/preview-overlays/collision.test.ts, which now exercises
 * this same code through a thin adapter.
 *
 * Self-contained by necessity: packages/timeline/tsconfig.json pins
 * rootDir=./src, so a cross-package import from here would break `typecheck`.
 */

const W = 1080;
const H = 1920;

function baseItem(partial: Partial<Item> & { type: string }): Item {
  return {
    id: "x_1",
    start: 0,
    end: 10,
    trackId: "t1",
    locked: false,
    effects: [],
    keyframes: [],
    ...(partial as object),
  } as unknown as Item;
}

const box = (x0: number, y0: number, x1: number, y1: number): NormBox => ({ x0, y0, x1, y1 });

describe("rectsOverlap", () => {
  const a = box(0, 0, 0.1, 0.1);
  it("disjoint boxes do not overlap", () => {
    expect(rectsOverlap(a, box(0.2, 0.2, 0.3, 0.3))).toBe(false);
  });
  it("overlapping boxes overlap", () => {
    expect(rectsOverlap(a, box(0.05, 0.05, 0.2, 0.2))).toBe(true);
  });
  it("edge-touching boxes count as overlap", () => {
    expect(rectsOverlap(a, box(0.1, 0, 0.2, 0.1))).toBe(true);
  });
  it("containment overlaps in both directions", () => {
    const inner = box(0.02, 0.02, 0.04, 0.04);
    expect(rectsOverlap(a, inner)).toBe(true);
    expect(rectsOverlap(inner, a)).toBe(true);
  });
});

describe("overlapArea / areaOf", () => {
  it("is zero for disjoint boxes", () => {
    expect(overlapArea(box(0, 0, 1, 1), box(2, 2, 3, 3))).toBe(0);
  });
  it("is the intersection for partial overlap", () => {
    expect(overlapArea(box(0, 0, 1, 1), box(0.5, 0.5, 2, 2))).toBeCloseTo(0.25, 10);
  });
  it("treats an inverted box as empty rather than negative", () => {
    expect(areaOf(box(1, 1, 0, 0))).toBe(0);
    expect(overlapArea(box(0, 0, 1, 1), box(1, 1, 0, 0))).toBe(0);
  });
});

describe("coverageOf", () => {
  it("is the fraction of the TARGET covered, not of the coverer", () => {
    const head = box(0.4, 0.1, 0.6, 0.2); // small
    const banner = box(0, 0, 1, 1); // whole canvas
    // The whole head is under the banner…
    expect(coverageOf(head, banner)).toBeCloseTo(1, 10);
    // …but the head is only 2% of the banner. Asymmetry is the point.
    expect(coverageOf(banner, head)).toBeCloseTo(0.02, 10);
  });
  it("is a half when exactly half the target is covered", () => {
    expect(coverageOf(box(0, 0, 1, 1), box(0.5, 0, 1.5, 1))).toBeCloseTo(0.5, 10);
  });
  it("is zero for a zero-area target rather than NaN", () => {
    expect(coverageOf(box(0.5, 0.5, 0.5, 0.5), box(0, 0, 1, 1))).toBe(0);
  });
  it("is zero when disjoint", () => {
    expect(coverageOf(box(0, 0, 0.1, 0.1), box(0.5, 0.5, 0.6, 0.6))).toBe(0);
  });
});

describe("itemBoxAtTime — normalized transform semantics", () => {
  it("an untransformed video fills the whole canvas exactly", () => {
    const item = baseItem({
      type: "video",
      assetId: "video_1",
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    expect(itemBoxAtTime(item, 1, W, H)).toEqual({ x0: 0, y0: 0, x1: 1, y1: 1 });
  });

  it("scale scales the base box about the CANVAS centre", () => {
    const item = baseItem({
      type: "shape",
      shape: "rect",
      fill: "#fff",
      transform: { x: 0, y: 0, scale: 2, rotation: 0, opacity: 1 },
    });
    // base box = 40% centred → x0=0.3,x1=0.7; ×2 about 0.5 → 0.1 .. 0.9
    const b = itemBoxAtTime(item, 1, W, H)!;
    expect(b.x0).toBeCloseTo(0.1, 6);
    expect(b.x1).toBeCloseTo(0.9, 6);
    expect((b.x0 + b.x1) / 2).toBeCloseTo(0.5, 6);
  });

  it("x/y translate in PIXELS after scaling, so the normalized shift is x/canvasW", () => {
    const item = baseItem({
      type: "shape",
      shape: "rect",
      fill: "#fff",
      transform: { x: 108, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    const b = itemBoxAtTime(item, 1, W, H)!;
    expect(b.x0).toBeCloseTo(0.3 + 108 / W, 6);
  });

  it("does NOT clamp a box that runs off the canvas", () => {
    const item = baseItem({
      type: "shape",
      shape: "rect",
      fill: "#fff",
      transform: { x: 1000, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    const b = itemBoxAtTime(item, 1, W, H)!;
    expect(b.x1).toBeGreaterThan(1);
  });

  it("returns null outside the item's time range and at its exclusive end", () => {
    const item = baseItem({ type: "image", assetId: "image_1", start: 5, end: 8 });
    expect(itemBoxAtTime(item, 4.9, W, H)).toBeNull();
    expect(itemBoxAtTime(item, 5, W, H)).not.toBeNull();
    expect(itemBoxAtTime(item, 8, W, H)).toBeNull();
  });

  it("returns null for non-visual items", () => {
    const item = baseItem({ type: "audio", assetId: "audio_1", volume: 1 });
    expect(itemBoxAtTime(item, 1, W, H)).toBeNull();
  });

  it("returns null for a degenerate canvas instead of dividing by zero", () => {
    const item = baseItem({ type: "video", assetId: "video_1" });
    expect(itemBoxAtTime(item, 1, 0, H)).toBeNull();
  });

  it("interpolates keyframed transform.x at the playhead (item-local time)", () => {
    const item = baseItem({
      type: "shape",
      shape: "rect",
      fill: "#fff",
      start: 2,
      end: 12,
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
      keyframes: [
        { property: "transform.x", time: 0, value: 0, easing: "linear" },
        { property: "transform.x", time: 2, value: 540, easing: "linear" },
      ],
    });
    // Timeline t=3 is item-local 1 → halfway → +270px → +0.25 normalized.
    const b = itemBoxAtTime(item, 3, W, H)!;
    expect((b.x0 + b.x1) / 2).toBeCloseTo(0.75, 6);
  });

  it("widens the AABB for a rotated box rather than ignoring rotation", () => {
    const straight = baseItem({
      type: "shape",
      shape: "rect",
      fill: "#fff",
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    const tilted = baseItem({
      type: "shape",
      shape: "rect",
      fill: "#fff",
      transform: { x: 0, y: 0, scale: 1, rotation: 45, opacity: 1 },
    });
    const a = itemBoxAtTime(straight, 1, W, H)!;
    const b = itemBoxAtTime(tilted, 1, W, H)!;
    expect(areaOf(b)).toBeGreaterThan(areaOf(a));
    // Still centred on the canvas centre.
    expect((b.x0 + b.x1) / 2).toBeCloseTo(0.5, 6);
    expect((b.y0 + b.y1) / 2).toBeCloseTo(0.5, 6);
  });

  it("puts a caption in the lower third, spanning most of the width", () => {
    const item = baseItem({
      type: "caption",
      words: [{ text: "hi", start: 0, end: 1 }],
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    const b = itemBoxAtTime(item, 1, W, H)!;
    expect(b.y0).toBeCloseTo(0.72, 6);
    expect(b.x1 - b.x0).toBeCloseTo(0.9, 6);
  });

  it("a full-canvas graphic completely covers a head box in the upper third", () => {
    const item = baseItem({ type: "motionGraphic", code: "", props: {}, assetRefs: [] });
    const graphic = itemBoxAtTime(item, 1, W, H)!;
    const head = box(0.35, 0.08, 0.65, 0.3);
    expect(coverageOf(head, graphic)).toBeCloseTo(1, 6);
  });

  it("a lower-third caption leaves an upper-third head alone", () => {
    const item = baseItem({
      type: "caption",
      words: [{ text: "hi", start: 0, end: 1 }],
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    const caption = itemBoxAtTime(item, 1, W, H)!;
    const head = box(0.35, 0.08, 0.65, 0.3);
    expect(coverageOf(head, caption)).toBe(0);
  });
});
