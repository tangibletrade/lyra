import { describe, it, expect } from "vitest";
import { Project as ProjectSchema, type Project } from "@lyra/timeline";
import type { AssetMeta } from "../../db/repo.js";
import { applyOp } from "../../ops-registry.js";
import { planStoryDraft, StoryDraftError } from "../story-draft.js";

/**
 * The story planner is the piece that turns "clips + a number" into a cut with
 * no reference video. Everything asserted here is a property that, if wrong,
 * produces the failure the feature exists to prevent: a cut that runs long,
 * that ends mid-sentence, that shuffles the day, or that ignores the budget.
 */

const FPS = 30;

interface Line {
  text: string;
  /** Seconds of speech; words are spread evenly across it. */
  seconds: number;
  /** Silence after this line before the next starts. */
  gapAfter?: number;
  speaker?: string;
}

/** Build a whisper-shaped transcript from lines of speech separated by gaps. */
function transcriptOf(lines: Line[], startAt = 0) {
  const words: Array<{ text: string; start: number; end: number; speaker?: string }> = [];
  const utterances: Array<{
    start: number;
    end: number;
    text: string;
    words: typeof words;
    speaker?: string;
  }> = [];
  let t = startAt;
  for (const line of lines) {
    const toks = line.text.split(/\s+/);
    const step = line.seconds / toks.length;
    const uttWords: typeof words = [];
    toks.forEach((tok, i) => {
      const w = {
        text: tok,
        start: round(t + i * step),
        end: round(t + i * step + step * 0.7),
        speaker: line.speaker,
      };
      uttWords.push(w);
      words.push(w);
    });
    utterances.push({
      start: uttWords[0]!.start,
      end: uttWords[uttWords.length - 1]!.end,
      text: line.text,
      words: uttWords,
      speaker: line.speaker,
    });
    t += line.seconds + (line.gapAfter ?? 0);
  }
  return { text: lines.map((l) => l.text).join(" "), words, utterances, endsAt: t };
}

function asset(
  id: string,
  filename: string,
  duration: number,
  extra: Partial<AssetMeta> = {},
): AssetMeta {
  return {
    id,
    projectId: "p1",
    kind: "video",
    filename,
    status: "ready",
    duration,
    width: 1920,
    height: 1080,
    fps: FPS,
    hasAudio: true,
    originalUrl: `memory://${filename}`,
    createdAt: 1_700_000_000_000,
    ...extra,
  };
}

function project(): Project {
  return ProjectSchema.parse({
    id: "p1",
    name: "story",
    width: 1080,
    height: 1920,
    fps: FPS,
    version: 1,
    tracks: [],
  });
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * A day's footage, out of upload order, with capture times that put it back
 * in order: morning (b), midday (a, the one with the hook), evening (c, the
 * ending). Long dead air inside each clip must never make it into the cut.
 */
function dayFootage(): AssetMeta[] {
  const morning = transcriptOf([
    { text: "Okay so it is seven in the morning and we are heading out.", seconds: 3.5, gapAfter: 4 },
    { text: "Um the traffic is not great.", seconds: 2, gapAfter: 6 },
    { text: "Coffee first, obviously.", seconds: 1.8, gapAfter: 3 },
  ]);
  const midday = transcriptOf([
    { text: "You won't believe what just happened at the market!", seconds: 3, gapAfter: 0.3 },
    { text: "We got the last two tickets.", seconds: 2, gapAfter: 5 },
    { text: "Honestly this is the best part of the whole trip.", seconds: 3, gapAfter: 8 },
    { text: "Let me show you the view from up here.", seconds: 2.5, gapAfter: 2 },
  ]);
  const evening = transcriptOf([
    { text: "So that was the day.", seconds: 1.6, gapAfter: 0.4 },
    { text: "Tired, sunburnt, and I would do it all again tomorrow.", seconds: 3.4, gapAfter: 5 },
    { text: "See you in the next one", seconds: 1.5 },
  ]);
  return [
    asset("v_a", "midday.mp4", midday.endsAt + 5, {
      transcript: midday,
      recordedAt: "2026-06-01T12:00:00Z",
      createdAt: 3,
    }),
    asset("v_c", "evening.mp4", evening.endsAt + 5, {
      transcript: evening,
      recordedAt: "2026-06-01T19:00:00Z",
      createdAt: 1,
    }),
    asset("v_b", "morning.mp4", morning.endsAt + 5, {
      transcript: morning,
      recordedAt: "2026-06-01T07:00:00Z",
      createdAt: 2,
    }),
    // Silent drone shot: b-roll, never the story.
    asset("v_d", "drone.mp4", 40, {
      hasAudio: false,
      sceneCuts: [10, 20, 30],
      motion: 0.4,
      recordedAt: "2026-06-01T15:00:00Z",
      createdAt: 4,
    }),
  ];
}

describe("planStoryDraft", () => {
  it("never exceeds the target and fills most of it", () => {
    const plan = planStoryDraft({ project: project(), assets: dayFootage(), targetSeconds: 30 });
    expect(plan.totalSeconds).toBeLessThanOrEqual(30);
    expect(plan.totalSeconds).toBeGreaterThanOrEqual(30 * 0.85);
    expect(plan.shortfall).toBe(0);
    // Ops lay beats back-to-back from 0 with no gaps.
    let cursor = 0;
    for (const op of plan.ops) {
      const item = op.args.item as { start: number; end: number };
      expect(item.start).toBeCloseTo(cursor, 2);
      cursor = item.end;
    }
    expect(cursor).toBeCloseTo(plan.totalSeconds, 2);
  });

  it("opens on the hook and closes on a complete sentence", () => {
    const plan = planStoryDraft({ project: project(), assets: dayFootage(), targetSeconds: 30 });
    const first = plan.beats[0]!;
    const last = plan.beats[plan.beats.length - 1]!;
    expect(first.role).toBe("hook");
    expect(first.text).toMatch(/won't believe/);
    expect(last.role).toBe("payoff");
    expect(last.signals.complete).toBe(1);
    expect(last.filename).toBe("evening.mp4");
  });

  it("lays the body down in the order the day was shot, not upload order", () => {
    const plan = planStoryDraft({ project: project(), assets: dayFootage(), targetSeconds: 60 });
    const body = plan.beats.filter((b) => b.role === "body" || b.role === "broll");
    const orders = body.map((b) => b.sourceOrder);
    expect([...orders].sort((a, b) => a - b)).toEqual(orders);
    // recordedAt wins over createdAt: morning (createdAt 2) precedes midday (3)
    // precedes evening (1).
    const byFile = new Map(plan.beats.map((b) => [b.filename, b.sourceOrder]));
    expect(byFile.get("morning.mp4")).toBeLessThan(byFile.get("midday.mp4")!);
    expect(byFile.get("midday.mp4")).toBeLessThan(byFile.get("evening.mp4")!);
  });

  it("cuts every talking beat on utterance boundaries and drops the dead air", () => {
    const assets = dayFootage();
    const plan = planStoryDraft({ project: project(), assets, targetSeconds: 60 });
    for (const b of plan.beats) {
      if (b.role === "broll") continue;
      const a = assets.find((x) => x.id === b.assetId)!;
      const utts = (a.transcript as { utterances: Array<{ start: number; end: number }> }).utterances;
      // Starts just before an utterance start, ends just after an utterance end.
      expect(utts.some((u) => Math.abs(u.start - 0.15 - b.trimStart) < 0.02 || (b.trimStart === 0 && u.start < 0.2))).toBe(true);
      expect(utts.some((u) => Math.abs(u.end + 0.25 - b.trimEnd) < 0.02)).toBe(true);
      // No silence longer than the merge gap survives inside a beat.
      const inside = utts.filter((u) => u.start >= b.trimStart && u.end <= b.trimEnd);
      for (let i = 1; i < inside.length; i++) {
        expect(inside[i]!.start - inside[i - 1]!.end).toBeLessThanOrEqual(0.6 + 1e-6);
      }
    }
  });

  it("uses silent footage only as short b-roll, capped", () => {
    const plan = planStoryDraft({ project: project(), assets: dayFootage(), targetSeconds: 60 });
    const broll = plan.beats.filter((b) => b.role === "broll");
    for (const b of broll) {
      expect(b.filename).toBe("drone.mp4");
      expect(b.length).toBeLessThanOrEqual(2.5);
    }
    const brollSeconds = broll.reduce((s, b) => s + b.length, 0);
    expect(brollSeconds).toBeLessThanOrEqual(60 * 0.25 + 1e-6);
  });

  it("fills the target from silent footage alone (montage) instead of capping it", () => {
    const silent = dayFootage()
      .filter((a) => a.kind === "video")
      .map((a) => ({ ...a, transcript: undefined }));
    const plan = planStoryDraft({ project: project(), assets: silent, targetSeconds: 30 });
    expect(plan.beats.every((b) => b.role === "broll")).toBe(true);
    expect(plan.totalSeconds).toBeGreaterThanOrEqual(30 * 0.85);
    expect(plan.totalSeconds).toBeLessThanOrEqual(30 + 0.5);
    expect(plan.shortfall).toBe(0);
    // Spread across the day, not stacked on one clip.
    expect(new Set(plan.beats.map((b) => b.assetId)).size).toBeGreaterThan(1);
  });

  it("reports a shortfall instead of padding when there is not enough speech", () => {
    const short = transcriptOf([{ text: "That is all I have to say.", seconds: 2 }]);
    const plan = planStoryDraft({
      project: project(),
      assets: [asset("v1", "only.mp4", 4, { transcript: short })],
      targetSeconds: 30,
    });
    expect(plan.totalSeconds).toBeLessThan(5);
    expect(plan.shortfall).toBeGreaterThan(0);
  });

  it("applies cleanly to an empty timeline and fills the frame", () => {
    const plan = planStoryDraft({ project: project(), assets: dayFootage(), targetSeconds: 30 });
    let doc = project();
    for (const op of plan.ops) doc = applyOp(doc, op.op, op.args);
    const items = doc.tracks.flatMap((t) => t.items);
    expect(items).toHaveLength(plan.beats.length);
    // 16:9 sources on a 9:16 canvas get a cover transform, never letterbox.
    for (const i of items) {
      const scale = (i as { transform?: { scale: number } }).transform?.scale ?? 1;
      expect(scale).toBeGreaterThan(1);
    }
  });

  it("refuses footage that is not there", () => {
    expect(() => planStoryDraft({ project: project(), assets: [], targetSeconds: 30 })).toThrow(
      StoryDraftError,
    );
    // References and SFX are not material.
    expect(() =>
      planStoryDraft({
        project: project(),
        assets: [asset("r", "ref.mp4", 30, { isReference: true })],
        targetSeconds: 30,
      }),
    ).toThrow(/No ready footage/);
  });
});
