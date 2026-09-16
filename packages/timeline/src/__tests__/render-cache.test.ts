import { describe, it, expect } from "vitest";
import {
  addItem,
  addTrack,
  emptyProject,
  editItemProperties,
  moveItem,
  deleteItems,
  setTrackProps,
  diffProjects,
  layerStates,
  mergeRanges,
  invertRanges,
  shouldRenderIncrementally,
  type Project,
} from "../index.js";

function caption(p: Project, trackId: string, o: { start: number; end: number; text: string }): Project {
  return addItem(p, {
    trackId,
    item: {
      type: "caption",
      start: o.start,
      end: o.end,
      trackId,
      words: [{ text: o.text, start: o.start, end: o.end }],
    } as never,
  });
}

function clip(p: Project, trackId: string, o: { start: number; end: number; assetId?: string }): Project {
  return addItem(p, {
    trackId,
    item: {
      type: "video",
      assetId: o.assetId ?? "video_1",
      start: o.start,
      end: o.end,
      trackId,
      trimStart: 0,
      trimEnd: o.end - o.start,
    } as never,
  });
}

/** 100s of picture with three captions over it, at 30fps = 3000 frames. */
function base(): Project {
  let p = emptyProject("proj_1", "Test");
  p = addTrack(p, { kind: "video", id: "v", index: 2 });
  p = addTrack(p, { kind: "overlay", id: "o", index: 1 });
  p = clip(p, "v", { start: 0, end: 100 });
  p = caption(p, "o", { start: 10, end: 12, text: "one" });
  p = caption(p, "o", { start: 50, end: 52, text: "two" });
  p = caption(p, "o", { start: 90, end: 92, text: "three" });
  return p;
}

const firstCaptionId = (p: Project) => p.tracks.find((t) => t.id === "o")!.items[0]!.id;
const frames = (d: { dirtyFrames: Array<{ from: number; to: number }> }) =>
  d.dirtyFrames.reduce((s, r) => s + (r.to - r.from), 0);

describe("diffProjects", () => {
  it("reports nothing dirty when nothing changed", () => {
    const p = base();
    const d = diffProjects(p, p, { fps: 30 });
    expect(d.dirtyFrames).toEqual([]);
    expect(d.dirtyTrackIds).toEqual([]);
    expect(d.cleanTrackIds.sort()).toEqual(["o", "v"]);
  });

  it("dirties only the changed caption's own span, not the whole track", () => {
    const p = base();
    const id = firstCaptionId(p);
    const next = editItemProperties(p, { itemId: id, patch: { style: { fontSize: 99 } } as never });
    const d = diffProjects(p, next, { fps: 30 });
    expect(d.dirtyTrackIds).toEqual(["o"]);
    expect(d.cleanTrackIds).toEqual(["v"]); // the 100s of footage is untouched
    // 2s caption + 1 frame of padding either side, not 3000 frames
    expect(frames(d)).toBeLessThan(70);
    expect(d.dirtyFraction).toBeLessThan(0.03);
  });

  it("dirties both the old and the new position when an item moves", () => {
    const p = base();
    const id = firstCaptionId(p);
    const next = moveItem(p, { itemId: id, start: 70 });
    const d = diffProjects(p, next, { fps: 30 });
    const spans = d.dirtyFrames;
    // one span where it was (~300), one where it is now (~2100)
    expect(spans.length).toBe(2);
    expect(spans[0]!.from).toBeLessThan(320);
    expect(spans[1]!.from).toBeGreaterThan(2000);
  });

  it("dirties the vacated span when an item is deleted", () => {
    const p = base();
    const id = firstCaptionId(p);
    const d = diffProjects(p, deleteItems(p, { itemIds: [id] }), { fps: 30 });
    expect(d.dirtyTrackIds).toEqual(["o"]);
    expect(frames(d)).toBeGreaterThan(50);
    expect(frames(d)).toBeLessThan(70);
  });

  it("treats a muted or hidden track as dirty across everything it occupies", () => {
    const p = base();
    const d = diffProjects(p, setTrackProps(p, { trackId: "v", muted: true }), { fps: 30 });
    expect(d.dirtyTrackIds).toEqual(["v"]);
    expect(frames(d)).toBeGreaterThan(2900);
  });

  it("invalidates everything when there is no previous render", () => {
    const d = diffProjects(null, base(), { fps: 30 });
    expect(d.dirtyFraction).toBe(1);
    expect(d.invalidatedBy).toContain("no previous render");
  });

  it("invalidates everything when a track is added", () => {
    const p = base();
    const d = diffProjects(p, addTrack(p, { kind: "overlay", id: "o2", index: 3 }), { fps: 30 });
    expect(d.dirtyFraction).toBe(1);
    expect(d.invalidatedBy[0]).toMatch(/tracks added/);
  });

  it("ignores `locked`, which the renderer never reads", () => {
    const p = base();
    const id = firstCaptionId(p);
    const next = editItemProperties(p, { itemId: id, patch: { locked: true } as never });
    expect(diffProjects(p, next, { fps: 30 }).dirtyFrames).toEqual([]);
  });
});

describe("layerStates", () => {
  it("gives a stable hash for an unchanged track and a new one when it changes", () => {
    const p = base();
    const before = layerStates(p, 30);
    const after = layerStates(editItemProperties(p, {
      itemId: firstCaptionId(p),
      patch: { style: { fontSize: 42 } } as never,
    }), 30);
    const v = (l: typeof before) => l.find((x) => x.trackId === "v")!.hash;
    const o = (l: typeof before) => l.find((x) => x.trackId === "o")!.hash;
    expect(v(before)).toBe(v(after)); // footage layer reusable
    expect(o(before)).not.toBe(o(after));
  });
});

describe("mergeRanges", () => {
  it("merges overlapping and touching spans and drops empty ones", () => {
    expect(mergeRanges([{ from: 0, to: 10 }, { from: 5, to: 20 }, { from: 40, to: 40 }, { from: 20, to: 25 }]))
      .toEqual([{ from: 0, to: 25 }]);
  });
});

describe("shouldRenderIncrementally", () => {
  it("is worth it for a small change and not for a wholesale invalidation", () => {
    const p = base();
    const small = diffProjects(p, editItemProperties(p, {
      itemId: firstCaptionId(p),
      patch: { style: { fontSize: 42 } } as never,
    }), { fps: 30 });
    expect(shouldRenderIncrementally(small)).toBe(true);
    expect(shouldRenderIncrementally(diffProjects(null, p, { fps: 30 }))).toBe(false);
  });
});

describe("invertRanges", () => {
  it("returns the whole span when nothing is dirty", () => {
    expect(invertRanges([], 100)).toEqual([{ from: 0, to: 100 }]);
  });

  it("returns nothing when everything is dirty", () => {
    expect(invertRanges([{ from: 0, to: 100 }], 100)).toEqual([]);
  });

  it("carves out the dirty spans, including at both edges", () => {
    expect(invertRanges([{ from: 0, to: 10 }, { from: 40, to: 50 }], 100)).toEqual([
      { from: 10, to: 40 },
      { from: 50, to: 100 },
    ]);
  });

  it("clamps a span running past the end and drops one starting past it", () => {
    expect(invertRanges([{ from: 90, to: 999 }, { from: 200, to: 300 }], 100)).toEqual([
      { from: 0, to: 90 },
    ]);
  });

  it("is its own inverse over merged input", () => {
    const dirty = [{ from: 10, to: 20 }, { from: 15, to: 30 }, { from: 60, to: 70 }];
    expect(invertRanges(invertRanges(dirty, 100), 100)).toEqual(mergeRanges(dirty));
  });
});
