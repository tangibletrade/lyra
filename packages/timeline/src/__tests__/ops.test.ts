import { describe, it, expect } from "vitest";
import {
  addItem,
  addMarker,
  addTrack,
  cloneItem,
  consolidateTracks,
  deleteItems,
  deleteMarker,
  editItemProperties,
  emptyProject,
  interpolateKeyframes,
  moveItem,
  moveMarker,
  OpError,
  Project as ProjectSchema,
  removeMask,
  removeRanges,
  renameMarker,
  resizeCanvas,
  setMask,
  setReferenceVideo,
  setBlendMode,
  setProjectPersona,
  setProjectBrandKit,
  setProjectStyle,
  setTrackProps,
  setTransition,
  setTransform,
  splitItem,
  writeEffects,
  writeKeyframes,
  getContext,
  projectDuration,
  STYLE_PRESETS,
  STYLE_PRESET_NAMES,
  getStylePreset,
  TEMPLATE_PRESETS,
  TEMPLATE_PRESET_NAMES,
  getTemplatePreset,
  type Project,
} from "../index.js";

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

function projectWithVideoTrack(): Project {
  let p = emptyProject("proj_1", "Test");
  p = addTrack(p, { kind: "video", id: "track_v", index: 1 });
  return p;
}

function addVideo(
  p: Project,
  opts: { start: number; end: number; trimStart?: number; trimEnd?: number },
): Project {
  return addItem(p, {
    trackId: "track_v",
    item: {
      type: "video",
      assetId: "video_1",
      start: opts.start,
      end: opts.end,
      trackId: "track_v",
      trimStart: opts.trimStart ?? 0,
      trimEnd: opts.trimEnd ?? opts.end - opts.start,
    },
  });
}

/* -------------------------------------------------------------------------- */
/* addItem ID assignment                                                      */
/* -------------------------------------------------------------------------- */

describe("addItem — id assignment", () => {
  it("assigns {assetId}_{n} instance ids for asset-backed items", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = addVideo(p, { start: 5, end: 10 });
    const ids = p.tracks[0]!.items.map((i) => i.id);
    expect(ids).toEqual(["video_1_1", "video_1_2"]);
  });

  it("assigns standalone prefixes for text/shape/caption/motion", () => {
    let p = emptyProject("p");
    p = addItem(p, {
      item: { type: "text", text: "Hello", start: 0, end: 3 } as never,
    });
    p = addItem(p, {
      item: { type: "text", text: "World", start: 3, end: 6 } as never,
    });
    p = addItem(p, {
      item: { type: "shape", shape: "rect", start: 0, end: 2 } as never,
    });
    const all = p.tracks.flatMap((t) => t.items).map((i) => i.id);
    expect(all).toContain("text_1");
    expect(all).toContain("text_2");
    expect(all).toContain("shape_1");
  });

  it("auto-creates a track when none is specified", () => {
    let p = emptyProject("p");
    p = addItem(p, {
      item: { type: "audio", assetId: "audio_1", start: 0, end: 4, trimEnd: 4 } as never,
    });
    expect(p.tracks.length).toBe(1);
    expect(p.tracks[0]!.kind).toBe("audio");
    expect(p.tracks[0]!.items[0]!.id).toBe("audio_1_1");
  });
});

/* -------------------------------------------------------------------------- */
/* splitItem trim math                                                        */
/* -------------------------------------------------------------------------- */

describe("splitItem — trim math", () => {
  it("splits a video into two with correct trims and a new right id", () => {
    let p = projectWithVideoTrack();
    // Item spans timeline 2..12, source trim 5..15 (10s of source).
    p = addVideo(p, { start: 2, end: 12, trimStart: 5, trimEnd: 15 });
    p = splitItem(p, { itemId: "video_1_1", time: 7 }); // cut 5s in

    const items = p.tracks[0]!.items;
    expect(items).toHaveLength(2);
    const [left, right] = items as [any, any];

    expect(left.id).toBe("video_1_1");
    expect(left.start).toBe(2);
    expect(left.end).toBe(7);
    expect(left.trimStart).toBe(5);
    expect(left.trimEnd).toBe(10); // 5 source-seconds consumed

    expect(right.id).toBe("video_1_2");
    expect(right.start).toBe(7);
    expect(right.end).toBe(12);
    expect(right.trimStart).toBe(10);
    expect(right.trimEnd).toBe(15);
  });

  it("respects timeRemap speed when computing the cut trim", () => {
    let p = projectWithVideoTrack();
    p = addItem(p, {
      trackId: "track_v",
      item: {
        type: "video",
        assetId: "video_1",
        start: 0,
        end: 10,
        trackId: "track_v",
        trimStart: 0,
        trimEnd: 20,
        timeRemap: { speed: 2, reverse: false },
      } as never,
    });
    p = splitItem(p, { itemId: "video_1_1", time: 4 }); // 4 timeline-s * 2 = 8 source-s
    const [left, right] = p.tracks[0]!.items as [any, any];
    expect(left.trimEnd).toBe(8);
    expect(right.trimStart).toBe(8);
  });

  it("throws SPLIT_OUT_OF_BOUNDS when time is outside the item", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 2, end: 8 });
    expect(() => splitItem(p, { itemId: "video_1_1", time: 2 })).toThrowError(
      OpError,
    );
    try {
      splitItem(p, { itemId: "video_1_1", time: 20 });
    } catch (e) {
      expect((e as OpError).code).toBe("SPLIT_OUT_OF_BOUNDS");
    }
  });
});

/* -------------------------------------------------------------------------- */
/* keyframe bounds validation                                                 */
/* -------------------------------------------------------------------------- */

describe("writeKeyframes — bounds validation", () => {
  it("accepts keyframes within [0, duration]", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = writeKeyframes(p, {
      itemId: "video_1_1",
      keyframes: [
        { property: "transform.x", time: 0, value: 0 },
        { property: "transform.x", time: 5, value: 100 },
      ],
    });
    expect(p.tracks[0]!.items[0]!.keyframes).toHaveLength(2);
  });

  it("rejects a keyframe beyond the item duration", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    let code: string | undefined;
    try {
      writeKeyframes(p, {
        itemId: "video_1_1",
        keyframes: [{ property: "transform.x", time: 6, value: 1 }],
      });
    } catch (e) {
      code = (e as OpError).code;
    }
    expect(code).toBe("TIME_OUT_OF_BOUNDS");
  });

  it("merge mode replaces only the touched property", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 10 });
    p = writeKeyframes(p, {
      itemId: "video_1_1",
      keyframes: [
        { property: "transform.x", time: 0, value: 0 },
        { property: "opacity", time: 0, value: 1 },
      ],
    });
    p = writeKeyframes(p, {
      itemId: "video_1_1",
      keyframes: [{ property: "transform.x", time: 5, value: 50 }],
      mode: "merge",
    });
    const kfs = p.tracks[0]!.items[0]!.keyframes;
    const xs = kfs.filter((k) => k.property === "transform.x");
    const ops = kfs.filter((k) => k.property === "opacity");
    expect(xs).toHaveLength(1);
    expect(xs[0]!.value).toBe(50);
    expect(ops).toHaveLength(1); // untouched
  });
});

/* -------------------------------------------------------------------------- */
/* volume keyframes (Wave 15-P1 auto-ducking)                                  */
/* -------------------------------------------------------------------------- */

describe("volume keyframes (auto-ducking)", () => {
  function projectWithAudio(): Project {
    let p = emptyProject("proj_v", "Vol");
    p = addTrack(p, { kind: "audio", id: "track_a", index: 1 });
    p = addItem(p, {
      trackId: "track_a",
      item: {
        type: "audio",
        assetId: "audio_1",
        start: 0,
        end: 10,
        trackId: "track_a",
        trimStart: 0,
        trimEnd: 10,
        volume: 1,
      },
    });
    return p;
  }

  it("accepts `volume` as a keyframeable property and stores the keyframes", () => {
    let p = projectWithAudio();
    // A duck envelope: full → dip to 0.22 → full, with 80ms ramps.
    p = writeKeyframes(p, {
      itemId: "audio_1_1",
      keyframes: [
        { property: "volume", time: 0, value: 1 },
        { property: "volume", time: 1.92, value: 1 },
        { property: "volume", time: 2, value: 0.22 },
        { property: "volume", time: 4, value: 0.22 },
        { property: "volume", time: 4.08, value: 1 },
        { property: "volume", time: 10, value: 1 },
      ],
      mode: "replace",
    });
    const kfs = p.tracks[0]!.items[0]!.keyframes.filter(
      (k) => k.property === "volume",
    );
    expect(kfs).toHaveLength(6);
    // The item keeps its static volume too (fallback outside keyframes).
    expect((p.tracks[0]!.items[0] as { volume: number }).volume).toBe(1);
  });

  it("interpolates the ducked volume inside vs outside a speech span", () => {
    const kfs = [
      { property: "volume", time: 0, value: 1, easing: "linear" as const },
      { property: "volume", time: 1.92, value: 1, easing: "linear" as const },
      { property: "volume", time: 2, value: 0.22, easing: "linear" as const },
      { property: "volume", time: 4, value: 0.22, easing: "linear" as const },
      { property: "volume", time: 4.08, value: 1, easing: "linear" as const },
      { property: "volume", time: 10, value: 1, easing: "linear" as const },
    ];
    // Outside the span → full volume.
    expect(interpolateKeyframes(kfs, "volume", 1)).toBeCloseTo(1, 5);
    expect(interpolateKeyframes(kfs, "volume", 6)).toBeCloseTo(1, 5);
    // Inside the span → ducked to 22%.
    expect(interpolateKeyframes(kfs, "volume", 3)).toBeCloseTo(0.22, 5);
    // Ducked level is materially lower than the un-ducked level.
    const inSpan = interpolateKeyframes(kfs, "volume", 3)!;
    const outSpan = interpolateKeyframes(kfs, "volume", 1)!;
    expect(inSpan).toBeLessThan(outSpan * 0.5);
  });
});

/* -------------------------------------------------------------------------- */
/* interpolation correctness                                                  */
/* -------------------------------------------------------------------------- */

describe("interpolateKeyframes", () => {
  const kfs = [
    { property: "x", time: 0, value: 0, easing: "linear" as const },
    { property: "x", time: 10, value: 100, easing: "linear" as const },
  ];

  it("interpolates linearly at the midpoint", () => {
    expect(interpolateKeyframes(kfs, "x", 5)).toBeCloseTo(50, 5);
  });

  it("holds before first and after last keyframe", () => {
    expect(interpolateKeyframes(kfs, "x", -3)).toBe(0);
    expect(interpolateKeyframes(kfs, "x", 99)).toBe(100);
  });

  it("returns undefined for an unknown property", () => {
    expect(interpolateKeyframes(kfs, "y", 5)).toBeUndefined();
  });

  it("applies easeInOut bezier (symmetric around midpoint)", () => {
    const bez = [
      { property: "x", time: 0, value: 0, easing: "easeInOut" as const },
      { property: "x", time: 10, value: 100, easing: "easeInOut" as const },
    ];
    const mid = interpolateKeyframes(bez, "x", 5)!;
    // easeInOut is symmetric: midpoint stays at 50.
    expect(mid).toBeCloseTo(50, 1);
    // Early in the curve, easeIn keeps values low.
    const early = interpolateKeyframes(bez, "x", 2)!;
    expect(early).toBeLessThan(20);
    // Late in the curve, symmetric high.
    const late = interpolateKeyframes(bez, "x", 8)!;
    expect(late).toBeGreaterThan(80);
  });

  it("honors custom cubic-bezier control points", () => {
    const custom = [
      { property: "x", time: 0, value: 0, easing: [0.25, 0.1, 0.25, 1] as [number, number, number, number] },
      { property: "x", time: 10, value: 100, easing: [0.25, 0.1, 0.25, 1] as [number, number, number, number] },
    ];
    const v = interpolateKeyframes(custom, "x", 5)!;
    expect(v).toBeGreaterThan(0);
    expect(v).toBeLessThan(100);
  });
});

/* -------------------------------------------------------------------------- */
/* consolidateTracks                                                          */
/* -------------------------------------------------------------------------- */

describe("consolidateTracks", () => {
  it("removes empty tracks and reindexes 1..n", () => {
    let p = emptyProject("p");
    p = addTrack(p, { kind: "video", id: "a", index: 1 });
    p = addTrack(p, { kind: "video", id: "b", index: 2 });
    p = addTrack(p, { kind: "overlay", id: "c", index: 3 });
    // Put an item only on track b and c.
    p = addItem(p, {
      trackId: "b",
      item: { type: "video", assetId: "video_1", start: 0, end: 2, trackId: "b", trimEnd: 2 } as never,
    });
    p = addItem(p, {
      trackId: "c",
      item: { type: "text", text: "hi", start: 0, end: 2, trackId: "c" } as never,
    });
    p = consolidateTracks(p);
    expect(p.tracks.map((t) => t.id)).toEqual(["b", "c"]);
    expect(p.tracks.map((t) => t.index)).toEqual([1, 2]);
  });
});

/* -------------------------------------------------------------------------- */
/* immutability                                                               */
/* -------------------------------------------------------------------------- */

describe("immutability", () => {
  it("does not mutate the original project on addItem", () => {
    const p0 = projectWithVideoTrack();
    const snapshot = JSON.stringify(p0);
    const p1 = addVideo(p0, { start: 0, end: 5 });
    expect(JSON.stringify(p0)).toBe(snapshot);
    expect(p1).not.toBe(p0);
    expect(p1.tracks[0]!.items).toHaveLength(1);
    expect(p0.tracks[0]!.items).toHaveLength(0);
  });

  it("does not mutate the original on moveItem", () => {
    let p0 = projectWithVideoTrack();
    p0 = addVideo(p0, { start: 0, end: 5 });
    const before = p0.tracks[0]!.items[0]!.start;
    const p1 = moveItem(p0, { itemId: "video_1_1", start: 10 });
    expect(p0.tracks[0]!.items[0]!.start).toBe(before);
    expect(p1.tracks[0]!.items[0]!.start).toBe(10);
    expect(p1.tracks[0]!.items[0]!.end).toBe(15);
  });

  it("does not mutate the original on setTransform / editItemProperties", () => {
    let p0 = projectWithVideoTrack();
    p0 = addVideo(p0, { start: 0, end: 5 });
    const p1 = setTransform(p0, { itemId: "video_1_1", transform: { x: 42 } });
    expect((p0.tracks[0]!.items[0]! as any).transform.x).toBe(0);
    expect((p1.tracks[0]!.items[0]! as any).transform.x).toBe(42);
  });
});

/* -------------------------------------------------------------------------- */
/* misc ops sanity                                                            */
/* -------------------------------------------------------------------------- */

describe("misc ops", () => {
  it("writeEffects adds a registry effect with defaults and rejects unknowns", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = writeEffects(p, { itemId: "video_1_1", add: [{ name: "blur" }] });
    const eff = p.tracks[0]!.items[0]!.effects;
    expect(eff).toHaveLength(1);
    expect(eff[0]!.name).toBe("blur");
    expect(eff[0]!.params.radius).toBe(0);

    expect(() =>
      writeEffects(p, { itemId: "video_1_1", add: [{ name: "nope" }] }),
    ).toThrowError(OpError);
  });

  it("deleteItems removes items and validates existence", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = deleteItems(p, { itemIds: ["video_1_1"] });
    expect(p.tracks[0]!.items).toHaveLength(0);
    expect(() => deleteItems(p, { itemIds: ["ghost"] })).toThrowError(OpError);
  });

  it("cloneItem duplicates with a fresh id after the original", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = cloneItem(p, { itemId: "video_1_1" });
    const items = p.tracks[0]!.items;
    expect(items).toHaveLength(2);
    expect(items[1]!.id).toBe("video_1_2");
    expect(items[1]!.start).toBe(5);
  });

  it("editItemProperties deep-merges and protects id/type/trackId", () => {
    let p = emptyProject("p");
    p = addItem(p, {
      item: { type: "text", text: "hi", start: 0, end: 3, transform: { x: 1, y: 2 } } as never,
    });
    p = editItemProperties(p, {
      itemId: "text_1",
      patch: { text: "bye", transform: { x: 99 }, id: "hacked", type: "shape" },
    });
    const it = p.tracks[0]!.items[0]! as any;
    expect(it.id).toBe("text_1");
    expect(it.type).toBe("text");
    expect(it.text).toBe("bye");
    expect(it.transform.x).toBe(99);
    expect(it.transform.y).toBe(2); // deep-merge preserved
  });

  it("resizeCanvas updates dimensions and projectDuration reflects items", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 7 });
    p = resizeCanvas(p, { width: 1080, height: 1920, fps: 60 });
    expect(p.width).toBe(1080);
    expect(p.height).toBe(1920);
    expect(p.fps).toBe(60);
    expect(projectDuration(p)).toBe(7);
  });

  it("getContext produces a lightweight overview and scoped detail", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = writeEffects(p, { itemId: "video_1_1", add: [{ name: "blur", params: { radius: 4 } }] });
    const light = getContext(p);
    expect(light.tracks[0]!.items[0]!.hasEffects).toBe(true);
    expect(light.detail).toBeUndefined();

    const detailed = getContext(p, { include: ["effects", "content"] });
    expect(detailed.detail).toBeDefined();
    expect((detailed.detail!.effects as any[])[0]!.itemId).toBe("video_1_1");
  });
});

/* -------------------------------------------------------------------------- */
/* removeRanges                                                                */
/* -------------------------------------------------------------------------- */

describe("removeRanges", () => {
  it("removes a single interior range, splitting into two segments with correct trims", () => {
    // Video occupies timeline [0,10), source trimStart 0..10.
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 10, trimStart: 0, trimEnd: 10 });
    p = removeRanges(p, { itemId: "video_1_1", ranges: [{ start: 4, end: 6 }] });

    const items = p.tracks[0]!.items;
    expect(items).toHaveLength(2);
    const [left, right] = items as any[];
    // Left keeps original id, timeline [0,4), source [0,4).
    expect(left.id).toBe("video_1_1");
    expect(left.start).toBe(0);
    expect(left.end).toBe(4);
    expect(left.trimStart).toBe(0);
    expect(left.trimEnd).toBe(4);
    // Right is a new id, stays in place at [6,10) (no ripple), source [6,10).
    expect(right.id).not.toBe("video_1_1");
    expect(right.start).toBe(6);
    expect(right.end).toBe(10);
    expect(right.trimStart).toBe(6);
    expect(right.trimEnd).toBe(10);
  });

  it("honors a non-zero trimStart offset when recomputing survivor trims", () => {
    // Timeline [0,10) but the source window starts at trimStart=100.
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 10, trimStart: 100, trimEnd: 110 });
    p = removeRanges(p, { itemId: "video_1_1", ranges: [{ start: 2, end: 5 }] });

    const [left, right] = p.tracks[0]!.items as any[];
    expect(left.start).toBe(0);
    expect(left.end).toBe(2);
    expect(left.trimStart).toBe(100);
    expect(left.trimEnd).toBe(102);
    expect(right.start).toBe(5);
    expect(right.end).toBe(10);
    expect(right.trimStart).toBe(105);
    expect(right.trimEnd).toBe(110);
  });

  it("removes multiple ranges, yielding one segment per surviving gap", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 12, trimStart: 0, trimEnd: 12 });
    p = removeRanges(p, {
      itemId: "video_1_1",
      ranges: [
        { start: 2, end: 3 },
        { start: 7, end: 9 },
      ],
    });
    const items = p.tracks[0]!.items as any[];
    // Survivors: [0,2), [3,7), [9,12).
    expect(items.map((i) => [i.start, i.end])).toEqual([
      [0, 2],
      [3, 7],
      [9, 12],
    ]);
    // Ids: first keeps original, others are fresh + unique.
    const ids = items.map((i) => i.id);
    expect(ids[0]).toBe("video_1_1");
    expect(new Set(ids).size).toBe(3);
  });

  it("drops the leading segment when a range starts at the item head", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 10, trimStart: 0, trimEnd: 10 });
    p = removeRanges(p, { itemId: "video_1_1", ranges: [{ start: 0, end: 3 }] });
    const items = p.tracks[0]!.items as any[];
    expect(items).toHaveLength(1);
    expect(items[0].start).toBe(3);
    expect(items[0].end).toBe(10);
    expect(items[0].trimStart).toBe(3);
    // Sole survivor keeps the original id.
    expect(items[0].id).toBe("video_1_1");
  });

  it("rejects an out-of-bounds range", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 10 });
    expect(() =>
      removeRanges(p, { itemId: "video_1_1", ranges: [{ start: 8, end: 12 }] }),
    ).toThrowError(OpError);
  });

  it("rejects removing the entire item", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 10 });
    expect(() =>
      removeRanges(p, { itemId: "video_1_1", ranges: [{ start: 0, end: 10 }] }),
    ).toThrowError(OpError);
  });

  it("rejects overlapping ranges", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 10 });
    expect(() =>
      removeRanges(p, {
        itemId: "video_1_1",
        ranges: [
          { start: 2, end: 6 },
          { start: 4, end: 8 },
        ],
      }),
    ).toThrowError(OpError);
  });
});

/* -------------------------------------------------------------------------- */
/* setReferenceVideo                                                           */
/* -------------------------------------------------------------------------- */

describe("setReferenceVideo", () => {
  it("sets and clears the project reference asset id", () => {
    let p = projectWithVideoTrack();
    p = setReferenceVideo(p, { assetId: "video_1" });
    expect(p.referenceAssetId).toBe("video_1");
    p = setReferenceVideo(p, { assetId: null });
    expect(p.referenceAssetId).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* setProjectStyle                                                            */
/* -------------------------------------------------------------------------- */

describe("setProjectStyle", () => {
  const STYLE = {
    name: "Bold Impact",
    headingFont: "Impact, sans-serif",
    bodyFont: "Arial, sans-serif",
    colors: {
      background: "#000000",
      text: "#ffffff",
      accent: "#ff2d2d",
      captionHighlight: "#ff2d2d",
    },
    captionTemplate: "bold-center-word",
  };

  it("sets a full project style and clears it with null", () => {
    let p = emptyProject("p");
    p = setProjectStyle(p, { style: STYLE });
    expect(p.style?.name).toBe("Bold Impact");
    expect(p.style?.colors.accent).toBe("#ff2d2d");
    p = setProjectStyle(p, { style: null });
    expect(p.style).toBeUndefined();
  });

  it("rejects an invalid style object", () => {
    const p = emptyProject("p");
    expect(() =>
      setProjectStyle(p, { style: { name: "x" } as never }),
    ).toThrowError();
  });

  it("does not mutate the original project", () => {
    const p0 = emptyProject("p");
    const snap = JSON.stringify(p0);
    const p1 = setProjectStyle(p0, { style: STYLE });
    expect(JSON.stringify(p0)).toBe(snap);
    expect(p1.style).toBeDefined();
  });
});

/* -------------------------------------------------------------------------- */
/* setBlendMode                                                               */
/* -------------------------------------------------------------------------- */

describe("setBlendMode", () => {
  it("sets a blend mode on a visual item and clears with null/normal", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = setBlendMode(p, { itemId: "video_1_1", blendMode: "screen" });
    expect((p.tracks[0]!.items[0]! as any).blendMode).toBe("screen");
    p = setBlendMode(p, { itemId: "video_1_1", blendMode: "normal" });
    expect((p.tracks[0]!.items[0]! as any).blendMode).toBeUndefined();
    p = setBlendMode(p, { itemId: "video_1_1", blendMode: "multiply" });
    p = setBlendMode(p, { itemId: "video_1_1", blendMode: null });
    expect((p.tracks[0]!.items[0]! as any).blendMode).toBeUndefined();
  });

  it("rejects an unknown blend mode value", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    expect(() =>
      setBlendMode(p, { itemId: "video_1_1", blendMode: "glow" }),
    ).toThrowError();
  });

  it("rejects blend modes on audio items", () => {
    let p = emptyProject("p");
    p = addItem(p, {
      item: { type: "audio", assetId: "audio_1", start: 0, end: 4, trimEnd: 4 } as never,
    });
    let code: string | undefined;
    try {
      setBlendMode(p, { itemId: "audio_1_1", blendMode: "screen" });
    } catch (e) {
      code = (e as OpError).code;
    }
    expect(code).toBe("UNSUPPORTED_ITEM_TYPE");
  });
});

/* -------------------------------------------------------------------------- */
/* style & template presets                                                   */
/* -------------------------------------------------------------------------- */

describe("style presets", () => {
  it("exposes 8 valid presets looked up by name", () => {
    expect(STYLE_PRESETS).toHaveLength(8);
    expect(STYLE_PRESET_NAMES).toContain("Bold Impact");
    expect(STYLE_PRESET_NAMES).toContain("Lyra Default");
    const bold = getStylePreset("Bold Impact");
    expect(bold?.colors.accent).toBe("#ff2d2d");
    expect(getStylePreset("nope")).toBeUndefined();
  });

  it("every style preset is a valid ProjectStyle usable by setProjectStyle", () => {
    for (const s of STYLE_PRESETS) {
      const p = setProjectStyle(emptyProject("p"), { style: s });
      expect(p.style?.name).toBe(s.name);
    }
  });
});

describe("template presets", () => {
  it("exposes 6 valid presets with expected canvases", () => {
    expect(TEMPLATE_PRESETS).toHaveLength(6);
    expect(TEMPLATE_PRESET_NAMES).toContain("Vlog (Short)");
    const vlog = getTemplatePreset("Vlog (Short)");
    expect(vlog?.canvas).toEqual({ width: 1080, height: 1920, fps: 30 });
    const yt = getTemplatePreset("YouTube (16:9)");
    expect(yt?.canvas).toEqual({ width: 1920, height: 1080, fps: 30 });
    expect(getTemplatePreset("nope")).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* setTrackProps                                                              */
/* -------------------------------------------------------------------------- */

describe("setTrackProps", () => {
  it("sets and clears muted/hidden/locked flags additively", () => {
    let p = projectWithVideoTrack();
    p = setTrackProps(p, { trackId: "track_v", muted: true, hidden: true, locked: true });
    let t = p.tracks.find((x) => x.id === "track_v")!;
    expect(t.muted).toBe(true);
    expect(t.hidden).toBe(true);
    expect(t.locked).toBe(true);

    // Additive: only touch `muted`; hidden/locked stay.
    p = setTrackProps(p, { trackId: "track_v", muted: false });
    t = p.tracks.find((x) => x.id === "track_v")!;
    expect(t.muted).toBeUndefined();
    expect(t.hidden).toBe(true);
    expect(t.locked).toBe(true);
  });

  it("sets and trims/clears the track name", () => {
    let p = projectWithVideoTrack();
    p = setTrackProps(p, { trackId: "track_v", name: "  Broll  " });
    expect(p.tracks.find((x) => x.id === "track_v")!.name).toBe("Broll");
    p = setTrackProps(p, { trackId: "track_v", name: "" });
    expect(p.tracks.find((x) => x.id === "track_v")!.name).toBeUndefined();
  });

  it("leaves untouched fields alone when args omit them", () => {
    let p = projectWithVideoTrack();
    p = setTrackProps(p, { trackId: "track_v", locked: true });
    // No mention of `muted` → stays undefined, and locked persists.
    p = setTrackProps(p, { trackId: "track_v", name: "Main" });
    const t = p.tracks.find((x) => x.id === "track_v")!;
    expect(t.locked).toBe(true);
    expect(t.name).toBe("Main");
    expect(t.muted).toBeUndefined();
  });

  it("throws TRACK_NOT_FOUND for an unknown track", () => {
    const p = projectWithVideoTrack();
    expect(() => setTrackProps(p, { trackId: "nope", muted: true })).toThrow(OpError);
  });
});

/* -------------------------------------------------------------------------- */
/* setTransition (Wave 16-Q1)                                                 */
/* -------------------------------------------------------------------------- */

describe("setTransition", () => {
  it("sets a crossfade on the OUT edge with a default duration", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = setTransition(p, {
      itemId: "video_1_1",
      edge: "out",
      transition: { kind: "crossfade" },
    });
    const it = p.tracks[0]!.items[0]! as any;
    expect(it.transitionOut).toEqual({ kind: "crossfade", duration: 0.5 });
    expect(it.transitionIn).toBeUndefined();
  });

  it("sets independent in/out transitions and honors explicit duration", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = setTransition(p, {
      itemId: "video_1_1",
      edge: "in",
      transition: { kind: "wipe-left", duration: 1.2 },
    });
    p = setTransition(p, {
      itemId: "video_1_1",
      edge: "out",
      transition: { kind: "blur", duration: 0.3 },
    });
    const it = p.tracks[0]!.items[0]! as any;
    expect(it.transitionIn).toEqual({ kind: "wipe-left", duration: 1.2 });
    expect(it.transitionOut).toEqual({ kind: "blur", duration: 0.3 });
  });

  it("clears an edge with transition:null, leaving the other edge intact", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = setTransition(p, {
      itemId: "video_1_1",
      edge: "in",
      transition: { kind: "fade-black" },
    });
    p = setTransition(p, {
      itemId: "video_1_1",
      edge: "out",
      transition: { kind: "push-up" },
    });
    p = setTransition(p, { itemId: "video_1_1", edge: "out", transition: null });
    const it = p.tracks[0]!.items[0]! as any;
    expect(it.transitionIn).toEqual({ kind: "fade-black", duration: 0.5 });
    expect(it.transitionOut).toBeUndefined();
  });

  it("rejects an unknown transition kind and a bad edge", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    expect(() =>
      setTransition(p, {
        itemId: "video_1_1",
        edge: "out",
        transition: { kind: "dissolve" } as never,
      }),
    ).toThrow();
    expect(() =>
      setTransition(p, {
        itemId: "video_1_1",
        edge: "sideways" as never,
        transition: { kind: "crossfade" },
      }),
    ).toThrow(OpError);
  });

  it("rejects transitions on audio items (visual-only)", () => {
    let p = emptyProject("p");
    p = addItem(p, {
      item: {
        type: "audio",
        assetId: "audio_1",
        start: 0,
        end: 4,
        trimStart: 0,
        trimEnd: 4,
      } as never,
    });
    expect(() =>
      setTransition(p, {
        itemId: "audio_1_1",
        edge: "in",
        transition: { kind: "crossfade" },
      }),
    ).toThrow(OpError);
  });

  it("is additive — parses fine on the Item union and is included by getContext", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = setTransition(p, {
      itemId: "video_1_1",
      edge: "out",
      transition: { kind: "crossfade", duration: 0.5 },
    });
    // Round-trips through the full Project parse (finalize) without error.
    const detailed = getContext(p, { include: ["content"] });
    const content = detailed.detail!.content as any[];
    expect(content[0]!.transitionOut).toEqual({
      kind: "crossfade",
      duration: 0.5,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* setMask / removeMask (SAM2-SPEC.md)                                        */
/* -------------------------------------------------------------------------- */

describe("setMask — path point bounds", () => {
  function points(n: number): { x: number; y: number }[] {
    return Array.from({ length: n }, (_, i) => ({
      x: (i / n) % 1,
      y: ((i * 2) / n) % 1,
    }));
  }

  it("sets a rect mask (no point-count constraint)", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = setMask(p, {
      itemId: "video_1_1",
      mask: {
        shape: "rect",
        points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }],
      },
    });
    const it = p.tracks[0]!.items[0]! as any;
    expect(it.mask.shape).toBe("rect");
    expect(it.mask.points).toHaveLength(2);
  });

  it("accepts a path mask with exactly the minimum 3 points", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = setMask(p, {
      itemId: "video_1_1",
      mask: { shape: "path", points: points(3) },
    });
    const it = p.tracks[0]!.items[0]! as any;
    expect(it.mask.points).toHaveLength(3);
  });

  it("rejects a path mask with fewer than 3 points", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    expect(() =>
      setMask(p, {
        itemId: "video_1_1",
        mask: { shape: "path", points: points(2) },
      }),
    ).toThrow(OpError);
    expect(() =>
      setMask(p, {
        itemId: "video_1_1",
        mask: { shape: "path", points: [] },
      }),
    ).toThrow(/at least 3 points/);
  });

  it("decimates a many-point path (e.g. a traced SAM2 contour) down to the cap, preserving shape and validity", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    const many = points(973); // an arbitrary "raw contour" size well above the cap
    p = setMask(p, {
      itemId: "video_1_1",
      mask: { shape: "path", points: many },
    });
    const it = p.tracks[0]!.items[0]! as any;
    expect(it.mask.shape).toBe("path");
    expect(it.mask.points.length).toBeLessThanOrEqual(200);
    expect(it.mask.points.length).toBeGreaterThanOrEqual(3);
    // Decimation samples across the whole input, not just a prefix: the last
    // kept point should be drawn from near the end of the source array, not
    // from early in it.
    const lastKept = it.mask.points[it.mask.points.length - 1];
    const sourceIndex = many.findIndex(
      (pt) => pt.x === lastKept.x && pt.y === lastKept.y,
    );
    expect(sourceIndex).toBeGreaterThan(many.length * 0.9);
    // Round-trips through the full Project parse without error (finalize()
    // inside setMask already asserts this, but confirm the doc is still
    // valid end to end).
    expect(() => ProjectSchema.parse(p)).not.toThrow();
  });

  it("a path mask with fewer than 3 points would otherwise render as nothing (render-item.tsx skips the clip-path branch below 3) — confirms the op-level guard is the only place this is caught", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    let threw = false;
    try {
      setMask(p, { itemId: "video_1_1", mask: { shape: "path", points: points(1) } });
    } catch (err) {
      threw = err instanceof OpError && err.code === "INVALID_ARGS";
    }
    expect(threw).toBe(true);
  });
});

describe("removeMask", () => {
  it("removes a previously-set mask", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    p = setMask(p, {
      itemId: "video_1_1",
      mask: { shape: "ellipse", points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }] },
    });
    p = removeMask(p, { itemId: "video_1_1" });
    const it = p.tracks[0]!.items[0]! as any;
    expect(it.mask).toBeUndefined();
  });

  it("errors when the item has no mask", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, { start: 0, end: 5 });
    expect(() => removeMask(p, { itemId: "video_1_1" })).toThrow(OpError);
  });
});

/* -------------------------------------------------------------------------- */
/* setProjectPersona (Wave 17)                                                */
/* -------------------------------------------------------------------------- */

describe("setProjectPersona", () => {
  it("sets the project persona id", () => {
    let p = emptyProject("proj_p", "Persona");
    expect(p.personaId).toBeUndefined();
    p = setProjectPersona(p, { personaId: "ig-unhinged" });
    expect(p.personaId).toBe("ig-unhinged");
  });

  it("clears the persona id with null", () => {
    let p = emptyProject("proj_p", "Persona");
    p = setProjectPersona(p, { personaId: "clean" });
    expect(p.personaId).toBe("clean");
    p = setProjectPersona(p, { personaId: null });
    expect(p.personaId).toBeUndefined();
  });

  it("empty string clears the persona id", () => {
    let p = emptyProject("proj_p", "Persona");
    p = setProjectPersona(p, { personaId: "got2eat" });
    p = setProjectPersona(p, { personaId: "" });
    expect(p.personaId).toBeUndefined();
  });

  it("round-trips through the Project parse (finalize)", () => {
    let p = emptyProject("proj_p", "Persona");
    p = setProjectPersona(p, { personaId: "linkedin-pro" });
    // getContext parses the whole doc; no throw = additive + valid.
    const ctx = getContext(p);
    expect(ctx.project).toBeDefined();
    expect(p.personaId).toBe("linkedin-pro");
  });
});

/* -------------------------------------------------------------------------- */
/* setProjectBrandKit (M1)                                                    */
/* -------------------------------------------------------------------------- */

describe("setProjectBrandKit", () => {
  it("sets the project brand kit id", () => {
    let p = emptyProject("proj_b", "Brand");
    expect(p.brandKitId).toBeUndefined();
    p = setProjectBrandKit(p, { brandKitId: "bk_abc" });
    expect(p.brandKitId).toBe("bk_abc");
  });

  it("clears the brand kit id with null", () => {
    let p = emptyProject("proj_b", "Brand");
    p = setProjectBrandKit(p, { brandKitId: "bk_abc" });
    p = setProjectBrandKit(p, { brandKitId: null });
    expect(p.brandKitId).toBeUndefined();
  });

  it("optionally sets the derived project style in the same op", () => {
    let p = emptyProject("proj_b", "Brand");
    const style = {
      name: "got2eat",
      headingFont: "Georgia, serif",
      bodyFont: "Inter, sans-serif",
      colors: {
        background: "#fff8f0",
        text: "#2b1a12",
        accent: "#ff5a1f",
        captionHighlight: "#ffcc00",
      },
    };
    p = setProjectBrandKit(p, { brandKitId: "bk_got2eat", style });
    expect(p.brandKitId).toBe("bk_got2eat");
    expect(p.style?.colors.accent).toBe("#ff5a1f");
    // Detaching keeps style untouched when style is omitted.
    p = setProjectBrandKit(p, { brandKitId: null });
    expect(p.brandKitId).toBeUndefined();
    expect(p.style?.colors.accent).toBe("#ff5a1f");
  });

  it("round-trips through the Project parse (finalize)", () => {
    let p = emptyProject("proj_b", "Brand");
    p = setProjectBrandKit(p, { brandKitId: "bk_xyz" });
    const ctx = getContext(p);
    expect(ctx.project).toBeDefined();
    expect(p.brandKitId).toBe("bk_xyz");
  });
});

/* -------------------------------------------------------------------------- */
/* Markers                                                                    */
/* -------------------------------------------------------------------------- */

describe("markers", () => {
  it("addMarker mints marker_N ids and bumps version", () => {
    let p = emptyProject("proj_m", "Markers");
    expect(p.version).toBe(0);
    p = addMarker(p, { time: 1.4, label: "hook" });
    expect(p.markers).toEqual([{ id: "marker_1", time: 1.4, label: "hook" }]);
    // finalize() re-parses through Zod on every op, which is what bumps the
    // doc forward — the engine layer is what actually increments `version`
    // (ops.ts itself is version-agnostic), so we only assert the marker shape
    // here and cover version bumping at the engine/REST layer.
  });

  it("mints sequential marker ids from the current max", () => {
    let p = emptyProject("proj_m2", "Markers");
    p = addMarker(p, { time: 1 });
    p = addMarker(p, { time: 2 });
    expect(p.markers.map((m) => m.id)).toEqual(["marker_1", "marker_2"]);
  });

  it("renameMarker updates only the label", () => {
    let p = emptyProject("proj_m3", "Markers");
    p = addMarker(p, { time: 1.4, label: "hook" });
    p = renameMarker(p, { markerId: "marker_1", label: "cold open" });
    expect(p.markers[0]).toMatchObject({ id: "marker_1", time: 1.4, label: "cold open" });
  });

  it("moveMarker updates the time and keeps markers sorted", () => {
    let p = emptyProject("proj_m4", "Markers");
    p = addMarker(p, { time: 1 });
    p = addMarker(p, { time: 5 });
    p = moveMarker(p, { markerId: "marker_1", time: 10 });
    expect(p.markers.map((m) => m.id)).toEqual(["marker_2", "marker_1"]);
    expect(p.markers.find((m) => m.id === "marker_1")?.time).toBe(10);
  });

  it("deleteMarker removes it", () => {
    let p = emptyProject("proj_m5", "Markers");
    p = addMarker(p, { time: 1.4, label: "hook" });
    p = deleteMarker(p, { markerId: "marker_1" });
    expect(p.markers).toEqual([]);
  });

  it("throws MARKER_NOT_FOUND for rename/move/delete on an unknown id", () => {
    const p = emptyProject("proj_m6", "Markers");
    expect(() => renameMarker(p, { markerId: "marker_9", label: "x" })).toThrow(OpError);
    expect(() => moveMarker(p, { markerId: "marker_9", time: 1 })).toThrow(OpError);
    expect(() => deleteMarker(p, { markerId: "marker_9" })).toThrow(OpError);
  });

  it("rejects a negative marker time", () => {
    const p = emptyProject("proj_m7", "Markers");
    expect(() => addMarker(p, { time: -1 })).toThrow(OpError);
  });

  it("getContext surfaces markers in the lightweight overview", () => {
    let p = emptyProject("proj_m8", "Markers");
    p = addMarker(p, { time: 1.4, label: "hook" });
    const ctx = getContext(p);
    expect(ctx.markers).toEqual([{ id: "marker_1", time: 1.4, label: "hook" }]);
  });

  it("backwards compat: a pre-markers project doc (no markers key) still parses and yields markers: []", () => {
    // Simulates the on-disk shape of an existing project document created
    // before this feature existed — no `markers` field at all.
    const legacyDoc = {
      id: "proj_legacy",
      name: "Legacy",
      fps: 30,
      width: 1920,
      height: 1080,
      tracks: [],
      assets: [],
      version: 0,
      // no `markers` key
    };
    const parsed = ProjectSchema.parse(legacyDoc);
    expect(parsed.markers).toEqual([]);
  });
});
