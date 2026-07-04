/**
 * Collision-geometry tests (vitest). Run from the repo root:
 *   npx vitest run -c apps/web/components/preview-overlays/vitest.collision.config.ts
 *
 * Verifies the AABB math against the render-item.tsx transform semantics:
 *   - x/y are a raw pixel offset applied AFTER scaling,
 *   - scale scales the base box about the CANVAS CENTER,
 *   - the base box for media/MG is the full canvas; shape is 40% centered;
 *     text is estimated from fontSize/length.
 * Occlusion is "touching edges count as overlap".
 */
import { describe, it, expect } from "vitest";
import type { Item, Project } from "@lyra/timeline";
import {
  rectsOverlap,
  itemBoxAtTime,
  computeCollisions,
  type Rect,
  type OcclusionRect,
} from "./collision";

const CANVAS = { w: 1080, h: 1920 };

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

describe("rectsOverlap", () => {
  const a: Rect = { x: 0, y: 0, w: 10, h: 10 };
  it("disjoint rects do not overlap", () => {
    expect(rectsOverlap(a, { x: 20, y: 20, w: 5, h: 5 })).toBe(false);
  });
  it("overlapping rects overlap", () => {
    expect(rectsOverlap(a, { x: 5, y: 5, w: 10, h: 10 })).toBe(true);
  });
  it("edge-touching rects count as overlap", () => {
    expect(rectsOverlap(a, { x: 10, y: 0, w: 5, h: 10 })).toBe(true);
  });
});

describe("itemBoxAtTime — transform semantics", () => {
  it("case1: untransformed video box == full canvas and overlaps the rail", () => {
    const item = baseItem({
      type: "video",
      assetId: "video_1",
      trimStart: 0,
      trimEnd: 10,
      volume: 1,
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    const box = itemBoxAtTime(item, 1, CANVAS.w, CANVAS.h)!;
    expect(box).toEqual({ x: 0, y: 0, w: 1080, h: 1920 });
    const rail: OcclusionRect = { x: 0.85 * 1080, y: 0.4 * 1920, w: 0.15 * 1080, h: 0.5 * 1920, label: "rail" };
    expect(rectsOverlap(box, rail)).toBe(true);
  });

  it("case2: small centered text is NOT under the right rail and stays centered", () => {
    const item = baseItem({
      type: "text",
      text: "Hello",
      fontFamily: "Inter",
      fontSize: 64,
      fill: "#fff",
      align: "center",
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    const box = itemBoxAtTime(item, 1, CANVAS.w, CANVAS.h)!;
    const rail: OcclusionRect = { x: 0.85 * 1080, y: 0.4 * 1920, w: 0.15 * 1080, h: 0.5 * 1920, label: "rail" };
    expect(rectsOverlap(box, rail)).toBe(false);
    expect(Math.abs(box.x + box.w / 2 - 540)).toBeLessThan(1);
  });

  it("case3: text shifted +420px in x overlaps the right rail", () => {
    const item = baseItem({
      type: "text",
      text: "CTA",
      fontFamily: "Inter",
      fontSize: 80,
      fill: "#fff",
      align: "center",
      transform: { x: 420, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    const box = itemBoxAtTime(item, 1, CANVAS.w, CANVAS.h)!;
    const rail: OcclusionRect = { x: 0.85 * 1080, y: 0, w: 0.15 * 1080, h: 1920, label: "rail" };
    expect(rectsOverlap(box, rail)).toBe(true);
  });

  it("case4: 2x-scaled shape scales about the canvas center", () => {
    const item = baseItem({
      type: "shape",
      shape: "rect",
      fill: "#fff",
      transform: { x: 0, y: 0, scale: 2, rotation: 0, opacity: 1 },
    });
    // base box = 40% centered: w=432,h=768,x=324,y=576. scale 2 about (540,960):
    // x = 540 + (324-540)*2 = 108; w = 864.
    const box = itemBoxAtTime(item, 1, CANVAS.w, CANVAS.h)!;
    expect(Math.abs(box.x - 108)).toBeLessThan(1);
    expect(Math.abs(box.w - 864)).toBeLessThan(1);
    expect(Math.abs(box.x + box.w / 2 - 540)).toBeLessThan(1);
  });

  it("case5: item outside its time range yields null", () => {
    const item = baseItem({
      type: "image",
      assetId: "image_1",
      start: 5,
      end: 8,
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    expect(itemBoxAtTime(item, 1, CANVAS.w, CANVAS.h)).toBeNull();
    expect(itemBoxAtTime(item, 6, CANVAS.w, CANVAS.h)).not.toBeNull();
  });

  it("case6 (bonus): keyframed transform.x interpolates at the playhead", () => {
    const item = baseItem({
      type: "text",
      text: "X",
      fontFamily: "Inter",
      fontSize: 100,
      fill: "#fff",
      align: "center",
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
      keyframes: [
        { property: "transform.x", time: 0, value: 0, easing: "linear" },
        { property: "transform.x", time: 2, value: 500, easing: "linear" },
      ],
    });
    const boxMid = itemBoxAtTime(item, 1, CANVAS.w, CANVAS.h)!;
    expect(Math.abs(boxMid.x + boxMid.w / 2 - 790)).toBeLessThan(3);
    const box0 = itemBoxAtTime(item, 0, CANVAS.w, CANVAS.h)!;
    expect(Math.abs(box0.x + box0.w / 2 - 540)).toBeLessThan(1);
  });

  it("case7: edge-touching item/rail counts as overlap", () => {
    const item = baseItem({
      type: "shape",
      shape: "rect",
      fill: "#fff",
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    });
    const box = itemBoxAtTime(item, 1, CANVAS.w, CANVAS.h)!;
    const rail: OcclusionRect = { x: box.x + box.w, y: 0, w: 100, h: 1920, label: "rail" };
    expect(rectsOverlap(box, rail)).toBe(true);
  });
});

describe("computeCollisions integration", () => {
  it("case8: flags a low title under the caption band and names it", () => {
    const project = {
      id: "p1",
      name: "T",
      fps: 30,
      width: 1080,
      height: 1920,
      version: 0,
      assets: [],
      tracks: [
        {
          id: "t1",
          index: 1,
          kind: "overlay",
          items: [
            baseItem({
              id: "title_1",
              type: "text",
              text: "WATCH THIS",
              fontFamily: "Inter",
              fontSize: 90,
              fill: "#fff",
              align: "center",
              transform: { x: 0, y: 700, scale: 1, rotation: 0, opacity: 1 },
            }),
          ],
        },
      ],
    } as unknown as Project;
    const occ: OcclusionRect[] = [
      { x: 0, y: 0.8 * 1920, w: 0.86 * 1080, h: 0.2 * 1920, label: "TikTok caption area" },
    ];
    const warnings = computeCollisions(project, 1, occ);
    expect(warnings.length).toBe(1);
    expect(warnings[0]?.itemId).toBe("title_1");
    expect(warnings[0]?.regionLabel).toBe("TikTok caption area");
  });
});
