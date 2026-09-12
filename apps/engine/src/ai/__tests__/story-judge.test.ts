import { describe, it, expect, afterEach } from "vitest";
import { Project as ProjectSchema, type Project } from "@lyra/timeline";
import type { AssetMeta } from "../../db/repo.js";
import { collectStoryCandidates, planStoryDraft } from "../story-draft.js";
import { judgeStory, parseVerdict, setStoryJudgeStub, type JudgeCandidate } from "../story-judge.js";
import { musicBrief, pickLibraryMusic } from "../music.js";

/**
 * The judge is an LLM in the loop, so what is testable is the contract around
 * it: the reply parser refuses anything that is not a candidate, the planner
 * honours a verdict (hook, payoff, body order) while still enforcing budget,
 * and absence of a model degrades to the heuristics rather than failing.
 */

const FPS = 30;

function transcriptOf(lines: Array<{ text: string; seconds: number; gapAfter?: number; speaker?: string }>) {
  const words: Array<{ text: string; start: number; end: number; speaker?: string }> = [];
  const utterances = [];
  let t = 0.5;
  for (const line of lines) {
    const toks = line.text.split(/\s+/);
    const step = line.seconds / toks.length;
    const uw = toks.map((tok, i) => ({
      text: tok,
      start: Math.round((t + i * step) * 1000) / 1000,
      end: Math.round((t + i * step + step * 0.7) * 1000) / 1000,
      speaker: line.speaker,
    }));
    words.push(...uw);
    utterances.push({ start: uw[0]!.start, end: uw[uw.length - 1]!.end, text: line.text, words: uw, speaker: line.speaker });
    t += line.seconds + (line.gapAfter ?? 0);
  }
  return { text: lines.map((l) => l.text).join(" "), words, utterances, endsAt: t };
}

function asset(id: string, filename: string, transcript: ReturnType<typeof transcriptOf>, recordedAt: string): AssetMeta {
  return {
    id,
    projectId: "p1",
    kind: "video",
    filename,
    status: "ready",
    duration: transcript.endsAt + 3,
    width: 1920,
    height: 1080,
    fps: FPS,
    hasAudio: true,
    originalUrl: `memory://${filename}`,
    recordedAt,
    transcript,
    createdAt: 1,
  };
}

function project(): Project {
  return ProjectSchema.parse({ id: "p1", name: "judge", width: 1080, height: 1920, fps: FPS, version: 1, tracks: [] });
}

function footage(): AssetMeta[] {
  return [
    asset(
      "a",
      "morning.mp4",
      transcriptOf([
        { text: "Day one, we are packing the van.", seconds: 2.5, gapAfter: 3, speaker: "SPEAKER_00" },
        { text: "Where did you put the tripod?", seconds: 2, gapAfter: 3, speaker: "SPEAKER_00" },
        { text: "It is in the boot, I checked twice.", seconds: 2.4, gapAfter: 3, speaker: "SPEAKER_01" },
      ]),
      "2026-06-01T07:00:00Z",
    ),
    asset(
      "b",
      "evening.mp4",
      transcriptOf([
        { text: "Honestly the best day we have had.", seconds: 2.6, gapAfter: 3, speaker: "SPEAKER_00" },
        { text: "See you tomorrow.", seconds: 1.4, speaker: "SPEAKER_01" },
      ]),
      "2026-06-01T19:00:00Z",
    ),
  ];
}

afterEach(() => setStoryJudgeStub(null));

describe("collectStoryCandidates", () => {
  it("exposes talking beats with speaker names, in stable ids", () => {
    const c = collectStoryCandidates(
      { project: project(), assets: footage(), targetSeconds: 30 },
      { SPEAKER_00: "Josh", SPEAKER_01: "Mia" },
    );
    expect(c.length).toBe(5);
    expect(c.map((x) => x.id)).toEqual([0, 1, 2, 3, 4]);
    expect(c[2]!.speaker).toBe("Mia");
    expect(c[2]!.text).toMatch(/in the boot/);
    expect(c[0]!.order).toBe(0);
    expect(c[3]!.order).toBe(1);
  });
});

describe("parseVerdict", () => {
  const cands: JudgeCandidate[] = [0, 1, 2, 3].map((id) => ({
    id,
    text: `t${id}`,
    source: "x",
    order: 0,
    at: 0,
    length: 2,
    hook: 0,
    complete: true,
  }));
  it("reads a JSON object embedded in prose and drops unknown or repeated ids", () => {
    const v = parseVerdict(
      'Sure — here is the cut:\n{"hook": 2, "payoff": "#3", "body": [1, 9, 2, 0, 0], "notes": "Open on the reveal."}\nDone.',
      cands,
      "test",
    );
    expect(v).toEqual({ hook: 2, payoff: 3, body: [1, 0], notes: "Open on the reveal.", provider: "test" });
  });
  it("returns null for no JSON, and for a verdict with nothing usable", () => {
    expect(parseVerdict("I cannot help with that.", cands, "test")).toBeNull();
    expect(parseVerdict('{"hook": 42, "body": [77]}', cands, "test")).toBeNull();
  });
  it("never lets the payoff equal the hook", () => {
    const v = parseVerdict('{"hook": 1, "payoff": 1, "body": []}', cands, "test");
    expect(v?.hook).toBe(1);
    expect(v?.payoff).toBeNull();
  });
});

describe("planStoryDraft with a verdict", () => {
  it("honours hook, payoff and body order, then fills leftover time heuristically", () => {
    const assets = footage();
    // Judge: open on the question (id 1), close on "See you tomorrow" (id 4),
    // and play the answer (2) before the morning opener (0) — a reorder the
    // heuristics would never make.
    const plan = planStoryDraft({
      project: project(),
      assets,
      targetSeconds: 30,
      verdict: { hook: 1, payoff: 4, body: [2, 0], notes: "Q then A.", provider: "test" },
    });
    const ids = plan.beats.map((b) => b.id);
    expect(plan.beats[0]!.role).toBe("hook");
    expect(plan.beats[0]!.id).toBe(1);
    expect(plan.beats[plan.beats.length - 1]!.role).toBe("payoff");
    expect(plan.beats[plan.beats.length - 1]!.id).toBe(4);
    // Judged body order preserved: 2 before 0.
    expect(ids.indexOf(2)).toBeLessThan(ids.indexOf(0));
    // The unjudged beat (3, "best day") was filled in at its chronological slot: after the morning beats.
    expect(ids.indexOf(3)).toBeGreaterThan(ids.indexOf(0));
    expect(plan.totalSeconds).toBeLessThanOrEqual(30);
    expect(plan.judged).toEqual({ provider: "test", notes: "Q then A." });
    expect(plan.beats[0]!.speaker).toBe("SPEAKER_00");
  });

  it("still enforces the budget when the judge over-picks", () => {
    const plan = planStoryDraft({
      project: project(),
      assets: footage(),
      targetSeconds: 6,
      verdict: { hook: 0, payoff: 4, body: [1, 2, 3], notes: "", provider: "test" },
    });
    expect(plan.totalSeconds).toBeLessThanOrEqual(6);
    expect(plan.beats.length).toBeLessThan(5);
  });

  it("falls back to heuristics when the verdict is null", () => {
    const plan = planStoryDraft({ project: project(), assets: footage(), targetSeconds: 30, verdict: null });
    expect(plan.judged).toBeUndefined();
    expect(plan.beats[0]!.role).toBe("hook");
  });
});

describe("judgeStory", () => {
  it("uses an injected stub verdict and never throws without a model", async () => {
    const cands = collectStoryCandidates({ project: project(), assets: footage(), targetSeconds: 30 });
    setStoryJudgeStub(() => ({ hook: 3, payoff: 4, body: [0], notes: "stub", provider: "stub" }));
    expect(await judgeStory(cands, { targetSeconds: 30 })).toMatchObject({ hook: 3, provider: "stub" });
    setStoryJudgeStub(null);
    process.env.LYRA_STORY_JUDGE = "off";
    try {
      expect(await judgeStory(cands, { targetSeconds: 30 })).toBeNull();
    } finally {
      delete process.env.LYRA_STORY_JUDGE;
    }
  });
});

describe("music brief", () => {
  it("reads tempo off the cut and mood off the words", () => {
    const plan = planStoryDraft({ project: project(), assets: footage(), targetSeconds: 30 });
    const brief = musicBrief(project(), plan.beats);
    expect(brief.bpm.target).toBeGreaterThanOrEqual(80);
    expect(brief.bpm.target).toBeLessThanOrEqual(150);
    expect(brief.durationSeconds).toBe(0); // nothing placed on this doc yet
    expect(brief.query).toContain(String(brief.bpm.target));
    expect(["energetic", "upbeat", "chill", "emotional", "cinematic"]).toContain(brief.mood);
  });
  it("prefers the library track whose measured BPM fits, allowing half time", () => {
    const brief = musicBrief(project(), []);
    brief.bpm = { target: 120, min: 108, max: 132 };
    brief.durationSeconds = 30;
    const tracks: AssetMeta[] = [
      { id: "m1", projectId: "p1", kind: "audio", filename: "slow.mp3", status: "ready", duration: 90, originalUrl: "x", createdAt: 1, beats: { bpm: 80, offset: 0, beats: [], onsets: [] } },
      { id: "m2", projectId: "p1", kind: "audio", filename: "half.mp3", status: "ready", duration: 90, originalUrl: "x", createdAt: 1, beats: { bpm: 60, offset: 0, beats: [], onsets: [] } },
      { id: "m3", projectId: "p1", kind: "audio", filename: "short.mp3", status: "ready", duration: 8, originalUrl: "x", createdAt: 1, beats: { bpm: 120, offset: 0, beats: [], onsets: [] } },
      { id: "sfx", projectId: "p1", kind: "audio", filename: "click.wav", status: "ready", duration: 1, originalUrl: "x", createdAt: 1, sfxName: "click" },
    ];
    const pick = pickLibraryMusic(brief, tracks);
    expect(pick?.assetId).toBe("m2"); // 60 BPM doubles to 120; the 8s clip is too short
  });
});
