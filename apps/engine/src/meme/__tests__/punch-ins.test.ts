import { describe, it, expect } from "vitest";
import { Project as ProjectSchema, type Project } from "@lyra/timeline";
import type { AssetMeta } from "../../db/repo.js";
import { timelineWords } from "../../ai/transcript-map.js";
import { collectCuePoints } from "../../ai/cue-points.js";
import { applyOp } from "../../ops-registry.js";
import {
  planRetentionPunchIns,
  PunchInError,
  DEFAULT_CADENCE,
  type PunchInPlan,
} from "../punch-ins.js";

/**
 * The fixture speaks continuously from 0s to 20s: one word every 0.5s, each
 * 0.35s long (so there is a 0.15s hole between words — below the 0.28s clause
 * threshold, which keeps clause starts pinned to the utterance boundaries every
 * 4s). Two video items, cut at 12s.
 *
 * `originalUrl` deliberately does NOT start with "/media/", so the loudness
 * ranker resolves no path, never shells out to ffmpeg, and every RMS is 0 —
 * the tests exercise the deterministic no-audio ranking path.
 */

const FPS = 30;
const WORD_STEP = 0.5;
const WORD_LEN = 0.35;
const WORD_COUNT = 40;
const WORDS_PER_UTTERANCE = 8;

function makeTranscript() {
  const words = Array.from({ length: WORD_COUNT }, (_, i) => ({
    text: `word${i}`,
    start: i * WORD_STEP,
    end: i * WORD_STEP + WORD_LEN,
  }));
  const utterances = [];
  for (let i = 0; i < words.length; i += WORDS_PER_UTTERANCE) {
    const chunk = words.slice(i, i + WORDS_PER_UTTERANCE);
    utterances.push({
      start: chunk[0]!.start,
      end: chunk[chunk.length - 1]!.end,
      text: `${chunk.map((w) => w.text).join(" ")}.`,
      words: chunk,
    });
  }
  return { text: words.map((w) => w.text).join(" "), words, utterances };
}

function makeAssets(): AssetMeta[] {
  return [
    {
      id: "a1",
      projectId: "p1",
      kind: "video",
      filename: "a.mp4",
      status: "ready",
      duration: 30,
      originalUrl: "memory://a.mp4", // not /media/ → no decode attempt
      transcript: makeTranscript(),
    } as AssetMeta,
  ];
}

interface FixtureOpts {
  baseScale?: number;
  /** Extra keyframes on the first item (e.g. a reframe pan). */
  extraKeyframes?: Array<{ property: string; time: number; value: number }>;
  withTranscriptAsset?: boolean;
}

function makeProject(opts: FixtureOpts = {}): Project {
  const scale = opts.baseScale ?? 1;
  return ProjectSchema.parse({
    id: "p1",
    name: "fixture",
    fps: FPS,
    width: 1080,
    height: 1920,
    tracks: [
      {
        id: "t1",
        index: 1,
        kind: "video",
        items: [
          {
            id: "v1",
            type: "video",
            trackId: "t1",
            assetId: "a1",
            start: 0,
            end: 12,
            trimStart: 0,
            trimEnd: 12,
            transform: { scale },
            keyframes: opts.extraKeyframes ?? [],
          },
          {
            id: "v2",
            type: "video",
            trackId: "t1",
            assetId: "a1",
            start: 12,
            end: 20,
            trimStart: 12,
            trimEnd: 20,
            transform: { scale },
          },
        ],
      },
    ],
  });
}

async function plan(
  project: Project,
  assets: AssetMeta[],
  args: Parameters<typeof planRetentionPunchIns>[3] = {},
): Promise<PunchInPlan> {
  return planRetentionPunchIns("p1", project, assets, args);
}

interface KfArg {
  itemId: string;
  mode: string;
  keyframes: Array<{ property: string; time: number; value: number; easing: string }>;
}
function kfArgs(p: PunchInPlan): KfArg[] {
  return p.ops.map((o) => o.args as unknown as KfArg);
}

/* -------------------------------------------------------------------------- */

describe("planRetentionPunchIns", () => {
  it("produces snaps on cuts, clauses and keywords", async () => {
    const p = await plan(makeProject(), makeAssets());
    expect(p.snaps.length).toBeGreaterThan(3);
    expect(p.ops.length).toBe(2); // one writeKeyframes per item
    expect(new Set(p.snaps.map((s) => s.kind)).size).toBeGreaterThan(1);
  });

  it("alternates tight → loose → tight, seeded tight per item", async () => {
    const p = await plan(makeProject(), makeAssets());
    for (const itemId of ["v1", "v2"]) {
      const seq = p.snaps.filter((s) => s.itemId === itemId);
      expect(seq.length).toBeGreaterThan(1);
      expect(seq[0]!.to).toBe("tight");
      for (let i = 1; i < seq.length; i++) {
        expect(seq[i]!.to).not.toBe(seq[i - 1]!.to);
      }
    }
  });

  it("honours the cadence floor (>= 0.8 * cadence between snaps)", async () => {
    for (const cadence of [DEFAULT_CADENCE, 1.5, 4]) {
      const p = await plan(makeProject(), makeAssets(), { cadence });
      const ts = p.snaps.map((s) => s.t).sort((a, b) => a - b);
      for (let i = 1; i < ts.length; i++) {
        expect(ts[i]! - ts[i - 1]!).toBeGreaterThanOrEqual(0.8 * cadence - 1e-6);
      }
    }
  });

  it("forces a snap when 1.4 * cadence passes with no cue", async () => {
    // Clause starts sit 4s apart, which is beyond 1.4 * 2.5 = 3.5s, and the
    // keyword head only covers the first half of the fixture — so the tail
    // must be filled by forced keyword snaps.
    const p = await plan(makeProject(), makeAssets());
    const ts = p.snaps.map((s) => s.t).sort((a, b) => a - b);
    for (let i = 1; i < ts.length; i++) {
      expect(ts[i]! - ts[i - 1]!).toBeLessThanOrEqual(1.4 * DEFAULT_CADENCE + 1e-6);
    }
    expect(p.snaps.some((s) => s.kind === "keyword" && s.t > 12)).toBe(true);
  });

  it("never snaps inside a word", async () => {
    const project = makeProject();
    const assets = makeAssets();
    const words = timelineWords(project, assets, {});
    const p = await plan(project, assets);
    for (const s of p.snaps) {
      for (const w of words) {
        const inside = s.t > w.start + 1e-9 && s.t < w.end - 1e-9;
        expect(
          inside,
          `snap ${s.t} landed inside "${w.text}" [${w.start}, ${w.end}]`,
        ).toBe(false);
      }
    }
  });

  it("writes monotonically increasing keyframe times per item", async () => {
    const p = await plan(makeProject(), makeAssets());
    for (const a of kfArgs(p)) {
      const scale = a.keyframes.filter((k) => k.property === "transform.scale");
      for (let i = 1; i < scale.length; i++) {
        expect(scale[i]!.time).toBeGreaterThan(scale[i - 1]!.time);
      }
    }
  });

  it("hard-snaps as a one-frame step (old value held, then new value)", async () => {
    const p = await plan(makeProject(), makeAssets());
    for (const a of kfArgs(p)) {
      const scale = a.keyframes.filter((k) => k.property === "transform.scale");
      expect(scale.length % 2).toBe(0);
      for (let i = 0; i < scale.length; i += 2) {
        // One frame apart (keyframe times are rounded to microseconds).
        expect(scale[i + 1]!.time - scale[i]!.time).toBeCloseTo(1 / FPS, 5);
        expect(scale[i + 1]!.value).not.toBe(scale[i]!.value);
        expect(scale[i]!.easing).toBe("linear"); // no ease on a hard snap
      }
      // Each step starts where the previous one ended: a true step function.
      for (let i = 2; i < scale.length; i += 2) {
        expect(scale[i]!.value).toBe(scale[i - 1]!.value);
      }
    }
  });

  it("uses the item's base scale — loose is never below base", async () => {
    const p = await plan(makeProject({ baseScale: 1.4 }), makeAssets());
    const looseValues = p.snaps.filter((s) => s.to === "loose").map((s) => s.scale);
    expect(looseValues.length).toBeGreaterThan(0);
    for (const v of looseValues) expect(v).toBe(1.4);

    for (const a of kfArgs(p)) {
      for (const k of a.keyframes.filter((x) => x.property === "transform.scale")) {
        expect(k.value).toBeGreaterThanOrEqual(1.4);
        expect([1.4, 1.568]).toContain(k.value);
      }
    }
  });

  it("only touches transform.scale and preserves a prior reframe pan", async () => {
    // Asserted against the APPLIED document, not the op payload. The whole
    // point is what writeKeyframes does with the op: "merge" drops existing
    // keyframes only for the properties named in the call (ops.ts:1038-1043),
    // so a reframe pan on transform.x has to survive untouched. Checking the
    // payload would pass even if the op semantics were wrong.
    const project = makeProject({
      extraKeyframes: [
        { property: "transform.x", time: 0, value: -40 },
        { property: "transform.x", time: 5, value: 40 },
      ],
    });
    const p = await plan(project, makeAssets());

    const v1Op = kfArgs(p).find((a) => a.itemId === "v1")!;
    expect(v1Op.mode).toBe("merge");
    // We write our own channel and nothing else.
    expect([...new Set(v1Op.keyframes.map((k) => k.property))]).toEqual(["transform.scale"]);

    let doc: Project = project;
    for (const op of p.ops) doc = applyOp(doc, op.op, op.args);

    const item = doc.tracks.flatMap((t) => t.items).find((i) => i.id === "v1")!;
    const xs = item.keyframes.filter((k) => k.property === "transform.x");
    expect(xs.map((k) => k.value)).toEqual([-40, 40]);
    expect(item.keyframes.some((k) => k.property === "transform.scale")).toBe(true);
  });

  it("is idempotent — planning twice yields byte-identical ops", async () => {
    const project = makeProject({ baseScale: 1.25 });
    const assets = makeAssets();
    const a = await plan(project, assets);
    const b = await plan(project, assets);
    expect(JSON.stringify(b.ops)).toBe(JSON.stringify(a.ops));
    expect(JSON.stringify(b.snaps)).toBe(JSON.stringify(a.snaps));

    // Stronger than op equality: APPLYING the plan twice must reach the same
    // document as applying it once. This is the property that actually matters
    // for a stage that re-runs, and it is the one merge gives us — a second
    // pass rewrites the transform.scale channel rather than stacking onto it.
    let once: Project = project;
    for (const op of a.ops) once = applyOp(once, op.op, op.args);
    let twice: Project = once;
    const replan = await plan(once, assets);
    for (const op of replan.ops) twice = applyOp(twice, op.op, op.args);

    const kfOf = (d: Project, id: string) =>
      d.tracks.flatMap((t) => t.items).find((i) => i.id === id)!.keyframes;
    expect(JSON.stringify(kfOf(twice, "v1"))).toBe(JSON.stringify(kfOf(once, "v1")));
  });

  it("caps snaps per minute", async () => {
    const loose = await plan(makeProject(), makeAssets(), { cadence: 1, maxPerMinute: 60 });
    const tightCap = await plan(makeProject(), makeAssets(), { cadence: 1, maxPerMinute: 4 });
    expect(tightCap.snaps.length).toBeLessThan(loose.snaps.length);
    expect(tightCap.snaps.length).toBeLessThanOrEqual(4);
  });

  it("scales the punch with intensity, and 0 disables it", async () => {
    const soft = await plan(makeProject(), makeAssets(), { intensity: 1 });
    const hard = await plan(makeProject(), makeAssets(), { intensity: 3 });
    const peak = (p: PunchInPlan) => Math.max(...p.snaps.map((s) => s.scale));
    expect(peak(soft)).toBeCloseTo(1.06, 6);
    expect(peak(hard)).toBeCloseTo(1.18, 6);

    const off = await plan(makeProject(), makeAssets(), { intensity: 0 });
    expect(off.ops).toEqual([]);
    expect(off.snaps).toEqual([]);
  });

  it("restricts to itemIds when given", async () => {
    const p = await plan(makeProject(), makeAssets(), { itemIds: ["v2"] });
    expect(new Set(p.snaps.map((s) => s.itemId))).toEqual(new Set(["v2"]));
  });

  it("throws NO_VIDEO / NO_TRANSCRIPT with stable codes", async () => {
    const empty = ProjectSchema.parse({ id: "p1", fps: FPS, tracks: [] });
    await expect(plan(empty, makeAssets())).rejects.toMatchObject({
      name: "PunchInError",
      code: "NO_VIDEO",
    });

    const noTranscript = makeAssets().map((a) => ({ ...a, transcript: undefined }));
    const err = await plan(makeProject(), noTranscript).catch((e) => e);
    expect(err).toBeInstanceOf(PunchInError);
    expect(err.code).toBe("NO_TRANSCRIPT");
  });
});

describe("collectCuePoints", () => {
  it("reports cuts, clause starts and ranked keywords", async () => {
    const cue = await collectCuePoints("p1", makeProject(), makeAssets());
    expect(cue.fps).toBe(FPS);
    expect(cue.cuts).toEqual([0, 12]);
    expect(cue.captionCuts).toEqual([]);
    // One clause per utterance (word gaps are 0.15s, below the 0.28s split).
    expect(cue.clauseStarts).toEqual([0, 4, 8, 12, 16]);
    // 41, not 40: the word sitting exactly on the 12s cut falls inside both
    // items' trim windows, so `timelineWords` reports it once per item.
    expect(cue.keywords.length).toBe(WORD_COUNT + 1);
    for (let i = 1; i < cue.keywords.length; i++) {
      expect(cue.keywords[i]!.rms).toBeLessThanOrEqual(cue.keywords[i - 1]!.rms);
    }
  });

  it("splits a clause at an intra-utterance gap >= 0.28s", async () => {
    const assets = makeAssets();
    const t = (assets[0]!.transcript as ReturnType<typeof makeTranscript>);
    // Push word 3 out by 0.4s so the hole before it crosses the threshold.
    const u = t.utterances[0]!;
    const w = u.words[3]!;
    w.start += 0.4;
    w.end += 0.4;
    const cue = await collectCuePoints("p1", makeProject(), assets);
    expect(cue.clauseStarts).toContain(1.9);
  });
});
