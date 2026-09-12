import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import ffmpegPath from "ffmpeg-static";

/**
 * LYRA_DATA_DIR must be redirected BEFORE importing anything from the
 * engine, since paths.ts reads it at module load — same pattern as
 * ai/__tests__/framing.test.ts and ai/__tests__/house-style.test.ts.
 */
const scratch = mkdtempSync(resolve(tmpdir(), "lyra-reference-moves-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";

type Mod = {
  parseFreezes: typeof import("../reference-moves.js").parseFreezes;
  detectFreezes: typeof import("../reference-moves.js").detectFreezes;
  profileMoves: typeof import("../reference-moves.js").profileMoves;
};
let m: Mod;

beforeAll(async () => {
  const mod = await import("../reference-moves.js");
  m = {
    parseFreezes: mod.parseFreezes,
    detectFreezes: mod.detectFreezes,
    profileMoves: mod.profileMoves,
  };
});

describe("parseFreezes", () => {
  it("parses freeze spans and drops a dangling trailing start", () => {
    const stderr = [
      "[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 1.000000",
      "[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 1.500000",
      "[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 2.500000",
      "[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 5.000000",
      "[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 0.800000",
      "[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 5.800000",
      "[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 9.000000",
    ].join("\n");
    const spans = m.parseFreezes(stderr);
    expect(spans).toEqual([
      { start: 1, end: 2.5 },
      { start: 5, end: 5.8 },
    ]);
  });
});

/** A 15-dim one-hot embedding, so distinct shots are orthogonal (cosine 0). */
function basis(i: number, n = 15): number[] {
  const v = new Array(n).fill(0);
  v[i] = 1;
  return v;
}

describe("profileMoves", () => {
  it("reads jump cuts, beat-synced cuts and a punch-in suggestion off a synthetic asset", () => {
    // 60s, a cut every 4s -> 14 cuts, 15 shots.
    const sceneCuts = Array.from({ length: 14 }, (_, i) => (i + 1) * 4);
    const shots = Array.from({ length: 15 }, (_, i) => ({
      start: i * 4,
      end: (i + 1) * 4,
      motion: 0.05,
      tags: [],
      clipFrame: i,
    }));
    // Shots are 0-indexed here; shots[1]/[2] (the 2nd/3rd shot) and
    // shots[4]/[5] (the 5th/6th shot) share an embedding, everything else is
    // orthogonal to its neighbours.
    const clipFrames = Array.from({ length: 15 }, (_, i) => ({
      t: i * 4 + 2,
      embedding: i === 2 ? basis(1) : i === 5 ? basis(4) : basis(i),
    }));
    const beats = {
      bpm: 30,
      offset: 0,
      beats: Array.from({ length: 31 }, (_, i) => i * 2),
      onsets: [],
    };

    const asset = { duration: 60, sceneCuts, clipFrames, shots, beats, motion: 0.05 };
    const freezes = [{ start: 10, end: 11 }, { start: 30, end: 31 }];
    const profile = m.profileMoves(asset, freezes);

    expect(profile.jumpCuts).toBe(2);
    expect(profile.jumpCutsPerMinute).toBe(2);
    expect(profile.cutsOnBeatFraction).toBe(1);
    expect(profile.beatSynced).toBe(true);
    expect(profile.suggest.punchIns).toEqual({ cadence: 6, intensity: 1, maxPerMinute: 4 });
    expect(profile.freezesPerMinute).toBe(2);
    expect(profile.freezes).toEqual(freezes);
  });

  it("reports no jump cuts / no beat sync / no punch-in suggestion without clipFrames or beats, but still counts shots", () => {
    const sceneCuts = Array.from({ length: 14 }, (_, i) => (i + 1) * 4);
    const asset = { duration: 60, sceneCuts };
    const profile = m.profileMoves(asset);

    expect(profile.jumpCuts).toBe(0);
    expect(profile.cutsOnBeatFraction).toBeUndefined();
    expect(profile.beatSynced).toBe(false);
    expect(profile.suggest.punchIns).toBeUndefined();
    expect(profile.shotCount).toBe(15);
    expect(profile.lines.some((l) => l.includes("15"))).toBe(true);
  });
});

describe("detectFreezes (integration)", () => {
  (ffmpegPath ? it : it.skip)(
    "finds the held frame in a synthetic clip",
    async () => {
      const dir = mkdtempSync(resolve(tmpdir(), "lyra-freeze-clip-"));
      const partA = resolve(dir, "a.mp4");
      const partB = resolve(dir, "b.mp4");
      const partC = resolve(dir, "c.mp4");
      const out = resolve(dir, "out.mp4");
      const listFile = resolve(dir, "list.txt");

      execFileSync(ffmpegPath as string, [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=10",
        "-t",
        "1.5",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        partA,
      ]);
      execFileSync(ffmpegPath as string, [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:size=320x180:rate=10",
        "-t",
        "1.5",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        partB,
      ]);
      execFileSync(ffmpegPath as string, [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=10",
        "-t",
        "1.5",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        partC,
      ]);
      writeFileSync(
        listFile,
        [`file '${partA}'`, `file '${partB}'`, `file '${partC}'`].join("\n") + "\n",
      );
      execFileSync(ffmpegPath as string, [
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        listFile,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        out,
      ]);

      const spans = await m.detectFreezes(out, { minSeconds: 0.5 });
      expect(spans.length).toBeGreaterThanOrEqual(1);
      const held = spans.find((s) => s.end - s.start >= 1.0 && s.start >= 1.0 && s.start <= 2.0);
      expect(held).toBeTruthy();
    },
    30_000,
  );
});
