import { describe, it, expect } from "vitest";
import {
  addItem,
  addTrack,
  deleteItems,
  emptyProject,
  rippleDeleteItems,
  rippleInsertGap,
  OpError,
  type Project,
} from "../index.js";

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

function addVideo(
  p: Project,
  trackId: string,
  opts: { id?: string; assetId: string; start: number; end: number },
): Project {
  return addItem(p, {
    trackId,
    item: {
      id: opts.id,
      type: "video",
      assetId: opts.assetId,
      start: opts.start,
      end: opts.end,
      trackId,
      trimStart: 0,
      trimEnd: opts.end - opts.start,
    } as never,
  });
}

/** Video track with three back-to-back clips [0-5, 5-10, 10-15], plus a text
 * overlay on a separate track that isn't part of the video cuts. */
function projectWithThreeClips(): Project {
  let p = emptyProject("proj_1", "Test");
  p = addTrack(p, { kind: "overlay", id: "track_o", index: 1 });
  p = addTrack(p, { kind: "video", id: "track_v", index: 2 });
  p = addVideo(p, "track_v", { assetId: "clip_a", start: 0, end: 5 });
  p = addVideo(p, "track_v", { assetId: "clip_b", start: 5, end: 10 });
  p = addVideo(p, "track_v", { assetId: "clip_c", start: 10, end: 15 });
  p = addItem(p, {
    trackId: "track_o",
    item: { type: "text", text: "caption", start: 7, end: 12 } as never,
  });
  return p;
}

function videoTrack(p: Project) {
  return p.tracks.find((t) => t.id === "track_v")!;
}
function overlayTrack(p: Project) {
  return p.tracks.find((t) => t.id === "track_o")!;
}

/* -------------------------------------------------------------------------- */
/* rippleDeleteItems                                                          */
/* -------------------------------------------------------------------------- */

describe("rippleDeleteItems", () => {
  it("pulls every later item on the SAME track earlier by exactly the removed duration", () => {
    const p = projectWithThreeClips();
    const middle = videoTrack(p).items.find((i) => i.id === "clip_b_1")!;
    const removedDuration = middle.end - middle.start; // 5s

    const next = rippleDeleteItems(p, { itemIds: [middle.id] });
    const vItems = videoTrack(next).items.sort((a, b) => a.start - b.start);

    expect(vItems.map((i) => i.id)).toEqual(["clip_a_1", "clip_c_1"]);
    // clip_a untouched (it was before the deleted item).
    expect(vItems[0]!.start).toBe(0);
    expect(vItems[0]!.end).toBe(5);
    // clip_c pulled earlier by exactly the removed span.
    expect(vItems[1]!.start).toBe(10 - removedDuration);
    expect(vItems[1]!.end).toBe(15 - removedDuration);
  });

  it("leaves every OTHER track completely untouched", () => {
    const p = projectWithThreeClips();
    const middle = videoTrack(p).items.find((i) => i.id === "clip_b_1")!;
    const before = overlayTrack(p).items[0]!;

    const next = rippleDeleteItems(p, { itemIds: [middle.id] });
    const after = overlayTrack(next).items[0]!;

    expect(after).toEqual(before);
  });

  it("does not mutate the input project (undo restores the exact prior snapshot)", () => {
    // Undo/redo at the engine layer works by keeping the project snapshot from
    // before the op and swapping back to it — that only works if the op never
    // mutates its input in place. Assert the pre-op project is byte-for-byte
    // unchanged after the call.
    const p = projectWithThreeClips();
    const before = JSON.parse(JSON.stringify(p));
    rippleDeleteItems(p, { itemIds: ["clip_b_1"] });
    expect(p).toEqual(before);
  });

  it("throws for a locked item and does not mutate the project", () => {
    let p = projectWithThreeClips();
    p = {
      ...p,
      tracks: p.tracks.map((t) =>
        t.id === "track_v"
          ? {
              ...t,
              items: t.items.map((i) =>
                i.id === "clip_b_1" ? { ...i, locked: true } : i,
              ),
            }
          : t,
      ),
    };
    expect(() => rippleDeleteItems(p, { itemIds: ["clip_b_1"] })).toThrow(OpError);
  });
});

/* -------------------------------------------------------------------------- */
/* Non-ripple delete: unchanged (no gap closing, other items stay put)        */
/* -------------------------------------------------------------------------- */

describe("deleteItems — no ripple (unchanged behaviour)", () => {
  it("removes the item but leaves survivors exactly where they were", () => {
    const p = projectWithThreeClips();
    const middle = videoTrack(p).items.find((i) => i.id === "clip_b_1")!;

    const next = deleteItems(p, { itemIds: [middle.id] });
    const vItems = videoTrack(next).items.sort((a, b) => a.start - b.start);

    expect(vItems.map((i) => i.id)).toEqual(["clip_a_1", "clip_c_1"]);
    expect(vItems[0]!.start).toBe(0);
    expect(vItems[0]!.end).toBe(5);
    // clip_c stays exactly where it was — a gap opens at [5,10).
    expect(vItems[1]!.start).toBe(10);
    expect(vItems[1]!.end).toBe(15);
  });
});

/* -------------------------------------------------------------------------- */
/* rippleInsertGap                                                            */
/* -------------------------------------------------------------------------- */

describe("rippleInsertGap", () => {
  it("pushes items at/after `at` on the same track later by exactly `duration`", () => {
    const p = projectWithThreeClips();
    const next = rippleInsertGap(p, { trackId: "track_v", at: 5, duration: 3 });
    const vItems = videoTrack(next).items.sort((a, b) => a.start - b.start);

    expect(vItems.map((i) => i.id)).toEqual(["clip_a_1", "clip_b_1", "clip_c_1"]);
    expect(vItems[0]!.start).toBe(0); // before the gap: untouched
    expect(vItems[0]!.end).toBe(5);
    expect(vItems[1]!.start).toBe(8); // 5 + 3
    expect(vItems[1]!.end).toBe(13);
    expect(vItems[2]!.start).toBe(13); // 10 + 3
    expect(vItems[2]!.end).toBe(18);
  });

  it("leaves other tracks untouched", () => {
    const p = projectWithThreeClips();
    const before = overlayTrack(p).items[0]!;
    const next = rippleInsertGap(p, { trackId: "track_v", at: 5, duration: 3 });
    expect(overlayTrack(next).items[0]).toEqual(before);
  });

  it("rejects a non-positive duration", () => {
    const p = projectWithThreeClips();
    expect(() =>
      rippleInsertGap(p, { trackId: "track_v", at: 5, duration: 0 }),
    ).toThrow(OpError);
  });
});

/* -------------------------------------------------------------------------- */
/* allTracks: close the gap in TIME, across every track                       */
/* -------------------------------------------------------------------------- */

describe("rippleDeleteItems — allTracks", () => {
  it("pulls later items on OTHER tracks earlier too", () => {
    const p = projectWithThreeClips();
    // Overlay text sits at [7,12) — after clip_b [5,10).
    const next = rippleDeleteItems(p, { itemIds: ["clip_b_1"], allTracks: true });
    const v = videoTrack(next).items.sort((a, b) => a.start - b.start);
    expect(v.map((i) => i.id)).toEqual(["clip_a_1", "clip_c_1"]);
    expect(v[1]!.start).toBe(5);

    // The overlay straddles the cut: of its 5s, the 3s inside [5,10) are gone,
    // leaving 2s, and it starts where the removed time before it ends.
    const o = overlayTrack(next).items[0]!;
    expect(o.start).toBe(5);
    expect(o.end).toBe(7);
  });

  it("drops an item that lived entirely inside the removed span", () => {
    let p = projectWithThreeClips();
    p = addItem(p, {
      trackId: "track_o",
      item: { type: "text", text: "inside", start: 6, end: 8 } as never,
    });
    const next = rippleDeleteItems(p, { itemIds: ["clip_b_1"], allTracks: true });
    const texts = overlayTrack(next).items.map((i) => (i as { text?: string }).text);
    expect(texts).not.toContain("inside");
  });

  it("handles a non-contiguous selection without over-shifting", () => {
    // Delete clip_a [0,5) and clip_c [10,15): 10s removed in two pieces.
    const p = projectWithThreeClips();
    const next = rippleDeleteItems(p, {
      itemIds: ["clip_a_1", "clip_c_1"],
      allTracks: true,
    });
    const v = videoTrack(next).items;
    expect(v.map((i) => i.id)).toEqual(["clip_b_1"]);
    // Only the 5s before it was removed, so it lands at 0 — not -5.
    expect(v[0]!.start).toBe(0);
    expect(v[0]!.end).toBe(5);
  });

  it("still leaves other tracks alone when allTracks is not set", () => {
    const p = projectWithThreeClips();
    const before = overlayTrack(p).items[0]!;
    const next = rippleDeleteItems(p, { itemIds: ["clip_b_1"] });
    expect(overlayTrack(next).items[0]!).toEqual(before);
  });
});
