import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import ffmpegPath from "ffmpeg-static";

/**
 * LYRA_DATA_DIR must be redirected BEFORE importing anything from the engine
 * (paths.ts reads it at module load) — same pattern as
 * media/__tests__/uploads.test.ts and ai/__tests__/framing.test.ts.
 */
const scratch = mkdtempSync(resolve(tmpdir(), "lyra-inspect-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";

type Mod = {
  judgeRender: typeof import("../inspect.js").judgeRender;
  inspectRender: typeof import("../inspect.js").inspectRender;
  createExport: typeof import("../../db/repo.js").createExport;
  getExport: typeof import("../../db/repo.js").getExport;
  initDb: typeof import("../../db/client.js").initDb;
  ensureExportReportColumn: typeof import("../../db/repo.js").ensureExportReportColumn;
};
let m: Mod;

beforeAll(async () => {
  const inspect = await import("../inspect.js");
  const repo = await import("../../db/repo.js");
  const client = await import("../../db/client.js");
  m = {
    judgeRender: inspect.judgeRender,
    inspectRender: inspect.inspectRender,
    createExport: repo.createExport,
    getExport: repo.getExport,
    initDb: client.initDb,
    ensureExportReportColumn: repo.ensureExportReportColumn,
  };
  await m.initDb();
  await m.ensureExportReportColumn();
});

function measured(over: Partial<Parameters<Mod["judgeRender"]>[0]> = {}) {
  return {
    durationSeconds: 30,
    width: 1920,
    height: 1080,
    lufs: -14,
    truePeakDb: -1,
    blackSpans: [],
    silentSpans: [],
    ...over,
  };
}

describe("judgeRender", () => {
  it("finds nothing wrong with a clean measurement", () => {
    const findings = m.judgeRender(measured(), {
      durationSeconds: 30,
      width: 1920,
      height: 1080,
      expectAudio: true,
    });
    expect(findings).toEqual([]);
  });

  it("flags a duration off by more than 0.5s", () => {
    const findings = m.judgeRender(measured({ durationSeconds: 31.2 }), { durationSeconds: 30 });
    expect(findings.some((f) => f.code === "DURATION_MISMATCH")).toBe(true);
  });

  it("flags black spans", () => {
    const findings = m.judgeRender(
      measured({ blackSpans: [{ start: 1, end: 2 }] }),
      {},
    );
    expect(findings.some((f) => f.code === "BLACK_FRAMES")).toBe(true);
  });

  it("flags missing audio when audio was expected", () => {
    const findings = m.judgeRender(
      measured({ lufs: undefined, truePeakDb: undefined }),
      { expectAudio: true },
    );
    expect(findings.some((f) => f.code === "NO_AUDIO")).toBe(true);
  });

  it("flags loudness under -20 LUFS as too quiet", () => {
    const findings = m.judgeRender(measured({ lufs: -25 }), {});
    expect(findings.some((f) => f.code === "TOO_QUIET")).toBe(true);
  });

  it("flags a true peak over -0.5 dB as too hot", () => {
    const findings = m.judgeRender(measured({ truePeakDb: -0.2 }), {});
    expect(findings.some((f) => f.code === "PEAK_HOT")).toBe(true);
  });
});

const hasFfmpeg = Boolean(ffmpegPath);

(hasFfmpeg ? describe : describe.skip)("inspectRender (integration)", () => {
  let cleanPath: string;
  let blackPath: string;

  beforeAll(() => {
    const dir = mkdtempSync(resolve(tmpdir(), "lyra-inspect-media-"));
    cleanPath = resolve(dir, "clean.mp4");
    blackPath = resolve(dir, "black.mp4");
    execFileSync(ffmpegPath as string, [
      "-y",
      "-f", "lavfi", "-i", "testsrc=size=320x180:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "3",
      "-pix_fmt", "yuv420p",
      "-shortest",
      cleanPath,
    ]);
    execFileSync(ffmpegPath as string, [
      "-y",
      "-f", "lavfi", "-i", "color=black:size=320x180:rate=10",
      "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
      "-t", "3",
      "-pix_fmt", "yuv420p",
      "-shortest",
      blackPath,
    ]);
  }, 30_000);

  it("passes a clean render with picture and sound", async () => {
    const report = await m.inspectRender(cleanPath, {
      durationSeconds: 3,
      width: 320,
      height: 180,
      expectAudio: true,
    });
    expect(report.findings.some((f) => f.code === "BLACK_FRAMES")).toBe(false);
    expect(report.findings.some((f) => f.code === "NO_AUDIO")).toBe(false);
    expect(report.durationSeconds).toBeGreaterThan(2.7);
    expect(report.durationSeconds).toBeLessThan(3.3);
    expect(report.width).toBe(320);
  }, 30_000);

  it("catches an all-black, silent render", async () => {
    const report = await m.inspectRender(
      blackPath,
      { expectAudio: true },
      { minSilenceSeconds: 2 },
    );
    expect(report.findings.some((f) => f.code === "BLACK_FRAMES")).toBe(true);
    expect(
      report.findings.some((f) => f.code === "SILENT_STRETCH" || f.code === "NO_AUDIO"),
    ).toBe(true);
  }, 30_000);
});

describe("export report round-trip", () => {
  it("stores and reads back a report", async () => {
    const report = {
      durationSeconds: 12.3,
      lufs: -14.1,
      blackSpans: [],
      silentSpans: [],
      findings: [{ code: "TOO_QUIET", severity: "warn" as const, message: "Loudness is -25.0 LUFS." }],
      inspectedMs: 42,
    };
    await m.createExport({
      jobId: "exp_report_test",
      projectId: "proj_report_test",
      status: "done",
      progress: 1,
      createdAt: Date.now(),
      report,
    });
    const row = await m.getExport("exp_report_test");
    expect(row?.report).toEqual(report);
  });
});
