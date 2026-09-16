import { describe, it, expect } from "vitest";
import {
  addItem,
  addTrack,
  emptyProject,
  editItemProperties,
  type Project,
} from "@lyra/timeline";
import { renderStatusFrom, projectFrameCount } from "../status.js";
import type { RenderCacheEntry } from "../incremental.js";

/** 100s of picture at 30fps with one caption over it = 3000 frames. */
function base(): Project {
  let p = emptyProject("proj_1", "Test");
  p = addTrack(p, { kind: "video", id: "v", index: 2 });
  p = addTrack(p, { kind: "overlay", id: "o", index: 1 });
  p = addItem(p, {
    trackId: "v",
    item: {
      type: "video",
      assetId: "video_1",
      start: 0,
      end: 100,
      trackId: "v",
      trimStart: 0,
      trimEnd: 100,
    } as never,
  });
  p = addItem(p, {
    trackId: "o",
    item: {
      type: "caption",
      start: 10,
      end: 12,
      trackId: "o",
      words: [{ text: "one", start: 10, end: 12 }],
    } as never,
  });
  return p;
}

function cacheOf(p: Project, over: Partial<RenderCacheEntry> = {}): RenderCacheEntry {
  return {
    project: p,
    outputPath: "C:/nope.mov",
    frames: projectFrameCount(p, p.fps ?? 30),
    fps: p.fps ?? 30,
    width: p.width,
    height: p.height,
    kind: "overlay",
    savedAt: 1,
    ...over,
  };
}

const captionId = (p: Project) => p.tracks.find((t) => t.id === "o")!.items[0]!.id;
const total = (rs: Array<{ from: number; to: number }>) =>
  rs.reduce((s, r) => s + (r.to - r.from), 0);

describe("renderStatusFrom", () => {
  it("is entirely clean when the document has not changed", () => {
    const p = base();
    const s = renderStatusFrom(cacheOf(p), p);
    expect(s.reusable).toBe(true);
    expect(s.dirty).toEqual([]);
    expect(s.dirtyFraction).toBe(0);
    expect(total(s.clean)).toBe(3000);
  });

  it("is entirely cold with no previous render", () => {
    const p = base();
    const s = renderStatusFrom(null, p);
    expect(s.reusable).toBe(false);
    expect(s.clean).toEqual([]);
    expect(s.dirtyFraction).toBe(1);
    expect(s.invalidatedBy).toContain("no previous render");
  });

  it("marks only the changed caption dirty and the rest clean", () => {
    const p = base();
    const next = editItemProperties(p, {
      itemId: captionId(p),
      patch: { style: { fontSize: 99 } } as never,
    });
    const s = renderStatusFrom(cacheOf(p), next);
    expect(s.dirtyFraction).toBeLessThan(0.03);
    // clean and dirty must together account for every frame exactly once
    expect(total(s.clean) + total(s.dirty)).toBe(3000);
    expect(s.cleanTrackIds).toContain("v");
    expect(s.dirtyTrackIds).toEqual(["o"]);
  });

  it("goes cold — not amber — when the timeline length no longer matches", () => {
    const p = base();
    const cached = cacheOf(p, { frames: 2500 });
    const s = renderStatusFrom(cached, p);
    expect(s.reusable).toBe(false);
    expect(s.dirtyFraction).toBe(1);
    expect(s.invalidatedBy[0]).toMatch(/longer or shorter/);
    // the record still exists, so its age is still reported
    expect(s.cachedAt).toBe(1);
  });

  it("goes cold when the frame rate changed", () => {
    const p = base();
    const s = renderStatusFrom(cacheOf(p, { fps: 24 }), p);
    expect(s.reusable).toBe(false);
    expect(s.invalidatedBy[0]).toMatch(/frame rate/);
  });

  it("goes cold when the canvas changed, rather than claiming a partial reuse", () => {
    const p = base();
    const resized: Project = { ...p, width: p.width * 2, height: p.height * 2 };
    const s = renderStatusFrom(cacheOf(p), resized);
    expect(s.reusable).toBe(false);
    expect(s.dirtyFraction).toBe(1);
  });
});
