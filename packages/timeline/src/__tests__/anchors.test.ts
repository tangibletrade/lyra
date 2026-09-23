import { describe, it, expect } from "vitest";
import { addItem, addTrack, emptyProject, sourceAt, timelineAt, anchorOf, resyncAnchored, autoAnchor, type Project } from "../index.js";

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

describe("autoAnchor", () => {
  const move = (p: Project, id: string, start: number): Project => ({
    ...p, tracks: p.tracks.map((t) => ({ ...t,
      items: t.items.map((i) => i.id === id ? { ...i, start, end: start + (i.end - i.start) } : i) })) });

  it("pins a newly added overlay to the footage under it", () => {
    const before = fixture();
    const after = card(before, 12);
    const out = autoAnchor(before, after, ["card"]);
    const item = out.tracks.flatMap((t) => t.items).find((i) => i.id === "card")!;
    expect((item as { anchor?: unknown }).anchor).toEqual({ assetId: "vid", sourceTime: 202 });
  });

  it("re-aims the anchor when the USER moves the overlay — it does not drag it back", () => {
    const before = card(fixture(), 3, { assetId: "vid", sourceTime: 103 });
    const after = move(before, "card", 12);
    const out = autoAnchor(before, after, ["card"]);
    const item = out.tracks.flatMap((t) => t.items).find((i) => i.id === "card")!;
    expect(item.start).toBe(12);                                    // stays where it was put
    expect((item as { anchor?: unknown }).anchor).toEqual({ assetId: "vid", sourceTime: 202 });
  });

  it("drags anchored overlays along when the PICTURE is retimed", () => {
    const before = card(fixture(), 3, { assetId: "vid", sourceTime: 103 });
    const after: Project = { ...before, tracks: before.tracks.map((t) => t.id !== "v" ? t : {
      ...t, items: t.items.map((i) => i.id === "a" ? { ...i, start: 5, end: 15 } : i) }) };
    const out = autoAnchor(before, after, ["a"]);
    expect(out.tracks.flatMap((t) => t.items).find((i) => i.id === "card")!.start).toBe(8);
  });

  it("leaves un-anchored overlays alone, so old projects are unaffected", () => {
    const before = card(fixture(), 3);                              // no anchor
    const after: Project = { ...before, tracks: before.tracks.map((t) => t.id !== "v" ? t : {
      ...t, items: t.items.map((i) => i.id === "a" ? { ...i, start: 5, end: 15 } : i) }) };
    const out = autoAnchor(before, after, ["a"]);
    expect(out.tracks.flatMap((t) => t.items).find((i) => i.id === "card")!.start).toBe(3);
  });

  it("preserves item duration when it follows the footage", () => {
    const before = card(fixture(), 3, { assetId: "vid", sourceTime: 103 });
    const after: Project = { ...before, tracks: before.tracks.map((t) => t.id !== "v" ? t : {
      ...t, items: t.items.map((i) => i.id === "a" ? { ...i, start: 5, end: 15 } : i) }) };
    const out = autoAnchor(before, after, ["a"]);
    const item = out.tracks.flatMap((t) => t.items).find((i) => i.id === "card")!;
    expect(item.end - item.start).toBe(2);
  });
});

/* -------------------------------------------------------------------------- */
/* Stills on a video track are not anchorable                                 */
/* -------------------------------------------------------------------------- */

describe("anchors ignore clips with no source window", () => {
  it("never produces a non-finite sourceTime for a still", () => {
    // A b-roll photo on a video track has no trimStart/trimEnd. Treating it as
    // picture made sourceAt return NaN, which serialises to null and makes the
    // whole project fail schema validation on every read and write.
    let p = emptyProject("proj_still", "Stills");
    p = addTrack(p, { kind: "video", id: "track_v", index: 1 });
    p = addItem(p, {
      trackId: "track_v",
      item: {
        type: "image",
        assetId: "image_1",
        start: 0,
        end: 2,
        trackId: "track_v",
      } as never,
    });

    // No anchor at all is the right answer — a still has no source moment.
    // What must never happen is an anchor whose sourceTime serialises to null.
    const a = sourceAt(p, 1);
    expect(a).toBeNull();
    expect(anchorOf(p, p.tracks[0]!.items[0]!)).toBeNull();
  });

  it("still anchors to a real video clip under the same playhead", () => {
    let p = emptyProject("proj_mix", "Mixed");
    p = addTrack(p, { kind: "video", id: "track_v", index: 1 });
    p = addItem(p, {
      trackId: "track_v",
      item: {
        type: "video",
        assetId: "video_1",
        start: 0,
        end: 4,
        trimStart: 10,
        trimEnd: 14,
        trackId: "track_v",
      } as never,
    });

    const a = sourceAt(p, 1);
    expect(a).not.toBeNull();
    expect(a!.assetId).toBe("video_1");
    expect(a!.sourceTime).toBeCloseTo(11, 4);
  });
});
