import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * End-to-end test of the auto-edit pipeline on a project with NO reference
 * video — the case that was impossible before, because pickReference threw
 * NO_REFERENCE (422) ahead of every stage.
 *
 * Two properties are under test and they are the ones that would go wrong:
 *
 *   1. A missing reference degrades the three stages that need one to
 *      "skipped", and the rest still produce ops.
 *   2. The whole build is ONE batch. planAutoEdit folds each stage's ops into
 *      an in-memory doc and persists nothing, so what comes back has to be a
 *      single op list that applies cleanly in order from the starting document.
 *      Folding it here re-runs exactly what applyOps will do.
 *
 * LYRA_DATA_DIR is redirected to a scratch dir BEFORE importing anything from
 * the engine, since paths.ts reads it at module load.
 */

const scratch = mkdtempSync(resolve(tmpdir(), "lyra-autoedit-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";

// SFX_DIR follows LYRA_DATA_DIR, so the scratch dir starts with no sounds and
// the sound-design stage would (correctly) report NO_SFX_LIBRARY — proving
// nothing. Copy the real library in.
const REPO_SFX = resolve(__dirname, "../../../../../data/sfx");
mkdirSync(resolve(scratch, "sfx"), { recursive: true });
for (const f of readdirSync(REPO_SFX).filter((n) => n.endsWith(".wav"))) {
  copyFileSync(resolve(REPO_SFX, f), resolve(scratch, "sfx", f));
}

type Mod = {
  planAutoEdit: typeof import("../draft.js").planAutoEdit;
  applyOp: typeof import("../../ops-registry.js").applyOp;
  createProject: typeof import("../../db/repo.js").createProject;
  saveProject: typeof import("../../db/repo.js").saveProject;
  getProject: typeof import("../../db/repo.js").getProject;
  insertAsset: typeof import("../../db/repo.js").insertAsset;
  initDb: typeof import("../../db/client.js").initDb;
  ensureOwnerColumns: typeof import("../../auth/ownership.js").ensureOwnerColumns;
  ProjectSchema: typeof import("@lyra/timeline").Project;
};
let m: Mod;
let seq = 0;

const FPS = 30;

/** One word every 0.5s for 20s, grouped into 2.5s utterances. */
function transcript() {
  const words = [];
  for (let i = 0; i < 40; i++) {
    words.push({
      text: `word${i}`,
      start: i * 0.5,
      end: i * 0.5 + 0.35,
      // resolveCast reads timelineWords().speaker, which comes from the WORD
      // level, not the utterance level.
      speaker: Math.floor(i / 5) % 2 === 0 ? "SPEAKER_00" : "SPEAKER_01",
    });
  }
  const utterances = [];
  for (let u = 0; u < 8; u++) {
    const slice = words.slice(u * 5, u * 5 + 5);
    utterances.push({
      start: slice[0]!.start,
      end: slice[slice.length - 1]!.end,
      text: slice.map((w) => w.text).join(" "),
      words: slice,
      speaker: u % 2 === 0 ? "SPEAKER_00" : "SPEAKER_01",
    });
  }
  return { words, utterances };
}

beforeAll(async () => {
  const draft = await import("../draft.js");
  const registry = await import("../../ops-registry.js");
  const repo = await import("../../db/repo.js");
  const client = await import("../../db/client.js");
  const timeline = await import("@lyra/timeline");
  const ownership = await import("../../auth/ownership.js");
  m = {
    planAutoEdit: draft.planAutoEdit,
    applyOp: registry.applyOp,
    createProject: repo.createProject,
    saveProject: repo.saveProject,
    getProject: repo.getProject,
    insertAsset: repo.insertAsset,
    initDb: client.initDb,
    ensureOwnerColumns: ownership.ensureOwnerColumns,
    ProjectSchema: timeline.Project,
  };
  await m.initDb();
  // initDb creates the base schema; the H1 ownership migration adds owner_id,
  // which every repo read/write filters on. Boot does both (index.ts).
  await m.ensureOwnerColumns();
});

async function seed() {
  const projectId = `proj_test${seq++}`;
  const doc = m.ProjectSchema.parse({
    id: projectId,
    name: "auto-edit test",
    width: 1080,
    height: 1920,
    fps: FPS,
    version: 1,
    tracks: [
      {
        id: "t_video",
        index: 1,
        kind: "video",
        items: [
          {
            id: "v1",
            trackId: "t_video",
            type: "video",
            assetId: "video_1",
            start: 0,
            end: 20,
            trimStart: 0,
            trimEnd: 20,
          },
        ],
      },
    ],
  });
  await m.createProject(doc);

  await m.insertAsset({
    id: "video_1",
    projectId,
    kind: "video",
    filename: "clip.mp4",
    status: "ready",
    duration: 20,
    width: 1080,
    height: 1920,
    fps: FPS,
    hasAudio: true,
    // Deliberately not under /media/, so nothing shells out to ffmpeg.
    originalUrl: "/scratch/clip.mp4",
    transcript: transcript(),
    speakerNames: { SPEAKER_00: "JOSH" },
    createdAt: 1_700_000_000_000,
  } as never);

  return projectId;
}

describe("planAutoEdit with no reference video", () => {
  it("skips the reference-only stages and still plans the rest", async () => {
    const projectId = await seed();
    const plan = await m.planAutoEdit(projectId, {
      castIntro: true,
      punchIns: true,
      soundDesign: true,
    });

    const byStage = new Map(plan.stages.map((s) => [s.stage, s]));

    // The three that genuinely need a reference report why, and do not throw.
    for (const stage of ["place", "pacing", "grade"] as const) {
      expect(byStage.get(stage)?.status, stage).toBe("skipped");
      expect(byStage.get(stage)?.code, stage).toBe("NO_REFERENCE");
    }

    // Every stage is accounted for — a silently missing stage is a bug.
    expect([...byStage.keys()].sort()).toEqual(
      ["analysis", "audio", "broll", "captions", "castIntro", "check", "framing", "freeze", "grade", "music", "pacing", "place", "punchIns", "soundDesign"],
    );

    // No stage may fail to fold. OP_FOLD_FAILED means a planner emitted ops
    // that do not apply to the document the stage before it produced.
    const folded = plan.stages.filter((s) => s.code === "OP_FOLD_FAILED");
    expect(folded.map((s) => `${s.stage}: ${s.message}`)).toEqual([]);

    // The stages that need only the footage's own transcript must actually do
    // something. Without this the test would pass just as happily if all three
    // silently skipped, which is the failure mode worth guarding.
    for (const stage of ["captions", "punchIns", "soundDesign"] as const) {
      expect(byStage.get(stage)?.status, `${stage}: ${byStage.get(stage)?.message}`).toBe("applied");
    }

    // STAGE ISOLATION. This fixture's asset has no file on disk, so the cast
    // intro's frame extraction throws a plain Error rather than a typed
    // CastIntroError. It must still degrade to "skipped" — a creative stage
    // that propagates takes the whole build down with it, which is exactly the
    // regression this asserts against.
    expect(byStage.get("castIntro")?.status).toBe("skipped");
    expect(byStage.get("castIntro")?.code).toBeTruthy();

    if (process.env.LYRA_TEST_VERBOSE) {
      for (const st of plan.stages) {
        console.log(`  ${st.stage.padEnd(12)} ${st.status.padEnd(8)} ${st.code ?? ""} ${st.message}`);
      }
      console.log(`  -> ${plan.ops.length} ops in one batch`);
    }
  });

  it("returns one batch that applies cleanly in order", async () => {
    const projectId = await seed();
    const plan = await m.planAutoEdit(projectId, {
      castIntro: true,
      punchIns: true,
      soundDesign: true,
    });

    expect(plan.ops.length).toBeGreaterThan(0);

    // Exactly what applyOps will do. If any op references an id created by an
    // earlier op in the batch and got it wrong, this throws.
    const row = await m.getProject(projectId);
    let doc = row!.project;
    expect(() => {
      for (const op of plan.ops) doc = m.applyOp(doc, op.op, op.args);
    }).not.toThrow();

    // The plan is a plan: nothing was persisted while building it.
    const after = await m.getProject(projectId);
    expect(after!.version).toBe(row!.version);
  });
});
