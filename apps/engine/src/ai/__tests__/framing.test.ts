import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import ffmpegPath from "ffmpeg-static";

/**
 * LYRA_DATA_DIR must be redirected BEFORE importing anything from the
 * engine, since paths.ts (and MEDIA_DIR) reads it at module load — the same
 * pattern media/__tests__/uploads.test.ts uses.
 */
const scratch = mkdtempSync(resolve(tmpdir(), "lyra-framing-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";
mkdirSync(resolve(scratch, "media"), { recursive: true });

type Mod = {
  needsReframe: typeof import("../reframe.js").needsReframe;
  planFraming: typeof import("../framing.js").planFraming;
  applyOp: typeof import("../../ops-registry.js").applyOp;
  Project: typeof import("@lyra/timeline").Project;
};
let m: Mod;

beforeAll(async () => {
  const reframe = await import("../reframe.js");
  const framing = await import("../framing.js");
  const registry = await import("../../ops-registry.js");
  const timeline = await import("@lyra/timeline");
  m = {
    needsReframe: reframe.needsReframe,
    planFraming: framing.planFraming,
    applyOp: registry.applyOp,
    Project: timeline.Project,
  };
});

function project(width: number, height: number, tracks: Array<Record<string, unknown>>) {
  return m.Project.parse({
    id: "proj_framing_test",
    name: "framing test",
    width,
    height,
    fps: 30,
    version: 1,
    tracks,
  });
}

describe("needsReframe", () => {
  it("flags a 16:9 clip on a 9:16 canvas", () => {
    expect(m.needsReframe({ width: 1920, height: 1080 }, 1080, 1920)).toBe(true);
  });

  it("does not flag a matching aspect", () => {
    expect(m.needsReframe({ width: 1080, height: 1920 }, 1080, 1920)).toBe(false);
  });

  it("does not flag a near-matching aspect (within 2%)", () => {
    expect(m.needsReframe({ width: 1080, height: 1900 }, 1080, 1920)).toBe(false);
  });

  it("does not flag when dimensions are unknown", () => {
    expect(m.needsReframe({ width: undefined, height: undefined }, 1080, 1920)).toBe(false);
    expect(m.needsReframe(undefined, 1080, 1920)).toBe(false);
  });
});

describe("planFraming", () => {
  it("is a no-op when the only clip already matches the canvas aspect", async () => {
    const doc = project(1080, 1920, [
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
            end: 3,
            assetId: "a_tall",
            trimStart: 0,
            trimEnd: 3,
          },
        ],
      },
    ]);
    const asset = {
      id: "a_tall",
      projectId: "proj_framing_test",
      kind: "video" as const,
      filename: "tall.mp4",
      status: "ready" as const,
      width: 1080,
      height: 1920,
      duration: 3,
      originalUrl: "/media/tall.mp4",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;

    const { ops, report } = await m.planFraming(doc, [asset]);
    expect(ops).toEqual([]);
    expect(report.reframed).toBe(0);
    expect(report.skipped).toEqual([]);
  });

  (ffmpegPath ? it : it.skip)(
    "reframes a mismatched clip with forceFallback (no model, no ffmpeg detector)",
    async () => {
      const wideFile = resolve(scratch, "media", "wide.mp4");
    execFileSync(ffmpegPath as string, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x180:rate=10",
      "-t",
      "2",
      "-pix_fmt",
      "yuv420p",
      wideFile,
    ]);

    const doc = project(1080, 1920, [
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
            end: 2,
            assetId: "a_wide",
            trimStart: 0,
            trimEnd: 2,
          },
        ],
      },
    ]);
    const asset = {
      id: "a_wide",
      projectId: "proj_framing_test",
      kind: "video" as const,
      filename: "wide.mp4",
      status: "ready" as const,
      width: 320,
      height: 180,
      duration: 2,
      originalUrl: "/media/wide.mp4",
      proxyUrl: undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;

    const { ops, report } = await m.planFraming(doc, [asset], { forceFallback: true });

    expect(report.reframed).toBe(1);
    expect(report.detector).toMatch(/fallback/);

    const setTransform = ops.find((o) => o.op === "setTransform");
    const writeKeyframes = ops.find((o) => o.op === "writeKeyframes");
    expect(setTransform).toBeTruthy();
    expect(writeKeyframes).toBeTruthy();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((setTransform!.args as any).transform.scale).toBeGreaterThan(1);

    let folded = doc;
    for (const op of ops) folded = m.applyOp(folded, op.op, op.args);
    const item = folded.tracks[0]!.items[0]! as unknown as { transform: { scale: number } };
    expect(item.transform.scale).toBeGreaterThan(1);
  }, 30_000);
});
