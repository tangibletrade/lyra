import { describe, it, expect } from "vitest";
import { Project as ProjectSchema, type Project } from "@lyra/timeline";
import { checkDraft } from "../draft-check.js";
import { applyOp } from "../../ops-registry.js";

/**
 * checkDraft is the post-build lint: it must REPAIR mechanical faults
 * (gaps, slivers, overhangs, overlapping captions) so a finished timeline is
 * genuinely safe to render, and REPORT the rest (missing footage, a loud
 * mix, a silent cut) for the user to judge. What's asserted here is the
 * contract a caller relies on: `ops` fold cleanly onto the document, the
 * result is actually clean afterwards, and each fault surfaces under its
 * own code with the right severity.
 */

function project(tracks: Array<Record<string, unknown>>): Project {
  return ProjectSchema.parse({
    id: "proj_check_test",
    name: "check test",
    width: 1080,
    height: 1920,
    fps: 30,
    version: 1,
    tracks,
  });
}

function fold(doc: Project, ops: ReturnType<typeof checkDraft>["ops"]): Project {
  let next = doc;
  for (const op of ops) next = applyOp(next, op.op, op.args);
  return next;
}

const READY_ASSET = { id: "a", status: "ready" as const };

describe("checkDraft", () => {
  it("leaves a clean timeline untouched", () => {
    const doc = project([
      {
        id: "t_video",
        index: 1,
        kind: "video",
        items: [
          { id: "v1", type: "video", trackId: "t_video", start: 0, end: 3, assetId: "a", trimStart: 0, trimEnd: 3 },
          { id: "v2", type: "video", trackId: "t_video", start: 3, end: 6, assetId: "a", trimStart: 3, trimEnd: 6 },
          { id: "v3", type: "video", trackId: "t_video", start: 6, end: 9, assetId: "a", trimStart: 6, trimEnd: 9 },
        ],
      },
    ]);

    const result = checkDraft(doc, [READY_ASSET]);

    expect(result.ops).toEqual([]);
    expect(result.findings).toEqual([]);
    expect(result.fixed).toBe(0);
    expect(result.warnings).toBe(0);
  });

  it("closes a leading gap and a mid-timeline gap, drops a trailing sliver, and trims an overhanging caption", () => {
    // Main track: a 1.0s leading gap, clip2 -> clip3 has a 0.5s gap, and a
    // 0.2s sliver hangs off the very end. A caption starts 0.5s into clip 2
    // and overhangs the final picture end by 2s.
    const doc = project([
      {
        id: "t_video",
        index: 1,
        kind: "video",
        items: [
          { id: "v1", type: "video", trackId: "t_video", start: 1.0, end: 4.0, assetId: "a", trimStart: 0, trimEnd: 3 },
          { id: "v2", type: "video", trackId: "t_video", start: 4.0, end: 7.0, assetId: "a", trimStart: 3, trimEnd: 6 },
          { id: "v3", type: "video", trackId: "t_video", start: 7.5, end: 10.5, assetId: "a", trimStart: 6, trimEnd: 9 },
          { id: "v4", type: "video", trackId: "t_video", start: 10.5, end: 10.7, assetId: "a", trimStart: 9, trimEnd: 9.2 },
        ],
      },
      {
        id: "t_caption",
        index: 2,
        kind: "overlay",
        items: [{ id: "c1", type: "caption", trackId: "t_caption", start: 4.5, end: 12.0, words: [] }],
      },
    ]);

    const result = checkDraft(doc, [READY_ASSET]);

    const codes = result.findings.map((f) => f.code).sort();
    expect(codes).toEqual(["GAP", "LEADING_GAP", "OVERHANG", "SLIVER"].sort());
    for (const f of result.findings) expect(f.severity).toBe("fixed");

    const after = fold(doc, result.ops);
    const videoTrack = after.tracks.find((t) => t.id === "t_video")!;
    const picture = videoTrack.items.slice().sort((a, b) => a.start - b.start);

    // Sliver gone.
    expect(picture.map((i) => i.id)).toEqual(["v1", "v2", "v3"]);
    // Starts at 0 and is contiguous.
    expect(picture[0]!.start).toBeCloseTo(0, 2);
    expect(picture[0]!.end).toBeCloseTo(picture[1]!.start, 2);
    expect(picture[1]!.end).toBeCloseTo(picture[2]!.start, 2);

    const pictureEnd = picture[2]!.end;
    const caption = after.tracks.find((t) => t.id === "t_caption")!.items.find((i) => i.id === "c1")!;
    // Caption end trimmed flush with the picture end.
    expect(caption.end).toBeCloseTo(pictureEnd, 2);
    // Caption keeps its relative offset into clip 2 (0.5s in) — it was never
    // touched by the mid-timeline gap closure, only the leading-gap shift.
    expect(caption.start - picture[1]!.start).toBeCloseTo(0.5, 2);
  });

  it("trims the first of two overlapping captions to the second's start", () => {
    const doc = project([
      {
        id: "t_video",
        index: 1,
        kind: "video",
        items: [{ id: "v1", type: "video", trackId: "t_video", start: 0, end: 10, assetId: "a", trimStart: 0, trimEnd: 10 }],
      },
      {
        id: "t_caption",
        index: 2,
        kind: "overlay",
        items: [
          { id: "c1", type: "caption", trackId: "t_caption", start: 1, end: 5, words: [] },
          { id: "c2", type: "caption", trackId: "t_caption", start: 4, end: 7, words: [] },
        ],
      },
    ]);

    const result = checkDraft(doc, [READY_ASSET]);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.code).toBe("CAPTION_OVERLAP");
    expect(result.findings[0]!.severity).toBe("fixed");

    const after = fold(doc, result.ops);
    const captions = after.tracks.find((t) => t.id === "t_caption")!.items;
    const c1 = captions.find((i) => i.id === "c1")!;
    const c2 = captions.find((i) => i.id === "c2")!;
    expect(c1.end).toBeCloseTo(c2.start, 2);
  });

  it("warns on a missing asset and a music bed loud enough to clip over dialogue, with no ops", () => {
    const doc = project([
      {
        id: "t_video",
        index: 1,
        kind: "video",
        items: [
          {
            id: "v1",
            type: "video",
            trackId: "t_video",
            start: 0,
            end: 5,
            assetId: "missing_asset",
            trimStart: 0,
            trimEnd: 5,
            volume: 1.0,
          },
        ],
      },
      {
        id: "t_audio",
        index: 2,
        kind: "audio",
        items: [
          {
            id: "a1",
            type: "audio",
            trackId: "t_audio",
            start: 0,
            end: 5,
            assetId: "music",
            trimStart: 0,
            trimEnd: 5,
            volume: 1.0,
          },
        ],
      },
    ]);

    const result = checkDraft(doc, [{ id: "music", status: "ready" }]);

    expect(result.ops).toEqual([]);
    const codes = result.findings.map((f) => f.code).sort();
    expect(codes).toEqual(["LOUD_MIX", "MISSING_ASSET"]);
    for (const f of result.findings) expect(f.severity).toBe("warn");
    const missing = result.findings.find((f) => f.code === "MISSING_ASSET")!;
    expect(missing.itemIds).toEqual(["v1"]);
    const loud = result.findings.find((f) => f.code === "LOUD_MIX")!;
    expect(loud.itemIds).toEqual(["a1"]);
  });

  it("reports EMPTY only when the main track has no picture", () => {
    const doc = project([{ id: "t_video", index: 1, kind: "video", items: [] }]);

    const result = checkDraft(doc, []);

    expect(result.ops).toEqual([]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.code).toBe("EMPTY");
    expect(result.findings[0]!.severity).toBe("warn");
  });
});
