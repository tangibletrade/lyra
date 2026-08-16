import { describe, it, expect } from "vitest";
import {
  addItem,
  addTrack,
  emptyProject,
  interpolateMaskPoints,
  OpError,
  Project as ProjectSchema,
  setMask,
  setVolume,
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
  itemId: string,
  opts: { start: number; end: number } = { start: 0, end: 10 },
): Project {
  return addItem(p, {
    trackId: "track_v",
    item: {
      id: itemId,
      type: "video",
      assetId: "video_1",
      start: opts.start,
      end: opts.end,
      trimStart: 0,
      trimEnd: opts.end - opts.start,
    },
  });
}

const SQUARE_A = [
  { x: 0, y: 0 },
  { x: 10, y: 0 },
  { x: 10, y: 10 },
  { x: 0, y: 10 },
];

const SQUARE_B = [
  { x: 100, y: 100 },
  { x: 110, y: 100 },
  { x: 110, y: 110 },
  { x: 100, y: 110 },
];

/* -------------------------------------------------------------------------- */
/* (a) Backwards compatibility                                                */
/* -------------------------------------------------------------------------- */

describe("Mask.pointTrack — backwards compat", () => {
  it("omits pointTrack entirely for today's mask shape", () => {
    const doc = {
      id: "proj_1",
      name: "Test",
      fps: 30,
      width: 1920,
      height: 1080,
      tracks: [
        {
          id: "track_v",
          index: 1,
          kind: "video",
          items: [
            {
              id: "video_1_1",
              type: "video",
              start: 0,
              end: 10,
              trackId: "track_v",
              assetId: "video_1",
              trimStart: 0,
              trimEnd: 10,
              mask: {
                shape: "path",
                points: SQUARE_A,
                feather: 0,
                inverted: false,
                keyframes: [],
              },
            },
          ],
        },
      ],
      assets: [],
      version: 0,
    };
    const parsed = ProjectSchema.parse(doc);
    const json = JSON.stringify(parsed);
    expect(json).not.toContain("pointTrack");
  });
});

/* -------------------------------------------------------------------------- */
/* (b) interpolateMaskPoints                                                  */
/* -------------------------------------------------------------------------- */

describe("interpolateMaskPoints", () => {
  it("returns undefined for undefined track", () => {
    expect(interpolateMaskPoints(undefined, 0)).toBeUndefined();
  });

  it("returns undefined for an empty track", () => {
    expect(interpolateMaskPoints([], 0)).toBeUndefined();
  });

  it("returns the sole sample's points for a 1-sample track at any time", () => {
    const track = [{ time: 5, points: SQUARE_A, easing: "linear" as const }];
    expect(interpolateMaskPoints(track, 0)).toEqual(SQUARE_A);
    expect(interpolateMaskPoints(track, 5)).toEqual(SQUARE_A);
    expect(interpolateMaskPoints(track, 999)).toEqual(SQUARE_A);
  });

  it("holds the first sample before its time and the last after", () => {
    const track = [
      { time: 1, points: SQUARE_A, easing: "linear" as const },
      { time: 3, points: SQUARE_B, easing: "linear" as const },
    ];
    expect(interpolateMaskPoints(track, 0)).toEqual(SQUARE_A);
    expect(interpolateMaskPoints(track, 10)).toEqual(SQUARE_B);
  });

  it("returns the pairwise arithmetic mean at the exact midpoint with linear easing", () => {
    const track = [
      { time: 0, points: SQUARE_A, easing: "linear" as const },
      { time: 2, points: SQUARE_B, easing: "linear" as const },
    ];
    const mid = interpolateMaskPoints(track, 1);
    expect(mid).toBeDefined();
    for (let i = 0; i < SQUARE_A.length; i++) {
      expect(mid![i]!.x).toBeCloseTo((SQUARE_A[i]!.x + SQUARE_B[i]!.x) / 2, 6);
      expect(mid![i]!.y).toBeCloseTo((SQUARE_A[i]!.y + SQUARE_B[i]!.y) / 2, 6);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* (c) setMask validation                                                     */
/* -------------------------------------------------------------------------- */

describe("setMask — pointTrack validation", () => {
  it("throws INVALID_ARGS when two samples have different point counts", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, "video_1_1");
    expect(() =>
      setMask(p, {
        itemId: "video_1_1",
        mask: {
          shape: "path",
          points: SQUARE_A,
          pointTrack: [
            { time: 0, points: SQUARE_A },
            { time: 1, points: [...SQUARE_B, { x: 120, y: 120 }] },
          ],
        },
      }),
    ).toThrow(OpError);
    try {
      setMask(p, {
        itemId: "video_1_1",
        mask: {
          shape: "path",
          points: SQUARE_A,
          pointTrack: [
            { time: 0, points: SQUARE_A },
            { time: 1, points: [...SQUARE_B, { x: 120, y: 120 }] },
          ],
        },
      });
    } catch (e) {
      expect((e as OpError).code).toBe("INVALID_ARGS");
    }
  });

  it("throws INVALID_ARGS when any sample has fewer than 3 points", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, "video_1_1");
    expect(() =>
      setMask(p, {
        itemId: "video_1_1",
        mask: {
          shape: "path",
          points: SQUARE_A,
          pointTrack: [
            { time: 0, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] },
          ],
        },
      }),
    ).toThrow(OpError);
  });

  it("throws INVALID_ARGS when sample times are not strictly increasing", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, "video_1_1");
    expect(() =>
      setMask(p, {
        itemId: "video_1_1",
        mask: {
          shape: "path",
          points: SQUARE_A,
          pointTrack: [
            { time: 1, points: SQUARE_A },
            { time: 1, points: SQUARE_B },
          ],
        },
      }),
    ).toThrow(OpError);

    expect(() =>
      setMask(p, {
        itemId: "video_1_1",
        mask: {
          shape: "path",
          points: SQUARE_A,
          pointTrack: [
            { time: 2, points: SQUARE_A },
            { time: 1, points: SQUARE_B },
          ],
        },
      }),
    ).toThrow(OpError);
  });

  it("never decimates a sample — a 250-point sample throws rather than being cut to 200", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, "video_1_1");
    const bigPoints = Array.from({ length: 250 }, (_, i) => ({
      x: Math.cos((i / 250) * Math.PI * 2) * 100,
      y: Math.sin((i / 250) * Math.PI * 2) * 100,
    }));
    const otherSample = Array.from({ length: 200 }, (_, i) => ({
      x: Math.cos((i / 200) * Math.PI * 2) * 100,
      y: Math.sin((i / 200) * Math.PI * 2) * 100,
    }));
    expect(() =>
      setMask(p, {
        itemId: "video_1_1",
        mask: {
          shape: "path",
          points: bigPoints,
          pointTrack: [
            { time: 0, points: bigPoints },
            { time: 1, points: otherSample },
          ],
        },
      }),
    ).toThrow(OpError);
  });

  it("accepts a valid pointTrack, sets mask.points to sample[0].points, and does not leak pointTrack onto other items", () => {
    let p = projectWithVideoTrack();
    p = addVideo(p, "video_1_1");
    p = addVideo(p, "video_1_2", { start: 20, end: 30 });

    p = setMask(p, {
      itemId: "video_1_1",
      mask: {
        shape: "path",
        points: SQUARE_A,
        pointTrack: [
          { time: 0, points: SQUARE_A },
          { time: 1, points: SQUARE_B },
        ],
      },
    });

    const item1 = p.tracks[0]!.items.find((i) => i.id === "video_1_1")!;
    expect(item1.mask?.pointTrack).toHaveLength(2);
    expect(item1.mask?.pointTrack?.[0]?.points).toEqual(SQUARE_A);
    expect(item1.mask?.pointTrack?.[1]?.points).toEqual(SQUARE_B);
    expect(item1.mask?.points).toEqual(SQUARE_A);

    // Applying an unrelated op afterwards must not add pointTrack to any other item.
    const after = setVolume(p, { itemId: "video_1_2", volume: 0.5 });
    const item2 = after.tracks[0]!.items.find((i) => i.id === "video_1_2")!;
    expect(item2.mask).toBeUndefined();
  });
});
