import { describe, it, expect } from "vitest";
import { addItem, addTrack, emptyProject, rippleGap, OpError, type Project } from "../index.js";

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

function video(
  p: Project,
  trackId: string,
  o: { id: string; start: number; end: number; trimStart?: number; trimEnd?: number },
): Project {
  return addItem(p, {
    trackId,
    item: {
      id: o.id,
      type: "video",
      assetId: "video_1",
      start: o.start,
      end: o.end,
      trackId,
      trimStart: o.trimStart ?? 0,
      trimEnd: o.trimEnd ?? o.end - o.start,
    } as never,
  });
}

function caption(
  p: Project,
  trackId: string,
  o: { id: string; start: number; end: number; words: string[] },
): Project {
  const step = (o.end - o.start) / o.words.length;
  return addItem(p, {
    trackId,
    item: {
      id: o.id,
      type: "caption",
      start: o.start,
      end: o.end,
      trackId,
      // words carry ABSOLUTE timeline seconds — that is the whole hazard here
      words: o.words.map((text, i) => ({
        text,
        start: o.start + i * step,
        end: o.start + (i + 1) * step,
      })),
    } as never,
  });
}

/** A main video track plus an overlay of captions above it. */
function fixture(): Project {
  let p = emptyProject("proj_1", "Test");
  p = addTrack(p, { kind: "video", index: 2, id: "v" });
  p = addTrack(p, { kind: "overlay", index: 1, id: "o" });
  p = video(p, "v", { id: "a", start: 0, end: 4 });
  p = video(p, "v", { id: "b", start: 4, end: 6 }); // entirely inside the gap
  p = video(p, "v", { id: "c", start: 6, end: 10 });
  p = caption(p, "o", { id: "cap_before", start: 0, end: 2, words: ["one", "two"] });
  p = caption(p, "o", { id: "cap_straddle_in", start: 3, end: 5, words: ["in", "gap"] });
  p = caption(p, "o", { id: "cap_straddle_past", start: 3.5, end: 8, words: ["spans", "past"] });
  p = caption(p, "o", { id: "cap_after", start: 7, end: 9, words: ["after", "gap"] });
  return p;
}

const byId = (p: Project, id: string) =>
  p.tracks.flatMap((t) => t.items).find((i) => i.id === id);

/* -------------------------------------------------------------------------- */

describe("rippleGap", () => {
  it("removes items that lie entirely inside the gap", () => {
    const out = rippleGap(fixture(), { start: 4, end: 6 });
    expect(byId(out, "b")).toBeUndefined();
    expect(byId(out, "cap_straddle_in")).toBeDefined(); // starts before the gap
  });

  it("closes the gap on the main track", () => {
    const out = rippleGap(fixture(), { start: 4, end: 6 });
    const a = byId(out, "a")!;
    const c = byId(out, "c")!;
    expect(a.end).toBeCloseTo(4, 6);
    expect(c.start).toBeCloseTo(4, 6); // was 6, shifted left by the 2s gap
    expect(c.end).toBeCloseTo(8, 6);
  });

  it("shifts every track by the same amount, not just the one with the gap", () => {
    const out = rippleGap(fixture(), { start: 4, end: 6 });
    const capAfter = byId(out, "cap_after")!;
    expect(capAfter.start).toBeCloseTo(5, 6); // 7 - 2
    expect(capAfter.end).toBeCloseTo(7, 6);
  });

  it("carries caption words with the shift", () => {
    const out = rippleGap(fixture(), { start: 4, end: 6 });
    const cap = byId(out, "cap_after") as { start: number; words: { start: number }[] };
    // if words did not move, the caption renders empty — they must still line
    // up with the item's own window
    expect(cap.words[0]!.start).toBeCloseTo(cap.start, 6);
  });

  it("cuts the tail of an item that ends INSIDE the gap back to the gap start", () => {
    const out = rippleGap(fixture(), { start: 4, end: 6 });
    const cap = byId(out, "cap_straddle_in")!;
    expect(cap.start).toBeCloseTo(3, 6);
    expect(cap.end).toBeCloseTo(4, 6);
  });

  it("shortens an item spanning PAST the gap by the gap length only", () => {
    const out = rippleGap(fixture(), { start: 4, end: 6 });
    const cap = byId(out, "cap_straddle_past")!;
    // 3.5..8 loses exactly the 2s gap -> 3.5..6, NOT truncated back to 4
    expect(cap.start).toBeCloseTo(3.5, 6);
    expect(cap.end).toBeCloseTo(6, 6);
  });

  it("leaves everything before the gap untouched", () => {
    const out = rippleGap(fixture(), { start: 4, end: 6 });
    const cap = byId(out, "cap_before")!;
    expect(cap.start).toBeCloseTo(0, 6);
    expect(cap.end).toBeCloseTo(2, 6);
  });

  it("adjusts media trims when a tail is cut", () => {
    let p = emptyProject("proj_1", "Test");
    p = addTrack(p, { kind: "video", index: 1, id: "v" });
    p = video(p, "v", { id: "x", start: 0, end: 10, trimStart: 5, trimEnd: 15 });
    const out = rippleGap(p, { start: 4, end: 6 });
    const x = byId(out, "x") as { end: number; trimEnd: number };
    expect(x.end).toBeCloseTo(8, 6);
    expect(x.trimEnd).toBeCloseTo(13, 6); // shortened by the same 2s
  });

  it("rejects a non-positive range", () => {
    expect(() => rippleGap(fixture(), { start: 5, end: 5 })).toThrow(OpError);
    expect(() => rippleGap(fixture(), { start: 5, end: 4 })).toThrow(OpError);
    expect(() => rippleGap(fixture(), { start: -1, end: 2 })).toThrow(OpError);
  });
});
