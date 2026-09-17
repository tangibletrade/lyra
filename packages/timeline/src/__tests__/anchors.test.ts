import { describe, it, expect } from "vitest";
import { addItem, addTrack, emptyProject, sourceAt, timelineAt, anchorOf, resyncAnchored, type Project } from "../index.js";

/** Two picture clips from one asset, plus an overlay track. */
function fixture(opts: { speed?: number } = {}): Project {
  let p = emptyProject("proj_1", "T");
  p = addTrack(p, { kind: "video", id: "v", index: 2 });
  p = addTrack(p, { kind: "overlay", id: "o", index: 1 });
  p = addItem(p, { trackId: "v", item: {
    id: "a", type: "video", assetId: "vid", trackId: "v",
    start: 0, end: 10, trimStart: 100, trimEnd: 110,
    ...(opts.speed ? { timeRemap: { speed: opts.speed, reverse: false } } : {}) } as never });
  p = addItem(p, { trackId: "v", item: {
    id: "b", type: "video", assetId: "vid", trackId: "v",
    start: 10, end: 16, trimStart: 200, trimEnd: 206 } as never });
  return p;
}
const card = (p: Project, at: number, anchor?: { assetId: string; sourceTime: number }) =>
  addItem(p, { trackId: "o", item: {
    id: "card", type: "text", trackId: "o", start: at, end: at + 2,
    text: "x", ...(anchor ? { anchor } : {}) } as never });

describe("source <-> timeline mapping", () => {
  it("maps a timeline second onto the footage under it", () => {
    expect(sourceAt(fixture(), 3)).toEqual({ assetId: "vid", sourceTime: 103 });
    expect(sourceAt(fixture(), 12)).toEqual({ assetId: "vid", sourceTime: 202 });
  });

  it("returns null past the end of the cut", () => {
    expect(sourceAt(fixture(), 99)).toBeNull();
  });

  it("honours time-remap in both directions", () => {
    // at 0.5x, one timeline second consumes half a second of source
    const p = fixture({ speed: 0.5 });
    expect(sourceAt(p, 4)).toEqual({ assetId: "vid", sourceTime: 102 });
    expect(timelineAt(p, "vid", 102)).toBe(4);
  });

  it("round-trips", () => {
    const p = fixture();
    const s = sourceAt(p, 7.5)!;
    expect(timelineAt(p, s.assetId, s.sourceTime)).toBe(7.5);
  });
});

describe("resyncAnchored", () => {
  it("does nothing when the cut has not moved", () => {
    const p = card(fixture(), 3, { assetId: "vid", sourceTime: 103 });
    expect(resyncAnchored(p).moves).toEqual([]);
  });

  it("follows the footage when the clip above it is retimed", () => {
    // clip `a` now starts 5s later; the card should ride along
    let p = fixture();
    p = card(p, 3, { assetId: "vid", sourceTime: 103 });
    const shifted: Project = { ...p, tracks: p.tracks.map((t) => t.id !== "v" ? t : {
      ...t, items: t.items.map((i) => i.id === "a" ? { ...i, start: 5, end: 15 } : i) }) };
    const { moves } = resyncAnchored(shifted);
    expect(moves).toEqual([{ itemId: "card", from: 3, to: 8 }]);
  });

  it("reports an overlay as orphaned rather than guessing, when its footage is cut out", () => {
    let p = fixture();
    p = card(p, 3, { assetId: "vid", sourceTime: 999 });   // never in the cut
    const { moves, orphaned } = resyncAnchored(p);
    expect(moves).toEqual([]);
    expect(orphaned).toEqual([{ itemId: "card", assetId: "vid", sourceTime: 999 }]);
  });

  it("ignores overlays with no anchor", () => {
    const p = card(fixture(), 3);
    expect(resyncAnchored(p)).toEqual({ moves: [], orphaned: [] });
  });

  it("anchorOf pins an item to the footage under its start", () => {
    const p = card(fixture(), 12);
    const item = p.tracks.flatMap((t) => t.items).find((i) => i.id === "card")!;
    expect(anchorOf(p, item)).toEqual({ assetId: "vid", sourceTime: 202 });
  });
});
