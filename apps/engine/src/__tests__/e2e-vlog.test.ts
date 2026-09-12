import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, copyFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ffmpegPath from "ffmpeg-static";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The whole product, end to end, in one process: upload real footage, let the
 * real ingest pipeline probe/proxy it, let the real (offline) analysis queue
 * run against it, run the real vlog build with every creative stage on, and
 * check the result the same way a caller would — via `summary`, `stages` and
 * `checks`. Optionally (LYRA_E2E_EXPORT=1) also render it and inspect the
 * file that came out.
 *
 * This is the seam every other engine test skips: route tests fabricate
 * transcripts and scene cuts directly onto asset rows (fast, but it can never
 * catch an ingest→analysis→build wiring break); draft tests point at files
 * that do not exist so ffmpeg-backed stages degrade to skipped by design. Here
 * the clips are real video, decoded by real ffmpeg, ingested through the real
 * asset pipeline, analysed by the real (model-offline) AI queue — so a broken
 * hookup between any two of those stages fails this test instead of a user's
 * first real upload.
 *
 * AI models are offline (LYRA_MODELS_OFFLINE=1) and no local model cache
 * exists in CI, so transcription fails for every clip and the story planner
 * falls back to cutting silent b-roll beats — that is the one expected
 * "problem" this test allows (ANALYSIS_FAILED). Everything mechanical (probe,
 * proxy, scene cuts, waveform, placement, framing, the final lint pass) must
 * still come out clean.
 */

const scratch = mkdtempSync(resolve(tmpdir(), "lyra-e2e-vlog-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";
process.env.LYRA_REFRAME_FALLBACK = "1";
process.env.LYRA_MEZZANINE = "off";
process.env.LYRA_AI_JOB_TIMEOUT_MS = "60000";

const REPO_SFX = resolve(__dirname, "../../../../data/sfx");
mkdirSync(resolve(scratch, "sfx"), { recursive: true });
for (const f of readdirSync(REPO_SFX).filter((n) => n.endsWith(".wav"))) {
  copyFileSync(resolve(REPO_SFX, f), resolve(scratch, "sfx", f));
}

type Mod = {
  ingestAssetFromPath: typeof import("../media/assets.js").ingestAssetFromPath;
  waitForAnalysis: typeof import("../ai/analyze.js").waitForAnalysis;
  analysisReport: typeof import("../ai/analyze.js").analysisReport;
  buildReferenceDraft: typeof import("../routes/draft.js").buildReferenceDraft;
  enqueueExport: typeof import("../render/queue.js").enqueueExport;
  getExportJob: typeof import("../render/queue.js").getExportJob;
  createProject: typeof import("../db/repo.js").createProject;
  getProject: typeof import("../db/repo.js").getProject;
  listAssets: typeof import("../db/repo.js").listAssets;
  initDb: typeof import("../db/client.js").initDb;
  ensureOwnerColumns: typeof import("../auth/ownership.js").ensureOwnerColumns;
  ProjectSchema: typeof import("@lyra/timeline").Project;
};
let m: Mod;

const hasFfmpeg = Boolean(ffmpegPath);

/** Generate one synthetic clip: a distinct visual pattern + a distinct sine tone. */
function makeClip(
  outPath: string,
  opts: { pattern: string; size: string; hz: number; seconds: number },
): void {
  execFileSync(ffmpegPath as string, [
    "-y",
    "-f", "lavfi", "-i", `${opts.pattern}=size=${opts.size}:rate=30`,
    "-f", "lavfi", "-i", `sine=frequency=${opts.hz}:sample_rate=44100`,
    "-t", String(opts.seconds),
    "-pix_fmt", "yuv420p",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-c:a", "aac",
    "-shortest",
    outPath,
  ]);
}

(hasFfmpeg ? describe : describe.skip)("e2e: fresh upload -> finished vlog", () => {
  const projectId = "proj_e2e_vlog";
  let clipsDir: string;

  beforeAll(async () => {
    const assets = await import("../media/assets.js");
    const analyze = await import("../ai/analyze.js");
    const draft = await import("../routes/draft.js");
    const queue = await import("../render/queue.js");
    const repo = await import("../db/repo.js");
    const client = await import("../db/client.js");
    const ownership = await import("../auth/ownership.js");
    const timeline = await import("@lyra/timeline");
    m = {
      ingestAssetFromPath: assets.ingestAssetFromPath,
      waitForAnalysis: analyze.waitForAnalysis,
      analysisReport: analyze.analysisReport,
      buildReferenceDraft: draft.buildReferenceDraft,
      enqueueExport: queue.enqueueExport,
      getExportJob: queue.getExportJob,
      createProject: repo.createProject,
      getProject: repo.getProject,
      listAssets: repo.listAssets,
      initDb: client.initDb,
      ensureOwnerColumns: ownership.ensureOwnerColumns,
      ProjectSchema: timeline.Project,
    };
    await m.initDb();
    await m.ensureOwnerColumns();

    clipsDir = mkdtempSync(resolve(tmpdir(), "lyra-e2e-clips-"));
    makeClip(resolve(clipsDir, "morning.mp4"), { pattern: "testsrc", size: "1920x1080", hz: 220, seconds: 8 });
    makeClip(resolve(clipsDir, "midday.mp4"), { pattern: "testsrc2", size: "1920x1080", hz: 330, seconds: 8 });
    makeClip(resolve(clipsDir, "evening.mp4"), { pattern: "smptebars", size: "1920x1080", hz: 440, seconds: 8 });
    makeClip(resolve(clipsDir, "vertical.mp4"), { pattern: "testsrc", size: "1080x1920", hz: 550, seconds: 4 });
  }, 60_000);

  it(
    "ingests real footage, analyses it offline, builds a vlog, and passes the final check",
    async () => {
      await m.createProject(
        m.ProjectSchema.parse({
          id: projectId,
          name: "e2e vlog",
          width: 1080,
          height: 1920,
          fps: 30,
          version: 1,
          tracks: [],
        }),
      );

      /* ---------------------------- ingest -------------------------------- */
      for (const filename of ["morning.mp4", "midday.mp4", "evening.mp4", "vertical.mp4"]) {
        await m.ingestAssetFromPath(projectId, filename, resolve(clipsDir, filename), "video/mp4", {
          move: false,
        });
      }

      /* ------------------------- wait for ingest ---------------------------- */
      // ingestAssetFromPath enqueues probe/proxy processing on a separate
      // in-memory queue and returns immediately with status "processing"; the
      // AI analysis job for a clip is only recorded once THAT finishes, so
      // waitForAnalysis (below) can observe zero outstanding jobs before any
      // has even been queued. Wait out ingest first.
      const ingestDeadline = Date.now() + 60_000;
      for (;;) {
        const rows = await m.listAssets(projectId);
        if (rows.length === 4 && rows.every((a) => a.status !== "processing")) break;
        if (Date.now() > ingestDeadline) {
          throw new Error(
            `ingest did not settle in time: ${rows.map((a) => `${a.filename}:${a.status}`).join(", ")}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      /* --------------------------- analysis -------------------------------- */
      await m.waitForAnalysis(projectId, 120_000, "all");
      const assets = await m.listAssets(projectId);
      expect(assets.length).toBe(4);

      const report = m.analysisReport(assets);
      // eslint-disable-next-line no-console
      console.log("[e2e-vlog] analysis report:", JSON.stringify(report, null, 2));

      for (const a of assets) {
        expect(a.status, `${a.filename} should have reached "ready" (probe/proxy is model-free)`).toBe(
          "ready",
        );
      }

      /* ----------------------------- build ---------------------------------- */
      const result = await m.buildReferenceDraft(projectId, {
        castIntro: true,
        punchIns: true,
        soundDesign: true,
        music: true,
        broll: true,
        framing: true,
        freeze: true,
        referenceMoves: true,
        targetSeconds: 20,
        waitForAnalysis: true,
        replace: true,
        useHouseStyle: true,
        judge: false,
      });

      // eslint-disable-next-line no-console
      console.log(
        "[e2e-vlog] stages:",
        result.stages.map((s) => `${s.stage}:${s.status}${s.code ? `(${s.code})` : ""}`).join(", "),
      );
      // eslint-disable-next-line no-console
      console.log("[e2e-vlog] summary:", JSON.stringify(result.summary, null, 2));

      expect(result.summary.complete).toBe(true);
      // With every clip silent (transcription fails with models offline, and
      // a sine tone is not silence to the triage), the planner is in montage
      // mode: silent footage fills the target instead of being capped at the
      // b-roll fraction meant for mixed footage. The cut must land within the
      // target's fill floor (85%) and never over it.
      expect(result.summary.durationSeconds).toBeGreaterThanOrEqual(16);
      expect(result.summary.durationSeconds).toBeLessThanOrEqual(20.5);

      const place = result.stages.find((s) => s.stage === "place");
      expect(place?.status, `place stage: ${place?.message}`).toBe("applied");

      const framing = result.stages.find((s) => s.stage === "framing");
      expect(framing?.status, `framing stage: ${framing?.message}`).toBe("applied");

      const check = result.stages.find((s) => s.stage === "check");
      expect(check?.status, `check stage: ${check?.message}`).toBe("applied");

      const duration = result.stages.find((s) => s.stage === "duration");
      expect(duration, "duration stage should be present for a targetSeconds build").toBeDefined();

      // With models offline and no local cache, transcription fails for every
      // clip: that is the one expected problem (ANALYSIS_FAILED). Nothing else
      // may have broken, and a montage must not report itself under target.
      const ALLOWED_PROBLEM_CODES = new Set(["ANALYSIS_FAILED"]);
      for (const problem of result.summary.problems) {
        expect(ALLOWED_PROBLEM_CODES.has(problem.code), JSON.stringify(problem)).toBe(true);
      }
      const analysisProblem = result.summary.problems.find((p) => p.code === "ANALYSIS_FAILED");
      expect(analysisProblem, "analysis should report the offline-model transcription failure").toBeDefined();
      expect(analysisProblem!.message).toMatch(/transcri/i);

      expect(
        result.stages.some((s) => s.code === "OP_FOLD_FAILED"),
        `no stage should report OP_FOLD_FAILED: ${JSON.stringify(result.stages)}`,
      ).toBe(false);

      /* -------------------------- stored project ----------------------------- */
      const stored = await m.getProject(projectId);
      expect(stored).not.toBeNull();
      const hasPicture = stored!.project.tracks.some((t) =>
        t.items.some((i) => i.type === "video" || i.type === "image"),
      );
      expect(hasPicture, "the stored project should have picture on a video track").toBe(true);

      const badGaps = (result.checks ?? []).filter(
        (f) => f.severity === "fixed" && (f.code === "GAP" || f.code === "LEADING_GAP"),
      );
      expect(
        badGaps,
        `a fresh build must come out contiguous on its own: ${JSON.stringify(badGaps)}`,
      ).toEqual([]);

      /* ------------------------------- export --------------------------------- */
      if (process.env.LYRA_E2E_EXPORT === "1") {
        const jobId = await m.enqueueExport(projectId, { concurrency: 1 });
        const deadline = Date.now() + 6 * 60_000;
        let job = await m.getExportJob(jobId);
        while (job && job.status !== "done" && job.status !== "error" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 2000));
          job = await m.getExportJob(jobId);
        }
        // eslint-disable-next-line no-console
        console.log("[e2e-vlog] export report:", JSON.stringify(job?.report, null, 2));
        expect(job?.status, `export job: ${JSON.stringify(job)}`).toBe("done");
        const errors = (job?.report?.findings ?? []).filter((f) => f.severity === "error");
        expect(errors, `export should have no error-severity findings: ${JSON.stringify(errors)}`).toEqual(
          [],
        );
      } else {
        // eslint-disable-next-line no-console
        console.log(
          "[e2e-vlog] export skipped (set LYRA_E2E_EXPORT=1 to render + inspect the finished file)",
        );
      }
    },
    300_000,
  );
});
