import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The journey the product is for: several rough clips, an EMPTY timeline, no
 * reference video, one call → a cut of the requested length. auto-edit.test.ts
 * starts from a clip a human already placed; this one starts from nothing,
 * which is the case that used to come back with every placement stage skipped
 * and an empty timeline reported as a normal result.
 *
 * The video files deliberately do not exist (originalUrl outside /media/), so
 * the stages that shell out to ffmpeg (cast intro's frame grab, loudness
 * ranking) degrade to skipped — as they must — and what is under test is the
 * planning contract: placement, order, duration, and the summary that tells a
 * caller whether it got a vlog.
 */

const scratch = mkdtempSync(resolve(tmpdir(), "lyra-vlog-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";

const REPO_SFX = resolve(__dirname, "../../../../../data/sfx");
mkdirSync(resolve(scratch, "sfx"), { recursive: true });
for (const f of readdirSync(REPO_SFX).filter((n) => n.endsWith(".wav"))) {
  copyFileSync(resolve(REPO_SFX, f), resolve(scratch, "sfx", f));
}

type Mod = {
  planAutoEdit: typeof import("../draft.js").planAutoEdit;
  buildReferenceDraft: typeof import("../draft.js").buildReferenceDraft;
  applyOp: typeof import("../../ops-registry.js").applyOp;
  createProject: typeof import("../../db/repo.js").createProject;
  getProject: typeof import("../../db/repo.js").getProject;
  insertAsset: typeof import("../../db/repo.js").insertAsset;
  initDb: typeof import("../../db/client.js").initDb;
  ensureOwnerColumns: typeof import("../../auth/ownership.js").ensureOwnerColumns;
  ProjectSchema: typeof import("@lyra/timeline").Project;
  createPersona: typeof import("../../personas/store.js").createPersona;
};
let m: Mod;
let seq = 0;

const FPS = 30;

function transcriptOf(lines: Array<{ text: string; seconds: number; gapAfter?: number }>) {
  const words: Array<{ text: string; start: number; end: number; speaker: string }> = [];
  const utterances = [];
  let t = 0.5;
  for (const line of lines) {
    const toks = line.text.split(/\s+/);
    const step = line.seconds / toks.length;
    const uw = toks.map((tok, i) => ({
      text: tok,
      start: Math.round((t + i * step) * 1000) / 1000,
      end: Math.round((t + i * step + step * 0.7) * 1000) / 1000,
      speaker: "SPEAKER_00",
    }));
    words.push(...uw);
    utterances.push({
      start: uw[0]!.start,
      end: uw[uw.length - 1]!.end,
      text: line.text,
      words: uw,
      speaker: "SPEAKER_00",
    });
    t += line.seconds + (line.gapAfter ?? 0);
  }
  return { text: lines.map((l) => l.text).join(" "), words, utterances, endsAt: t };
}

beforeAll(async () => {
  const draft = await import("../draft.js");
  const registry = await import("../../ops-registry.js");
  const repo = await import("../../db/repo.js");
  const client = await import("../../db/client.js");
  const timeline = await import("@lyra/timeline");
  const ownership = await import("../../auth/ownership.js");
  const personas = await import("../../personas/store.js");
  m = {
    planAutoEdit: draft.planAutoEdit,
    buildReferenceDraft: draft.buildReferenceDraft,
    applyOp: registry.applyOp,
    createProject: repo.createProject,
    getProject: repo.getProject,
    insertAsset: repo.insertAsset,
    initDb: client.initDb,
    ensureOwnerColumns: ownership.ensureOwnerColumns,
    ProjectSchema: timeline.Project,
    createPersona: personas.createPersona,
  };
  await m.initDb();
  await m.ensureOwnerColumns();
});

/** Three talking clips and one silent one, empty timeline, analysis done. */
async function seed(opts: { personaId?: string } = {}) {
  const projectId = `proj_vlog${seq++}`;
  const doc = m.ProjectSchema.parse({
    id: projectId,
    name: "vlog test",
    width: 1080,
    height: 1920,
    fps: FPS,
    version: 1,
    tracks: [],
    personaId: opts.personaId,
  });
  await m.createProject(doc);

  const clips = [
    {
      id: "video_1",
      filename: "morning.mp4",
      recordedAt: "2026-06-01T07:00:00Z",
      transcript: transcriptOf([
        { text: "Good morning, it is day one and we are packing the van.", seconds: 3.5, gapAfter: 4 },
        { text: "Um, we forgot the tripod.", seconds: 1.8, gapAfter: 5 },
        { text: "Okay, tripod found, let's go.", seconds: 2, gapAfter: 3 },
      ]),
    },
    {
      id: "video_2",
      filename: "midday.mp4",
      recordedAt: "2026-06-01T12:00:00Z",
      transcript: transcriptOf([
        { text: "You won't believe what just happened at the market!", seconds: 3, gapAfter: 0.3 },
        { text: "We got the last two tickets.", seconds: 2, gapAfter: 6 },
        { text: "Honestly this is the best part of the whole trip.", seconds: 3, gapAfter: 7 },
        { text: "Let me show you the view from up here.", seconds: 2.5, gapAfter: 2 },
      ]),
    },
    {
      id: "video_3",
      filename: "evening.mp4",
      recordedAt: "2026-06-01T19:00:00Z",
      transcript: transcriptOf([
        { text: "So that was the day.", seconds: 1.6, gapAfter: 0.4 },
        { text: "Tired, sunburnt, and I would do it all again tomorrow.", seconds: 3.4, gapAfter: 5 },
        { text: "See you in the next one.", seconds: 1.5 },
      ]),
    },
  ];
  for (const c of clips) {
    await m.insertAsset({
      id: c.id,
      projectId,
      kind: "video",
      filename: c.filename,
      status: "ready",
      duration: c.transcript.endsAt + 4,
      width: 1920,
      height: 1080,
      fps: FPS,
      hasAudio: true,
      originalUrl: `/scratch/${c.filename}`,
      recordedAt: c.recordedAt,
      transcript: c.transcript,
      analysis: { transcription: "done", diarization: "done", vision: "done" },
      speakerNames: { SPEAKER_00: "JOSH" },
      createdAt: 1_700_000_000_000,
    } as never);
  }
  await m.insertAsset({
    id: "video_4",
    projectId,
    kind: "video",
    filename: "drone.mp4",
    status: "ready",
    duration: 40,
    width: 1920,
    height: 1080,
    fps: FPS,
    hasAudio: false,
    originalUrl: "/scratch/drone.mp4",
    recordedAt: "2026-06-01T15:00:00Z",
    sceneCuts: [10, 20, 30],
    motion: 0.4,
    analysis: { vision: "done" },
    createdAt: 1_700_000_000_000,
  } as never);

  return projectId;
}

describe("30-second vlog from an empty timeline, no reference", () => {
  it("places a story cut and enforces the target length", async () => {
    const projectId = await seed();
    const plan = await m.planAutoEdit(projectId, {
      targetSeconds: 30,
      castIntro: true,
      punchIns: true,
      soundDesign: true,
    });
    const byStage = new Map(plan.stages.map((s) => [s.stage, s]));

    expect(byStage.get("analysis")?.status, byStage.get("analysis")?.message).toBe("applied");
    expect(byStage.get("place")?.status, byStage.get("place")?.message).toBe("applied");
    expect(byStage.get("place")?.code).toBeUndefined();
    expect(plan.beats?.[0]?.role).toBe("hook");
    expect(plan.beats?.[plan.beats.length - 1]?.role).toBe("payoff");

    // Fold exactly as applyOps will, then measure the picture.
    const row = await m.getProject(projectId);
    let doc = row!.project;
    for (const op of plan.ops) doc = m.applyOp(doc, op.op, op.args);
    const picture = doc.tracks.flatMap((t) =>
      t.items.filter((i) => i.type === "video" || i.type === "image"),
    );
    expect(picture.length).toBeGreaterThanOrEqual(3);
    const end = Math.max(...picture.map((i) => i.end));
    expect(end).toBeLessThanOrEqual(30 + 1e-6);
    expect(end).toBeGreaterThanOrEqual(30 * 0.85);

    // The cut draws on more than one clip, in the order the day was shot.
    const files = picture
      .sort((a, b) => a.start - b.start)
      .map((i) => (i as { assetId: string }).assetId);
    expect(new Set(files).size).toBeGreaterThanOrEqual(3);

    // Captions land on the placed beats — the transcript is real.
    expect(byStage.get("captions")?.status, byStage.get("captions")?.message).toBe("applied");

    // This fixture's video files don't exist, so cue-point loudness ranking
    // never decodes audio and every word's rms is 0 — no word counts as
    // "stressed". Captions must therefore carry no emphasis flags at all
    // (leaving the text-only detectCaptionEmphasis rule as the fallback)
    // rather than the punch-in-style "half the words are stressed anyway"
    // fallback, which would misrepresent silence as vocal stress.
    const captionWords = doc.tracks
      .flatMap((t) => t.items)
      .filter((i) => i.type === "caption")
      .flatMap((i) => (i as { words: Array<{ emphasis?: boolean }> }).words);
    expect(captionWords.some((w) => w.emphasis === true)).toBe(false);

    if (process.env.LYRA_TEST_VERBOSE) {
      for (const st of plan.stages) {
        console.log(`  ${st.stage.padEnd(12)} ${st.status.padEnd(8)} ${st.code ?? ""} ${st.message}`);
      }
      for (const b of plan.beats ?? []) {
        console.log(`  [${b.role.padEnd(6)}] ${b.filename} ${b.trimStart}-${b.trimEnd} (${b.length}s) ${b.text ?? ""}`);
      }
      console.log(`  -> ${end.toFixed(2)}s of 30s, ${plan.ops.length} ops`);
    }

    // Every beat left a marker at its clip's final start, in role order, so
    // the timeline (and an agent reading the doc) can see the story.
    const beatMarkers = doc.markers.filter((m) => m.id.startsWith("beat_"));
    expect(beatMarkers.length).toBe(plan.beats!.length);
    expect(beatMarkers[0]!.label).toMatch(/^HOOK · /);
    expect(beatMarkers[beatMarkers.length - 1]!.label).toMatch(/^PAYOFF · /);
    const starts = picture.map((i) => i.start).sort((a, b) => a - b);
    for (const m of beatMarkers) {
      expect(starts.some((st) => Math.abs(st - m.time) < 0.01), `marker ${m.id} at ${m.time}`).toBe(true);
    }

    // The summary says what happened without reading the stage list.
    expect(plan.summary.complete).toBe(true);
    expect(plan.summary.targetSeconds).toBe(30);
    expect(plan.summary.durationSeconds).toBeCloseTo(end, 1);
    expect(plan.summary.applied).toContain("place");
    expect(byStage.get("duration")?.status).toBe("applied");
    // Nothing folded badly, nothing broke that was not expected to (the cast
    // intro's ffmpeg frame grab has no file to read in this fixture).
    const unexpected = plan.summary.problems.filter((p) => p.stage !== "castIntro");
    expect(unexpected).toEqual([]);
  });

  it("applies as one version bump and a second call rebuilds rather than no-ops", async () => {
    const projectId = await seed();
    const first = await m.buildReferenceDraft(projectId, {
      targetSeconds: 30,
      replace: true,
      castIntro: false,
      punchIns: true,
      soundDesign: true,
      label: "test/vlog",
    });
    expect(first.summary.complete).toBe(true);
    const v1 = first.version;

    const second = await m.buildReferenceDraft(projectId, {
      targetSeconds: 60,
      replace: true,
      castIntro: false,
      punchIns: true,
      soundDesign: true,
      label: "test/vlog",
    });
    expect(second.version).toBeGreaterThan(v1);
    expect(second.summary.targetSeconds).toBe(60);
    const row = await m.getProject(projectId);
    const picture = row!.project.tracks.flatMap((t) =>
      t.items.filter((i) => i.type === "video" || i.type === "image"),
    );
    // Rebuilt, not doubled: the 60s cut alone, within its target.
    const end = Math.max(...picture.map((i) => i.end));
    expect(end).toBeLessThanOrEqual(60 + 1e-6);
    expect(end).toBeGreaterThan(30);
    // ...and the first build's beat markers were replaced, not stacked.
    const beatMarkers = row!.project.markers.filter((m) => m.id.startsWith("beat_"));
    expect(beatMarkers.length).toBe(picture.length);
  });

  it("reports an empty result honestly instead of returning normally", async () => {
    const projectId = `proj_vlog_empty${seq++}`;
    await m.createProject(
      m.ProjectSchema.parse({
        id: projectId,
        name: "nothing uploaded",
        width: 1080,
        height: 1920,
        fps: FPS,
        version: 1,
        tracks: [],
      }),
    );
    const plan = await m.planAutoEdit(projectId, { targetSeconds: 30 });
    expect(plan.ops).toEqual([]);
    expect(plan.summary.complete).toBe(false);
    expect(plan.summary.problems.map((p) => p.code)).toContain("NO_FOOTAGE");
  });

  it("flags footage whose analysis never ran or failed", async () => {
    const projectId = `proj_vlog_unanalysed${seq++}`;
    await m.createProject(
      m.ProjectSchema.parse({
        id: projectId,
        name: "unanalysed",
        width: 1080,
        height: 1920,
        fps: FPS,
        version: 1,
        tracks: [],
      }),
    );
    await m.insertAsset({
      id: "video_1",
      projectId,
      kind: "video",
      filename: "raw.mp4",
      status: "ready",
      duration: 20,
      hasAudio: true,
      originalUrl: "/scratch/raw.mp4",
      analysis: { transcription: "failed" },
      createdAt: 1,
    } as never);
    const plan = await m.planAutoEdit(projectId, { targetSeconds: 30 });
    const analysis = plan.stages.find((s) => s.stage === "analysis");
    expect(analysis?.code).toBe("ANALYSIS_FAILED");
    expect(analysis?.message).toMatch(/raw\.mp4/);
    expect(plan.summary.problems.map((p) => p.code)).toContain("ANALYSIS_FAILED");
  });
});

describe("useHouseStyle: persona defaults for length and tone", () => {
  it("takes target length and style notes from the project's persona when the caller passes neither", async () => {
    const persona = await m.createPersona({
      name: "Vlog House Style",
      tonePrompt: "Fast, punchy, self-deprecating",
      platforms: [{ platform: "instagram", aspect: "9:16", durationTargetSec: 45 }],
      memeIntensity: 1,
    });
    const projectId = await seed({ personaId: persona.id });
    const plan = await m.planAutoEdit(projectId, {
      useHouseStyle: true,
      castIntro: false,
      punchIns: true,
      soundDesign: true,
    });

    expect(plan.summary.targetSeconds).toBe(45);
    expect(plan.house?.targetFrom).toBe("persona");
    expect(plan.house?.styleNotesFrom).toBe("persona");

    const place = plan.stages.find((s) => s.stage === "place");
    expect(place?.message).toContain("Length from persona");
  });
});
