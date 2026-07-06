import { describe, it, expect } from "vitest";
import {
  resolveLayout,
  SOCIAL_SURFACES,
  addItem,
  addTrack,
  setLayout,
  findItem,
  emptyProject,
  type Project,
} from "../index.js";

/**
 * Layout DSL tests. Canvas: vertical 1080×1920. The returned {x,y} is a transform
 * offset from the CANVAS CENTER (matches transform.x/y semantics) — so `center`
 * with any box is {0,0}, and edge zones account for the item's half-extent.
 */

const CANVAS = { width: 1080, height: 1920 };
const BOX = { w: 400, h: 200 }; // a known title-ish box

describe("resolveLayout — named zones on 1080×1920 with a 400×200 box", () => {
  it("center → {0,0} (no offset from canvas center)", () => {
    expect(resolveLayout("center", CANVAS, BOX)).toEqual({ x: 0, y: 0 });
  });

  it("top-left → box hugs top-left, kept fully on canvas", () => {
    // targetCenter = (halfW, halfH) = (200,100); offset = center-(540,960).
    expect(resolveLayout("top-left", CANVAS, BOX)).toEqual({
      x: 200 - 540,
      y: 100 - 960,
    });
  });

  it("bottom → sits ABOVE the bottom edge, not overflowing", () => {
    // targetCenterY = H - halfH = 1920 - 100 = 1820; x centered.
    const r = resolveLayout("bottom", CANVAS, BOX);
    expect(r.x).toBe(0);
    expect(r.y).toBe(1820 - 960); // 860
    // Item's bottom edge = center + halfH must be <= canvas height.
    const itemCenterY = 960 + r.y;
    expect(itemCenterY + BOX.h / 2).toBeLessThanOrEqual(CANVAS.height);
  });

  it("bottom-right → box hugs bottom-right corner on-canvas", () => {
    expect(resolveLayout("bottom-right", CANVAS, BOX)).toEqual({
      x: 1080 - 200 - 540, // 340
      y: 1920 - 100 - 960, // 860
    });
  });

  it("lower-third → centered horizontally, ~5/6 down but on-canvas", () => {
    const r = resolveLayout("lower-third", CANVAS, BOX);
    expect(r.x).toBe(0);
    // 5/6 of 1920 = 1600, clamped to bottomC=1820 → 1600 wins.
    expect(r.y).toBe(1600 - 960); // 640
    const itemBottom = 960 + r.y + BOX.h / 2;
    expect(itemBottom).toBeLessThanOrEqual(CANVAS.height);
  });

  it("upper-third → centered horizontally, ~1/6 down", () => {
    const r = resolveLayout("upper-third", CANVAS, BOX);
    expect(r.x).toBe(0);
    expect(r.y).toBe(320 - 960); // 1/6*1920=320 → -640
  });

  it("inset pulls edge zones inward", () => {
    const r = resolveLayout({ zone: "top-left", inset: 40 }, CANVAS, BOX);
    expect(r).toEqual({ x: 200 + 40 - 540, y: 100 + 40 - 960 });
  });

  it("offset is a final raw nudge", () => {
    const r = resolveLayout(
      { zone: "center", offset: { x: 12, y: -8 } },
      CANVAS,
      BOX,
    );
    expect(r).toEqual({ x: 12, y: -8 });
  });
});

describe("safe-zone-centered avoids the platform action rail + bands", () => {
  it("keeps the item's box clear of TikTok's right action rail", () => {
    const r = resolveLayout("safe-zone-centered", CANVAS, BOX);
    // Reconstruct the item's AABB (center = canvasCenter + offset).
    const cx = CANVAS.width / 2 + r.x;
    const itemRight = cx + BOX.w / 2;

    // The TikTok action rail rect in px.
    const rail = SOCIAL_SURFACES.tiktok.occlusions.find((o) =>
      o.label.includes("action rail"),
    )!;
    const railLeftPx = rail.x * CANVAS.width; // 0.85 * 1080 = 918
    expect(itemRight).toBeLessThanOrEqual(railLeftPx);
  });

  it("keeps the item's box clear of the bottom caption band", () => {
    const r = resolveLayout("safe-zone-centered", CANVAS, BOX);
    const cy = CANVAS.height / 2 + r.y;
    const itemBottom = cy + BOX.h / 2;
    const caption = SOCIAL_SURFACES.tiktok.occlusions.find((o) =>
      o.label.includes("caption"),
    )!;
    const captionTopPx = caption.y * CANVAS.height; // 0.8 * 1920 = 1536
    expect(itemBottom).toBeLessThanOrEqual(captionTopPx);
  });
});

describe("title-safe centers within the platform title-safe rect", () => {
  it("resolves to the center of TikTok's title-safe rect", () => {
    const ts = SOCIAL_SURFACES.tiktok.titleSafe;
    const rectCx = (ts.x + ts.w / 2) * CANVAS.width;
    const rectCy = (ts.y + ts.h / 2) * CANVAS.height;
    const r = resolveLayout("title-safe", CANVAS);
    expect(r.x).toBe(Math.round(rectCx - CANVAS.width / 2));
    expect(r.y).toBe(Math.round(rectCy - CANVAS.height / 2));
  });
});

describe("no-anchor back-compat", () => {
  it("a bare zone name and an equivalent object resolve identically", () => {
    expect(resolveLayout("right", CANVAS, BOX)).toEqual(
      resolveLayout({ zone: "right" }, CANVAS, BOX),
    );
  });

  it("resolves with no box (box treated as a point)", () => {
    // top-left with no box → item center at (0,0) → offset (-540,-960).
    expect(resolveLayout("top-left", CANVAS)).toEqual({ x: -540, y: -960 });
  });
});

describe("setLayout op re-anchors an existing item", () => {
  function projectWithText(): Project {
    let p = emptyProject("proj_layout", "Layout");
    p.width = 1080;
    p.height = 1920;
    p = addTrack(p, { kind: "overlay", id: "track_o", index: 1 });
    p = addItem(p, {
      trackId: "track_o",
      item: {
        type: "text",
        text: "Title",
        start: 0,
        end: 3,
        trackId: "track_o",
      },
    });
    return p;
  }

  it("sets transform.x/y from a lower-third anchor", () => {
    const p = projectWithText();
    const id = findItem(p, "text_1")!.item.id;
    const after = setLayout(p, {
      itemId: id,
      anchor: "lower-third",
      box: BOX,
    });
    const item = findItem(after, id)!.item as { transform: { x: number; y: number } };
    const expected = resolveLayout("lower-third", CANVAS, BOX);
    expect(item.transform.x).toBe(expected.x);
    expect(item.transform.y).toBe(expected.y);
  });
});
