import { describe, it, expect } from "vitest";
import {
  addItem,
  addTrack,
  emptyProject,
  projectDuration,
  rippleInsertGap,
  splitItem,
  type Item,
  type Project,
} from "../index.js";

/**
 * The ripple contract behind the freeze-frame cast intro.
 *
 * The intro (planned in `apps/engine/src/ai/cast-intro.ts`) is a compound move
 * built entirely out of the primitive ops in this package: split every item
 * straddling the freeze point, open a gap of `hold` on EVERY track, then drop a
 * still and some nametags into the gap. This file pins the ops-level invariants
 * that make that safe, independently of the engine (the engine's planner also
 * does ffmpeg + DB work, and this package's `rootDir` is `./src`, so it cannot
 * be imported here — the recipe is reproduced instead, which is the point: the
 * invariants belong to the ops, not to the planner).
 *
 * The failure this guards against is invisible until playback and permanent:
 * ripple in this codebase is per-track by design (see the rationale above
 * `rippleDeleteItems` in ops.ts) so a video edit can never silently drag
 * captions along. Here that safety property inverts — a track the recipe forgets
 * to ripple is a track that desyncs from the audio for the rest of the video.
 */

/* -------------------------------------------------------------------------- */
/* The recipe, reproduced over the primitive ops                               */
/* -------------------------------------------------------------------------- */

const EPS = 1e-6;

interface OpSpec {
  op: string;
  args?: unknown;
}

/** Marker prop the planner stamps on every nametag it places. */
const CAST_INTRO_MARKER = "castIntro";

function allItems(p: Project): Array<{ trackId: string; item: Item }> {
  return p.tracks.flatMap((t) => t.items.map((item) => ({ trackId: t.id, item })));
}

/** Presence check — the planner throws ALREADY_PRESENT off exactly this. */
function findIntro(p: Project): { at: number; hold: number } | null {
  const tags = allItems(p)
    .map(({ item }) => item)
    .filter(
      (i) =>
        i.type === "motionGraphic" &&
        (i.props as Record<string, unknown>)?.preset === "nameTag" &&
        (i.props as Record<string, unknown>)?.[CAST_INTRO_MARKER] === true,
    );
  if (tags.length === 0) return null;
  const at = Math.min(...tags.map((i) => i.start));
  const end = Math.max(...tags.map((i) => i.end));
  return { at, hold: end - at };
}

/**
 * Build the op batch for a cast intro at `at`. Returns `[]` when an intro is
 * already there — planning twice must not open a second gap.
 */
function castIntroOps(
  project: Project,
  opts: {
    at: number;
    hold: number;
    freezeAssetId: string;
    hostTrackId: string;
    cast: string[];
    /** Tracks left running under the freeze (a music bed). */
    skipTrackIds?: string[];
  },
): OpSpec[] {
  if (findIntro(project)) return [];

  const { at, hold, cast } = opts;
  const skip = new Set(opts.skipTrackIds ?? []);
  const ops: OpSpec[] = [];

  // 1. Split every item straddling `at`, on every track. rippleInsertGap leaves
  //    straddlers alone by design, so without this the gap opens *around* a clip
  //    that keeps playing through it.
  for (const { trackId, item } of allItems(project)) {
    if (skip.has(trackId)) continue;
    if (item.start < at - EPS && item.end > at + EPS) {
      ops.push({ op: "splitItem", args: { itemId: item.id, time: at } });
    }
  }

  // 2. One ripple per track — exhaustively over `project.tracks`.
  for (const track of project.tracks) {
    if (skip.has(track.id)) continue;
    ops.push({
      op: "rippleInsertGap",
      args: { trackId: track.id, at, duration: hold },
    });
  }

  // 3. The held frame.
  ops.push({
    op: "addItem",
    args: {
      trackId: opts.hostTrackId,
      item: {
        type: "image",
        assetId: opts.freezeAssetId,
        start: at,
        end: at + hold,
      },
    },
  });

  // 4. One nametag per person, staggered across the hold.
  const lead = (hold * 0.55) / cast.length;
  cast.forEach((name, i) => {
    ops.push({
      op: "addItem",
      args: {
        item: {
          type: "motionGraphic",
          code: "",
          props: {
            preset: "nameTag",
            name,
            index: i,
            total: cast.length,
            [CAST_INTRO_MARKER]: true,
          },
          start: at + i * lead,
          end: at + hold,
          transform: { scale: 1 },
        },
      },
    });
  });

  return ops;
}

/**
 * Fold the batch locally, exactly as `apps/engine/src/ops-registry.ts#applyOp`
 * does for the real planner — each op sees the doc the previous ops produced.
 */
function fold(project: Project, ops: OpSpec[]): Project {
  let doc = project;
  for (const spec of ops) {
    switch (spec.op) {
      case "splitItem":
        doc = splitItem(doc, spec.args as never);
        break;
      case "rippleInsertGap":
        doc = rippleInsertGap(doc, spec.args as never);
        break;
      case "addItem":
        doc = addItem(doc, spec.args as never);
        break;
      default:
        throw new Error(`unexpected op ${spec.op}`);
    }
  }
  return doc;
}

/* -------------------------------------------------------------------------- */
/* Fixture: a real interview draft                                             */
/* -------------------------------------------------------------------------- */

const AT = 4;
const HOLD = 3;

/**
 * Video A-roll (two clips), a VO/production-audio track, a caption track and a
 * music bed. Captions are cut on the same boundaries the speech is, which is
 * what makes the desync assertions meaningful.
 */
function interviewProject(): Project {
  let p = emptyProject("proj_cast", "Cast intro");
  p = addTrack(p, { kind: "overlay", id: "track_cap", index: 1 });
  p = addTrack(p, { kind: "video", id: "track_v", index: 2 });
  p = addTrack(p, { kind: "audio", id: "track_vo", index: 3 });
  p = addTrack(p, { kind: "audio", id: "track_music", index: 4 });

  p = addItem(p, {
    trackId: "track_v",
    item: {
      type: "video",
      assetId: "video_1",
      start: 0,
      end: 10,
      trimStart: 0,
      trimEnd: 10,
    } as never,
  });
  p = addItem(p, {
    trackId: "track_v",
    item: {
      type: "video",
      assetId: "video_2",
      start: 10,
      end: 20,
      trimStart: 0,
      trimEnd: 10,
    } as never,
  });
  p = addItem(p, {
    trackId: "track_vo",
    item: {
      type: "audio",
      assetId: "audio_1",
      start: 0,
      end: 20,
      trimStart: 0,
      trimEnd: 20,
    } as never,
  });
  p = addItem(p, {
    trackId: "track_music",
    item: {
      type: "audio",
      assetId: "audio_2",
      start: 0,
      end: 20,
      trimStart: 0,
      trimEnd: 20,
    } as never,
  });
  // Caption groups. `cap_before` ends exactly ON the freeze point and
  // `cap_after` starts exactly on it — the two hardest cases for a ripple that
  // only moves items with `start >= at`.
  for (const [id, start, end] of [
    ["cap_before", 0, 4],
    ["cap_after", 4, 8],
    ["cap_late", 8, 12],
  ] as const) {
    p = addItem(p, {
      trackId: "track_cap",
      item: {
        id,
        type: "caption",
        start,
        end,
        words: [{ text: id, start, end }],
      } as never,
    });
  }
  return p;
}

function item(p: Project, id: string): Item {
  const found = allItems(p).find((x) => x.item.id === id);
  if (!found) throw new Error(`no item ${id}`);
  return found.item;
}

function plan(p: Project, skipTrackIds: string[] = []): OpSpec[] {
  return castIntroOps(p, {
    at: AT,
    hold: HOLD,
    freezeAssetId: "image_9",
    hostTrackId: "track_v",
    cast: ["THE HOST", "THE GUEST"],
    skipTrackIds,
  });
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe("cast intro — ripple invariants", () => {
  it("grows the total duration by exactly `hold`", () => {
    const before = interviewProject();
    const after = fold(before, plan(before));
    expect(projectDuration(after) - projectDuration(before)).toBeCloseTo(HOLD, 9);
  });

  it("leaves no item straddling the gap", () => {
    const before = interviewProject();
    const after = fold(before, plan(before));

    const intruders = allItems(after)
      .map(({ item: i }) => i)
      // The freeze and the nametags legitimately live inside the gap.
      .filter((i) => !(i.type === "image" && i.assetId === "image_9"))
      .filter((i) => i.type !== "motionGraphic")
      .filter((i) => i.start < AT + HOLD - EPS && i.end > AT + EPS)
      .map((i) => i.id);

    expect(intruders).toEqual([]);
  });

  it("keeps a caption ending at `at` exactly where its audio still is", () => {
    const before = interviewProject();
    const after = fold(before, plan(before));

    // The caption is untouched...
    expect(item(after, "cap_before").start).toBe(0);
    expect(item(after, "cap_before").end).toBe(AT);
    // ...and so is the audio under it: the VO's left half still covers [0, 4)
    // playing source seconds [0, 4). Offset preserved => still in sync.
    const voLeft = item(after, "audio_1_1") as Item & {
      trimStart: number;
      trimEnd: number;
    };
    expect(voLeft.start).toBe(0);
    expect(voLeft.end).toBe(AT);
    expect(voLeft.trimStart).toBe(0);
    expect(voLeft.trimEnd).toBe(AT);
  });

  it("keeps a caption starting at `at` aligned to the same source audio after the hold", () => {
    const before = interviewProject();
    const after = fold(before, plan(before));

    const cap = item(after, "cap_after");
    // Pushed by exactly the hold.
    expect(cap.start).toBeCloseTo(AT + HOLD, 9);
    expect(cap.end).toBeCloseTo(8 + HOLD, 9);

    // The VO's right half resumes at the same instant, from the same source
    // second (4) it would have played at without the intro. The caption's
    // offset into its audio is therefore unchanged — this is the assertion that
    // fails the moment a track is left out of the ripple.
    const voRight = allItems(after)
      .map((x) => x.item)
      .find(
        (i) => i.type === "audio" && i.assetId === "audio_1" && i.start > AT,
      ) as Item & { trimStart: number };
    expect(voRight.start).toBeCloseTo(AT + HOLD, 9);
    expect(voRight.trimStart).toBeCloseTo(AT, 9);
    expect(cap.start - voRight.start).toBeCloseTo(0, 9);
    // Source time under the caption's first word: still 4s, as before the edit.
    expect(voRight.trimStart + (cap.start - voRight.start)).toBeCloseTo(AT, 9);
  });

  it("moves EVERY track, so nothing is left behind", () => {
    const before = interviewProject();
    const after = fold(before, plan(before));
    // A late item on each track, shifted by exactly the hold.
    expect(item(after, "cap_late").start).toBeCloseTo(8 + HOLD, 9);
    expect(item(after, "video_2_1").start).toBeCloseTo(10 + HOLD, 9);
    // The bed rippled too, by default: its right half resumes after the hold
    // and its tail lands `hold` later than it started.
    expect(item(after, "audio_2_2").start).toBeCloseTo(AT + HOLD, 9);
    expect(item(after, "audio_2_2").end).toBeCloseTo(20 + HOLD, 9);
  });

  it("planning twice is a no-op — it never opens a second gap", () => {
    const before = interviewProject();
    const once = fold(before, plan(before));

    const second = plan(once);
    expect(second).toEqual([]);

    const twice = fold(once, second);
    expect(twice).toEqual(once);
    expect(projectDuration(twice)).toBeCloseTo(projectDuration(once), 9);
  });

  it("keepBedPlaying leaves the music track running straight through the hold", () => {
    const before = interviewProject();
    const after = fold(before, plan(before, ["track_music"]));

    const bed = after.tracks.find((t) => t.id === "track_music")!;
    // Not split, not shifted: one item still spanning the whole original range.
    expect(bed.items).toHaveLength(1);
    expect(bed.items[0]!.start).toBe(0);
    expect(bed.items[0]!.end).toBe(20);
    // Everything else still moved.
    expect(item(after, "cap_late").start).toBeCloseTo(8 + HOLD, 9);
  });

  it("does not mutate the input project", () => {
    const before = interviewProject();
    const snapshot = JSON.parse(JSON.stringify(before));
    fold(before, plan(before));
    expect(before).toEqual(snapshot);
  });
});
