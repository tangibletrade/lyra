import { describe, it, expect, afterEach } from "vitest";
import { Project as ProjectSchema, type Project } from "@lyra/timeline";
import { applyOp } from "../../ops-registry.js";
import type { OpSpec } from "../../services/apply-ops.js";
import type { CuePoints } from "../cue-points.js";
import { pickFreezeMoment, planFreezeMove, setFreezeStub } from "../freeze-move.js";

/**
 * pickFreezeMoment is the pure "where does the freeze land" decision:
 * deriveClimax's moment, snapped onto the main-track clip playing there, with
 * the item-too-short / too-close-to-an-edge / too-close-to-an-avoid-point
 * guards that keep the freeze from landing somewhere it would read as a glitch
 * rather than a deliberate beat. planFreezeMove is the "and now place it"
 * half: it must land the freeze image on its own overlay track rather than
 * wherever `addItem`'s auto-track-selection would otherwise bury it (under
 * the very clip it's supposed to freeze over).
 */

afterEach(() => setFreezeStub(null));

function threeClipProject(): Project {
  const items = [
    { id: "c1", trackId: "t_main", type: "video", assetId: "a", start: 0, end: 6, trimStart: 0, trimEnd: 6 },
    { id: "c2", trackId: "t_main", type: "video", assetId: "a", start: 6, end: 12, trimStart: 0, trimEnd: 6 },
    { id: "c3", trackId: "t_main", type: "video", assetId: "a", start: 12, end: 30, trimStart: 0, trimEnd: 18 },
  ];
  return ProjectSchema.parse({
    id: "proj_freeze_test",
    name: "freeze test",
    width: 1080,
    height: 1920,
    fps: 30,
    version: 1,
    tracks: [{ id: "t_main", index: 1, kind: "video", items }],
  });
}

function keyword(t: number, rms: number, itemId = "c3"): CuePoints["keywords"][number] {
  return { t, word: "word", rms, itemId };
}

function cuePoints(keywords: CuePoints["keywords"]): CuePoints {
  return { cuts: [], captionCuts: [], clauseStarts: [], keywords, fps: 30 };
}

describe("pickFreezeMoment", () => {
  it("picks the loudest keyword in the last third, landed on the clip playing there", () => {
    const project = threeClipProject();
    // A louder word early on must NOT win — only the last third counts.
    const cues = cuePoints([keyword(2, 0.99, "c1"), keyword(21, 0.5, "c3"), keyword(25.0, 0.9, "c3")]);

    const moment = pickFreezeMoment(project, cues);

    expect(moment).toEqual({ at: 25, itemId: "c3" });
  });

  it("nudges a moment too close to the clip's leading edge inward", () => {
    const project = threeClipProject();
    // Nothing in the last third (>= 20s), so deriveClimax falls back to the
    // whole pool — its only keyword, at 12.2s, just inside c3's start (12).
    const cues = cuePoints([keyword(12.2, 0.8, "c3")]);

    const moment = pickFreezeMoment(project, cues);

    expect(moment).toEqual({ at: 12.5, itemId: "c3" });
  });

  it("falls back to null when the only candidate moment is an avoided cue", () => {
    const project = threeClipProject();
    const cues = cuePoints([keyword(2, 0.99, "c1"), keyword(21, 0.5, "c3"), keyword(25.0, 0.9, "c3")]);

    const moment = pickFreezeMoment(project, cues, { avoidSeconds: [25] });

    expect(moment).toBeNull();
  });
});

describe("planFreezeMove", () => {
  it("puts the stub's track-less addItem on a new t_moves overlay track", async () => {
    const project = threeClipProject();
    const cues = cuePoints([keyword(2, 0.99, "c1"), keyword(21, 0.5, "c3"), keyword(25.0, 0.9, "c3")]);

    setFreezeStub(async (_doc, args) => ({
      ops: [
        {
          op: "addItem",
          args: {
            item: {
              type: "image",
              assetId: "frame_1",
              start: args.atSeconds,
              end: args.atSeconds + args.holdSeconds,
            },
          },
        },
      ] as OpSpec[],
    }));

    const plan = await planFreezeMove("proj_freeze_test", project, cues, {});

    expect(plan.at).toBe(25);
    expect(plan.itemId).toBe("c3");

    expect(plan.ops[0]).toMatchObject({ op: "addTrack", args: { id: "t_moves", kind: "overlay" } });
    expect(plan.ops[1]).toMatchObject({ op: "addItem" });
    expect((plan.ops[1]!.args as { trackId?: string }).trackId).toBe("t_moves");

    let next = project;
    for (const op of plan.ops) next = applyOp(next, op.op, op.args);
    expect(next.tracks.some((t) => t.id === "t_moves")).toBe(true);
  });
});
