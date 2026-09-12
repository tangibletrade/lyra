import { describe, it, expect, afterEach } from "vitest";
import { Project as ProjectSchema, type Project } from "@lyra/timeline";
import type { AssetMeta } from "../../db/repo.js";
import type { StoryBeat } from "../story-draft.js";
import { planBrollOverlay, setBrollSuggesterStub } from "../broll-overlay.js";
import type { SuggestBrollResult } from "../broll.js";

/**
 * The overlay planner is the piece that turns "here's a talking beat and a
 * suggested cutaway" into an actual video item on the timeline, so what's
 * asserted here is: the overlay lands only over BODY beats (never hook/payoff),
 * stays clear of the beat's own cut in/out, is capped in length, trims the
 * source around the suggested frame, fills the frame, and never blows the
 * project's total b-roll budget.
 */

afterEach(() => setBrollSuggesterStub(null));

function makeProject(bodyBeats: number): { project: Project; beatItems: Array<{ beat: StoryBeat; itemId: string }> } {
  const items: Array<Record<string, unknown>> = [];
  const beatItems: Array<{ beat: StoryBeat; itemId: string }> = [];
  let cursor = 0;

  const pushBeat = (role: StoryBeat["role"], length: number, id: string): void => {
    const start = cursor;
    const end = cursor + length;
    items.push({
      id,
      trackId: "t_video",
      type: "video",
      assetId: "a",
      start,
      end,
      trimStart: start,
      trimEnd: end,
    });
    const beat: StoryBeat = {
      id: items.length,
      role,
      assetId: "a",
      filename: "a.mp4",
      type: "video",
      trimStart: start,
      trimEnd: end,
      length,
      text: role === "hook" ? "hi everyone" : role === "payoff" ? "see you next time" : "let me show you the view",
      sourceOrder: 0,
      score: 0.5,
      signals: { hook: 0.3, speech: 0.6, complete: 1, filler: 0 },
    };
    beatItems.push({ beat, itemId: id });
    cursor = end;
  };

  pushBeat("hook", 3, "v1");
  for (let i = 0; i < bodyBeats; i++) pushBeat("body", 6, `v${i + 2}`);
  pushBeat("payoff", 3, `v${bodyBeats + 2}`);

  const project = ProjectSchema.parse({
    id: "proj_broll_test",
    name: "broll overlay test",
    width: 1080,
    height: 1920,
    fps: 30,
    version: 1,
    tracks: [{ id: "t_video", index: 1, kind: "video", items }],
  });

  return { project, beatItems };
}

const assetA: AssetMeta = {
  id: "a",
  projectId: "proj_broll_test",
  kind: "video",
  filename: "a.mp4",
  status: "ready",
  duration: 60,
  width: 1920,
  height: 1080,
  hasAudio: true,
  originalUrl: "/scratch/a.mp4",
  createdAt: 1_700_000_000_000,
};

const assetD: AssetMeta = {
  id: "d",
  projectId: "proj_broll_test",
  kind: "video",
  filename: "drone.mp4",
  status: "ready",
  duration: 40,
  width: 1920,
  height: 1080,
  hasAudio: false,
  originalUrl: "/scratch/drone.mp4",
  createdAt: 1_700_000_000_000,
};

function stubSuggestion(matches: Record<string, SuggestBrollResult>) {
  return async (_project: Project, _assets: AssetMeta[], itemId: string): Promise<SuggestBrollResult> =>
    matches[itemId] ?? { itemId, results: [], semantic: false };
}

describe("planBrollOverlay", () => {
  it("overlays the drone shot over the body beat that talks about it, never the hook/payoff", async () => {
    const { project, beatItems } = makeProject(1);
    setBrollSuggesterStub(
      stubSuggestion({
        v2: {
          itemId: "v2",
          results: [
            {
              itemId: "v2",
              assetId: "a",
              utterance: "let me show you the view",
              timelineTime: 3.5,
              timelineEnd: 8.5,
              suggestions: [{ assetId: "d", filename: "drone.mp4", kind: "video", frameT: 20, score: 0.5, via: "visual" }],
            },
          ],
          semantic: false,
        },
      }),
    );

    const plan = await planBrollOverlay({ project, assets: [assetA, assetD], beatItems });

    expect(plan.overlays).toHaveLength(1);
    const overlay = plan.overlays[0]!;
    expect(overlay.beatItemId).toBe("v2");
    expect(overlay.assetId).toBe("d");
    expect(overlay.start).toBeGreaterThanOrEqual(3.6);
    expect(overlay.end).toBeLessThanOrEqual(8.6);
    expect(overlay.end - overlay.start).toBeLessThanOrEqual(2.5);

    const trackOp = plan.ops.find((o) => o.op === "addTrack");
    expect(trackOp).toBeTruthy();
    expect((trackOp!.args as { id: string }).id).toBe("t_broll");

    const itemOp = plan.ops.find((o) => o.op === "addItem");
    expect(itemOp).toBeTruthy();
    const args = itemOp!.args as { item: Record<string, unknown>; trackId: string };
    expect(args.trackId).toBe("t_broll");
    const length = overlay.end - overlay.start;
    expect(args.item.trimStart).toBeCloseTo(20 - length / 2, 1);
    expect(args.item.volume).toBe(0);
    const transform = args.item.transform as { scale: number } | undefined;
    expect(transform?.scale).toBeGreaterThan(1);

    // Only the body beat got an overlay — hook and payoff never did.
    expect(plan.overlays.some((o) => o.beatItemId === "v1")).toBe(false);
    expect(plan.overlays.some((o) => o.beatItemId === "v3")).toBe(false);
  });

  it("places nothing when the suggester finds no match", async () => {
    const { project, beatItems } = makeProject(1);
    setBrollSuggesterStub(stubSuggestion({}));

    const plan = await planBrollOverlay({ project, assets: [assetA, assetD], beatItems });

    expect(plan.overlays).toHaveLength(0);
    expect(plan.ops).toHaveLength(0);
    expect(plan.coveredSeconds).toBe(0);
  });

  it("caps total overlay time at 30% of the picture length", async () => {
    const { project, beatItems } = makeProject(5);
    const bodyIds = beatItems.filter((b) => b.beat.role === "body").map((b) => b.itemId);
    const matches: Record<string, SuggestBrollResult> = {};
    for (const itemId of bodyIds) {
      const item = project.tracks[0]!.items.find((i) => i.id === itemId)!;
      matches[itemId] = {
        itemId,
        results: [
          {
            itemId,
            assetId: "a",
            utterance: "let me show you the view",
            timelineTime: item.start + 1,
            timelineEnd: item.end,
            suggestions: [{ assetId: "d", filename: "drone.mp4", kind: "video", frameT: 20, score: 0.5, via: "visual" }],
          },
        ],
        semantic: false,
      };
    }
    setBrollSuggesterStub(stubSuggestion(matches));

    const plan = await planBrollOverlay({ project, assets: [assetA, assetD], beatItems });

    const pictureLength = beatItems.reduce((sum, { itemId }) => {
      const item = project.tracks[0]!.items.find((i) => i.id === itemId)!;
      return sum + (item.end - item.start);
    }, 0);
    const total = plan.overlays.reduce((sum, o) => sum + (o.end - o.start), 0);
    expect(total).toBeLessThanOrEqual(pictureLength * 0.3 + 1e-6);
    expect(total).toBeCloseTo(plan.coveredSeconds, 1);
  });
});
