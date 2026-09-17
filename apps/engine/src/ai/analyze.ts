import { resolve } from "node:path";
import { getAsset, updateAsset, listAssets, type AssetMeta } from "../db/repo.js";
import { getClient } from "../db/client.js";
import { toAssetJson } from "../media/asset-json.js";
import { broadcast } from "../ws.js";
import { MEDIA_DIR } from "../paths.js";
import { aiQueue, AI_JOB_TIMEOUT_MS } from "./queue.js";
import { transcribeFile, type Transcript } from "./whisper.js";
import { detectSceneCuts, pickFrameTimestamps } from "./scenes.js";
import { analyzeFrames, visionModelOf } from "./vision.js";
import { buildShots } from "./shots.js";
import { activeVisionModelId } from "./pipelines.js";
import { extractPalette } from "./palette.js";
import { measureMotion, rhythmFromCuts, paceLabel } from "./rhythm.js";
import { detectTextLayout } from "./text-regions.js";
import { embedTexts } from "./embeddings.js";
import { analyzeBeatsFile } from "./beats.js";
import { diarizeTranscript } from "./diarize.js";
import { currentUserId, runWithUser } from "../auth/context.js";

/**
 * Wave 3 analysis orchestrator. Enqueued (concurrency 1) after an asset reaches
 * "ready". Runs, in order:
 *   1. Transcription (audio/video with audio) → transcript + text embeddings.
 *   2. Scene detection (video) → sceneCuts.
 *   3. Frame tagging + embeddings (video/image) → tags + clipFrames.
 *   4. Per-shot join (video) → shots[] (sceneCuts × clipFrames, ai/shots.ts).
 * Each stage updates asset meta and broadcasts `asset:update`. Failures are
 * recorded in `meta.analysis` and NEVER block the asset (it stays "ready").
 */

/** Map an asset's originalUrl (`/media/{p}/{a}/original.ext`) to a real path. */
function originalPathFor(asset: AssetMeta): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url.startsWith(prefix)) return null;
  const rel = url.slice(prefix.length); // {projectId}/{assetId}/original.ext
  return resolve(MEDIA_DIR, rel);
}

function push(asset: AssetMeta): Promise<void> {
  return updateAsset(asset).then(() => {
    broadcast(asset.projectId, {
      type: "asset:update",
      projectId: asset.projectId,
      asset: toAssetJson(asset),
    });
  });
}

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[lyra-ai] ${msg}`);
}

/* ----------------------------- durable queue ------------------------------ */

/**
 * The AI queue is in-memory, so a restart used to drop every queued job with no
 * error and no way to notice — `tsx watch` restarts on any file save, and a
 * crash does the same. `ai_jobs` mirrors the queue on disk: a row is written on
 * enqueue, flipped to "running" when the job starts, and deleted when it
 * finishes (success or failure — `analyzeAsset` records per-stage failures in
 * meta and does not throw). Whatever remains at boot was interrupted, and
 * `resumeAnalysisJobs` re-queues it.
 */

/**
 * Insert the job row. Returns false when a row already existed — the asset is
 * already queued or running, so the caller must NOT push a second copy onto the
 * in-memory queue. (Without this, clicking "Captions" twice queues every asset
 * twice: the UNIQUE constraint dedupes the row but not the work.)
 */
async function recordJob(
  projectId: string,
  assetId: string,
  ownerId: string,
): Promise<boolean> {
  const db = getClient();
  const res = await db.execute({
    sql: `INSERT OR IGNORE INTO ai_jobs (project_id, asset_id, owner_id, state, created_at)
          VALUES (?, ?, ?, 'queued', ?)`,
    args: [projectId, assetId, ownerId, Date.now()],
  });
  return res.rowsAffected > 0;
}

async function markJobRunning(projectId: string, assetId: string): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `UPDATE ai_jobs SET state = 'running' WHERE project_id = ? AND asset_id = ?`,
    args: [projectId, assetId],
  });
}

async function clearJob(projectId: string, assetId: string): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `DELETE FROM ai_jobs WHERE project_id = ? AND asset_id = ?`,
    args: [projectId, assetId],
  });
}

/**
 * Publish where an asset sits in the analysis pipeline, as `analysis.state`
 * ("queued" → "running" → cleared). The per-stage keys only appear once a stage
 * has actually started, so without this an asset waiting behind 25 others on a
 * concurrency-1 queue looks finished in the UI. Kind-agnostic on purpose: an
 * image has no transcription stage but is still queued for vision.
 */
async function setAnalysisState(
  projectId: string,
  assetId: string,
  state: "queued" | "running" | undefined,
): Promise<void> {
  const asset = await getAsset(projectId, assetId);
  if (!asset) return;
  const analysis = { ...(asset.analysis ?? {}) };
  if (state) analysis.state = state;
  else delete analysis.state;
  asset.analysis = analysis;
  await push(asset);
}

/** Stage keys `analyzeAsset` writes, in order — used to sweep "pending" on a timeout. */
const STAGE_KEYS = [
  "transcription",
  "diarization",
  "beats",
  "scenes",
  "motion",
  "textLayout",
  "palette",
  "vision",
  "shots",
] as const;

/**
 * A job's deadline flag. `analyzeAsset` checks it between stages and stops
 * when it has expired, so a job the queue has already given up on cannot
 * keep writing "pending"/"done" over the "failed" markers the timeout set.
 */
interface Deadline {
  expired: boolean;
}

/** Stages of `asset` currently marked failed. */
function failedStages(asset: AssetMeta): string[] {
  return STAGE_KEYS.filter((k) => asset.analysis?.[k] === "failed");
}

/**
 * The watchdog fired: the job has been running past its deadline. Mark every
 * stage still "pending" as failed with a reason the UI can show, clear the
 * running state and drop the durable row — a timed-out job must not be
 * resumed at next boot, or it wedges the queue again.
 */
async function failTimedOutJob(
  projectId: string,
  assetId: string,
  ownerId: string,
  timeoutMs: number,
): Promise<void> {
  await runWithUser(ownerId, async () => {
    const asset = await getAsset(projectId, assetId);
    if (asset) {
      const analysis = { ...(asset.analysis ?? {}) };
      const stuck = STAGE_KEYS.filter((k) => analysis[k] === "pending");
      for (const k of stuck) analysis[k] = "failed";
      delete analysis.state;
      analysis.error = `analysis timed out after ${Math.round(timeoutMs / 1000)}s` + (stuck.length > 0 ? ` during ${stuck.join(", ")}` : "");
      asset.analysis = analysis;
      await push(asset).catch(() => {});
    }
  });
  await clearJob(projectId, assetId).catch(() => {});
  log(`analysis of ${assetId} timed out after ${Math.round(timeoutMs / 1000)}s — marked failed, queue released`);
}

/** The two halves of analysis, queued separately (see pushJob). */
export type AnalysisPhase = "speech" | "picture" | "all";

const SPEECH_STAGES = new Set(["transcription", "diarization"]);

/**
 * Push the actual work onto the in-memory queue (does NOT write ai_jobs).
 *
 * Two entries per asset, not one. The speech pass (transcription +
 * diarization) goes in at priority 0 and the picture pass (beats, scenes,
 * motion, palette, vision, shots) at priority 1, so on a forty-clip upload
 * every clip is transcribed before any clip's frames are embedded. The cut
 * needs the words; the thumbnail and b-roll scoring can catch up after. With
 * one entry per asset the last clip's transcript arrived only after every
 * other clip had finished everything.
 */
function pushJob(projectId: string, assetId: string, ownerId: string): void {
  const timeoutMs = AI_JOB_TIMEOUT_MS;

  const runPhase = async (phase: AnalysisPhase, deadline: Deadline): Promise<void> => {
    await runWithUser(ownerId, () => analyzeAsset(projectId, assetId, deadline, phase));
    // One automatic retry for stages that failed in this phase. `stageComplete`
    // skips everything that already has output, so this re-runs only the
    // failed stages — a transient model-download hiccup or a decoder blip
    // should not leave a clip captionless until someone notices.
    if (deadline.expired) return;
    const after = await runWithUser(ownerId, () => getAsset(projectId, assetId));
    const failed = (after ? failedStages(after) : []).filter((k) =>
      phase === "all" ? true : phase === "speech" ? SPEECH_STAGES.has(k) : !SPEECH_STAGES.has(k),
    );
    if (failed.length > 0) {
      log(`retrying ${failed.join(", ")} for ${assetId} once`);
      await runWithUser(ownerId, () => analyzeAsset(projectId, assetId, deadline, phase));
    }
  };

  const speechDeadline: Deadline = { expired: false };
  aiQueue.push(
    async () => {
      await markJobRunning(projectId, assetId).catch(() => {});
      await setAnalysisState(projectId, assetId, "running").catch(() => {});
      await runPhase("speech", speechDeadline);
    },
    `Transcribing ${assetId}`,
    {
      timeoutMs,
      priority: 0,
      onTimeout: async () => {
        speechDeadline.expired = true;
        await failTimedOutJob(projectId, assetId, ownerId, timeoutMs);
      },
    },
  );

  const pictureDeadline: Deadline = { expired: false };
  aiQueue.push(
    async () => {
      try {
        await runPhase("picture", pictureDeadline);
      } finally {
        if (!pictureDeadline.expired) {
          await setAnalysisState(projectId, assetId, undefined).catch(() => {});
          // Drop the record either way: analyzeAsset already persists per-stage
          // "failed" markers, so a retained row would re-run on every boot forever.
          await clearJob(projectId, assetId).catch(() => {});
        }
      }
    },
    `Analyzing ${assetId}`,
    {
      timeoutMs,
      priority: 1,
      onTimeout: async () => {
        pictureDeadline.expired = true;
        await failTimedOutJob(projectId, assetId, ownerId, timeoutMs);
      },
    },
  );
}

/** Has the speech half of analysis settled for this asset (done, failed, or n/a)? */
export function speechSettled(a: AssetMeta): boolean {
  if (a.status === "error") return true;
  if (a.status === "processing") return false; // not even probed yet
  const wantsSpeech = (a.kind === "video" && a.hasAudio !== false) || a.kind === "audio";
  if (!wantsSpeech) return true;
  const t = a.analysis?.transcription;
  if (t === "done" || t === "failed" || t === "skipped") return true;
  // Legacy rows analysed before the markers existed still carry a transcript.
  if (t == null && a.transcript != null) return true;
  return false;
}

/**
 * Block until analysis for `projectId` has reached `phase`, or until
 * `timeoutMs` passes. "speech" (the default for the vlog build) waits only for
 * every footage clip's transcript to settle — the story planner needs the
 * words, and waiting for frame embedding too would hold a cut hostage to the
 * slowest, least necessary stage. "all" reads the durable `ai_jobs` table and
 * waits for everything. Resolves with what is still outstanding; never
 * throws — a build that asked to wait and ran out of patience reports the
 * pending clips, it does not fail.
 */
export async function waitForAnalysis(
  projectId: string,
  timeoutMs: number,
  phase: "speech" | "all" = "speech",
  pollMs = 1000,
): Promise<{ waitedMs: number; remaining: number }> {
  const db = getClient();
  const t0 = Date.now();
  for (;;) {
    let remaining = 0;
    try {
      if (phase === "speech") {
        const assets = await listAssets(projectId);
        remaining = assets.filter(
          (a) => (a.kind === "video" || a.kind === "audio") && !a.isReference && !a.sfxName && !speechSettled(a),
        ).length;
      } else {
        const res = await db.execute({
          sql: `SELECT COUNT(*) AS n FROM ai_jobs WHERE project_id = ?`,
          args: [projectId],
        });
        remaining = Number(res.rows[0]?.n ?? 0);
      }
    } catch {
      remaining = 0;
    }
    const waitedMs = Date.now() - t0;
    if (remaining === 0 || waitedMs >= timeoutMs) return { waitedMs, remaining };
    await new Promise((r) => setTimeout(r, Math.min(pollMs, timeoutMs - waitedMs)));
  }
}

export interface AnalysisReport {
  /** Footage clips considered (video/image, not references or SFX). */
  analysed: number;
  /** Clips with a transcript. */
  transcribed: number;
  /** Filenames whose SPEECH pass has not settled — the cut cannot read them yet. */
  pending: string[];
  /** Clips transcribed but still waiting on the picture pass (vision, shots). Informational. */
  picturePending: number;
  /** Clips with at least one failed stage, or never analysed at all. */
  failed: Array<{ assetId: string; filename: string; stages: string[] }>;
}

/**
 * What analysis has and has not delivered for a project's footage, as a
 * planner-facing summary. "ready" says nothing about this: the asset row is
 * ready as soon as its proxy exists, and every failure after that is a
 * per-stage marker in `meta.analysis` nothing used to read back. The
 * auto-edit reports this as its first stage so a cut built on half-read
 * footage says so up front.
 */
export function analysisReport(assets: AssetMeta[]): AnalysisReport {
  const footage = assets.filter(
    (a) =>
      (a.kind === "video" || a.kind === "image") &&
      !a.isReference &&
      !a.sfxName &&
      a.status === "ready",
  );
  const report: AnalysisReport = { analysed: 0, transcribed: 0, pending: [], picturePending: 0, failed: [] };
  for (const a of footage) {
    const an = a.analysis ?? {};
    const inFlight = an.state === "queued" || an.state === "running";
    if (inFlight && !speechSettled(a)) {
      report.pending.push(a.filename);
      continue;
    }
    if (inFlight) report.picturePending++;
    const hasTranscript =
      a.transcript != null && Array.isArray((a.transcript as { words?: unknown }).words);
    const stages = failedStages(a);
    const wantsSpeech = a.kind === "video" && a.hasAudio !== false;
    // A clip that has audio but neither a transcript nor any record of an
    // attempt was never analysed — the same hole as a failure, to a planner.
    if (wantsSpeech && !hasTranscript && an.transcription == null) stages.push("never analysed");
    if (stages.length > 0) {
      report.failed.push({ assetId: a.id, filename: a.filename, stages });
      continue;
    }
    report.analysed++;
    if (hasTranscript) report.transcribed++;
  }
  return report;
}

/**
 * Cancel analysis for a project: drop everything still queued, forget the
 * durable job rows, and clear the `analysis.state` flag the UI reads.
 *
 * All three matter. Clearing only the in-memory queue leaves `ai_jobs` rows
 * that `resumeAnalysisJobs` replays at the next boot; clearing only the rows
 * leaves the queue draining; and skipping `analysis.state` leaves every
 * cancelled asset reading "analyzing..." in the rail forever, because that flag
 * is only ever cleared by a job running to completion.
 *
 * A job already executing is not interrupted - see `AiQueue.clearPending`.
 */
export async function cancelAnalysis(
  projectId: string,
): Promise<{ dropped: number; cleared: number; stillRunning: number }> {
  const db = getClient();
  // Queue labels are "Transcribing <assetId>" / "Analyzing <assetId>"; scope
  // the purge to this project's own assets so another project's queue survives.
  const rows = await db.execute({
    sql: `SELECT asset_id FROM ai_jobs WHERE project_id = ?`,
    args: [projectId],
  });
  const mine = new Set(rows.rows.map((r) => String(r.asset_id)));
  const dropped = aiQueue.clearPending((label) => mine.has(label.split(" ").pop() ?? ""));
  await db.execute({ sql: `DELETE FROM ai_jobs WHERE project_id = ?`, args: [projectId] });

  let cleared = 0;
  for (const id of mine) {
    const asset = await getAsset(projectId, id);
    if (!asset?.analysis?.state) continue;
    await setAnalysisState(projectId, id, undefined).catch(() => {});
    cleared++;
  }
  const stillRunning = aiQueue.snapshot().running.length;
  log(`cancelled analysis for ${projectId}: dropped ${dropped}, cleared ${cleared} flag(s)`);
  return { dropped, cleared, stillRunning };
}

/**
 * Re-queue analysis interrupted by a restart. Call once at boot, after initDb.
 * "running" rows were mid-flight when the process died, so they are reset to
 * "queued" and run again from the top — analysis is a full re-run, so replaying
 * a partially-finished asset is safe.
 */
export async function resumeAnalysisJobs(): Promise<void> {
  const db = getClient();
  try {
    await db.execute(`UPDATE ai_jobs SET state = 'queued' WHERE state = 'running'`);
    const res = await db.execute(
      `SELECT project_id, asset_id, owner_id FROM ai_jobs ORDER BY id ASC`,
    );
    if (res.rows.length === 0) return;
    for (const row of res.rows) {
      pushJob(
        String(row.project_id),
        String(row.asset_id),
        row.owner_id == null ? currentUserId() : String(row.owner_id),
      );
    }
    log(`resumed ${res.rows.length} interrupted analysis job(s) after restart`);
  } catch (err) {
    log(`could not resume analysis jobs: ${msg(err)}`);
  }
}

/**
 * Enqueue full analysis for an asset (call after it becomes "ready").
 *
 * Awaiting is optional — it resolves once the job is durably recorded and on
 * the queue, which is what callers that report queue depth need. Fire-and-forget
 * callers can ignore it; the work is queued either way.
 *
 * Resolves true if this call scheduled the work, false if the asset was already
 * queued or running (so callers can report what they actually started).
 */
export async function enqueueAnalysis(
  projectId: string,
  assetId: string,
): Promise<boolean> {
  // Preserve the owner scope across the AI queue boundary (H1).
  const ownerId = currentUserId();
  // Record before queueing so a crash in the gap still leaves a recoverable
  // row; if the write fails the job still runs, just without restart cover.
  try {
    if (!(await recordJob(projectId, assetId, ownerId))) {
      // Already queued or running — re-running now would duplicate the work.
      return false;
    }
  } catch (err) {
    log(`could not persist analysis job for ${assetId}: ${msg(err)}`);
  }
  // Show "queued" immediately — the job may sit behind a long backlog.
  await setAnalysisState(projectId, assetId, "queued").catch(() => {});
  pushJob(projectId, assetId, ownerId);
  return true;
}

/**
 * Has this stage already produced its output?
 *
 * Analysis is re-entrant: a restart re-queues the whole asset, and without this
 * every stage would redo its work from scratch — a 13-minute clip interrupted at
 * 90% would re-transcribe from zero and, with `tsx watch` restarting on any file
 * save, might never finish.
 *
 * Only "done" *with the output still present* counts. "failed", "skipped" and
 * "pending" all re-run, so a resumed job doubles as a retry for stages that did
 * not make it, and a stage whose output was later cleared is rebuilt.
 */
function stageComplete(
  asset: AssetMeta,
  stage: string,
  hasOutput: boolean,
): boolean {
  return asset.analysis?.[stage] === "done" && hasOutput;
}

async function analyzeAsset(
  projectId: string,
  assetId: string,
  deadline: Deadline = { expired: false },
  phase: AnalysisPhase = "all",
): Promise<void> {
  const asset = await getAsset(projectId, assetId);
  if (!asset) return;
  const input = originalPathFor(asset);
  if (!input) return;

  asset.analysis = { ...(asset.analysis ?? {}) };
  // A fresh run clears the last run's timeout note; a stage that fails again
  // writes its own marker.
  delete asset.analysis.error;

  /* ----------------------------- transcription ---------------------------- */
  const wantsSpeech =
    (asset.kind === "video" && asset.hasAudio !== false) ||
    asset.kind === "audio";
  if (phase === "picture") {
    /* speech ran (or is running) in its own queue entry — leave its markers alone */
  } else if (wantsSpeech) {
    let transcript: Transcript | undefined =
      stageComplete(asset, "transcription", asset.transcript != null)
        ? (asset.transcript as Transcript)
        : undefined;

    if (transcript) {
      log(`transcription already done for ${assetId} — skipping (${transcript.words.length} words)`);
    } else {
      asset.analysis.transcription = "pending";
      await push(asset).catch(() => {});
      const t0 = Date.now();
      try {
        transcript = await transcribeFile(input, {
          durationHint: asset.duration,
          onTriage: (t) =>
            log(
              `speech triage for ${assetId}: ${t.speechSeconds.toFixed(0)}s of speech in ${t.duration.toFixed(0)}s across ${t.regions} region(s) — transcribing ${((100 * t.speechSeconds) / Math.max(1, t.duration)).toFixed(0)}%`,
            ),
        });
        // Fence the write, not just the next stage. Transcription is the long
        // native call, so it is the one most likely to outlive its deadline —
        // and by the time it returns the queue may have re-run this very asset
        // in the slot it vacated. Writing here would overwrite the newer result
        // with a stale one, silently.
        if (deadline.expired) return;
        asset.transcript = transcript;
        if (transcript.language) asset.language = transcript.language;
        // Record what this audio IS, from what we now actually know, so music
        // selection stops inferring it from duration and tempo. Only the
        // certain cases are set: a library SFX, and audio that came back with
        // real speech. Everything else stays unknown rather than guessed —
        // an instrumental and a silent voice memo are indistinguishable here,
        // and a wrong role is worse than no role.
        if (asset.kind === "audio" && !asset.audioRole) {
          if (asset.sfxName) asset.audioRole = "sfx";
          else if (transcript.words.length >= 3) asset.audioRole = "voice";
        }
        // Embed utterances for semantic (spoken-word) search.
        try {
          const utts = transcript.utterances;
          if (utts.length > 0) {
            const embs = await embedTexts(utts.map((u) => u.text));
            asset.textEmbeddings = utts.map((u, i) => ({
              start: u.start,
              end: u.end,
              text: u.text,
              embedding: embs[i] ?? [],
            }));
          } else {
            asset.textEmbeddings = [];
          }
        } catch (err) {
          log(`text-embedding failed for ${assetId}: ${msg(err)}`);
        }
        asset.analysis.transcription = "done";
        log(
          `transcribed ${assetId}: ${transcript.words.length} words, ${transcript.utterances.length} utterances in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
        );
      } catch (err) {
        transcript = undefined;
        asset.analysis.transcription = "failed";
        log(`transcription failed for ${assetId}: ${msg(err)}`);
      }
      await push(asset).catch(() => {});
    }

    if (deadline.expired) return;
    /* -------------------------- diarization (14D) ------------------------- */
    // Attribute utterances to speakers when there are ≥2 utterances. Writes
    // `speaker` onto transcript utterances + words. Best-effort: a model-load
    // or decode failure marks the stage "skipped" and leaves the transcript
    // speakerless — the rest of analysis (and captions) still work.
    // Runs off whatever transcript we have, including one carried over from an
    // earlier interrupted run, so a restart does not re-transcribe to diarize.
    if (transcript && transcript.utterances.length >= 2) {
      if (asset.analysis.diarization === "done") {
        log(`diarization already done for ${assetId} — skipping`);
      } else {
        asset.analysis.diarization = "pending";
        await push(asset).catch(() => {});
        const d0 = Date.now();
        try {
          const result = await diarizeTranscript(input, transcript);
          if (result.status === "done") {
            asset.transcript = transcript; // now carries speaker labels
            asset.analysis.diarization = "done";
            log(
              `diarized ${assetId}: ${result.speakers} speaker(s) over ${transcript.utterances.length} utterances (embed ${((result.embedMs ?? 0) / 1000).toFixed(1)}s, total ${((Date.now() - d0) / 1000).toFixed(1)}s) via ${result.model}`,
            );
          } else {
            asset.analysis.diarization = "skipped";
            log(`diarization skipped for ${assetId}: ${result.reason}`);
          }
        } catch (err) {
          asset.analysis.diarization = "skipped";
          log(`diarization failed for ${assetId}: ${msg(err)}`);
        }
        await push(asset).catch(() => {});
      }
    } else if (transcript) {
      asset.analysis.diarization = "skipped";
      await push(asset).catch(() => {});
    }
  } else {
    asset.analysis.transcription = "skipped";
    asset.analysis.diarization = "skipped";
  }

  if (phase === "speech") return;
  if (deadline.expired) return;
  /* ------------------------------ beat grid ------------------------------- */
  // Wave 12B: onset/beat detection for anything with audio (music without
  // speech still gets a grid — this is independent of transcription success).
  const wantsBeats =
    (asset.kind === "video" && asset.hasAudio !== false) ||
    asset.kind === "audio";
  if (wantsBeats && stageComplete(asset, "beats", asset.beats != null)) {
    log(`beats already done for ${assetId} — skipping`);
  } else if (wantsBeats) {
    asset.analysis.beats = "pending";
    await push(asset).catch(() => {});
    const t0 = Date.now();
    try {
      const result = await analyzeBeatsFile(input, asset.duration);
      if (result) {
        asset.beats = result;
        asset.analysis.beats = "done";
        log(
          `beats for ${assetId}: ${result.bpm} BPM, ${result.beats.length} beats, ${result.onsets.length} onsets in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
        );
      } else {
        asset.analysis.beats = "skipped";
        log(`beats skipped for ${assetId}: silent/too short`);
      }
    } catch (err) {
      asset.analysis.beats = "failed";
      log(`beat detection failed for ${assetId}: ${msg(err)}`);
    }
    await push(asset).catch(() => {});
  } else {
    asset.analysis.beats = "skipped";
  }

  if (deadline.expired) return;
  /* ---------------------------- scene detection --------------------------- */
  if (asset.kind === "video" && stageComplete(asset, "scenes", asset.sceneCuts != null)) {
    log(`scene detection already done for ${assetId} — skipping`);
  } else if (asset.kind === "video") {
    asset.analysis.scenes = "pending";
    try {
      const cuts = await detectSceneCuts(input);
      asset.sceneCuts = cuts;
      asset.analysis.scenes = "done";
      const r = rhythmFromCuts(cuts, asset.duration);
      log(
        `scene cuts for ${assetId}: ${cuts.length}` +
          (r
            ? ` — median shot ${r.medianShotLength}s (p25 ${r.p25} / p75 ${r.p75}), ${r.cutsPerMinute} cuts/min, ${paceLabel(r.medianShotLength)}`
            : ""),
      );
    } catch (err) {
      asset.analysis.scenes = "failed";
      log(`scene detection failed for ${assetId}: ${msg(err)}`);
    }
    await push(asset).catch(() => {});
  } else {
    asset.analysis.scenes = "skipped";
  }

  if (deadline.expired) return;
  /* -------------------------------- motion -------------------------------- */
  // Its own stage for the same reason as palette: folding it into scene
  // detection would mean every already-analyzed asset stays without a motion
  // figure forever, since that stage now correctly skips.
  const wantsMotion = asset.kind === "video";
  if (wantsMotion && stageComplete(asset, "motion", asset.motion != null)) {
    log(`motion already done for ${assetId} — skipping`);
  } else if (wantsMotion) {
    asset.analysis.motion = "pending";
    try {
      const motion = await measureMotion(input);
      if (motion != null) {
        asset.motion = motion;
        asset.analysis.motion = "done";
        log(`motion for ${assetId}: ${motion} mean frame change`);
      } else {
        asset.analysis.motion = "skipped";
        log(`motion skipped for ${assetId}: too few frames decoded`);
      }
    } catch (err) {
      asset.analysis.motion = "failed";
      log(`motion measurement failed for ${assetId}: ${msg(err)}`);
    }
    await push(asset).catch(() => {});
  } else {
    asset.analysis.motion = "skipped";
  }

  if (deadline.expired) return;
  /* --------------------------- caption geometry --------------------------- */
  // Reference assets only: this measures how someone ELSE captioned their video
  // so the look can be matched. Running it over the user's own footage would
  // cost a detection pass per clip to produce something nothing reads.
  const wantsTextLayout = asset.kind === "video" && asset.isReference === true;
  if (wantsTextLayout && stageComplete(asset, "textLayout", asset.textLayout != null)) {
    log(`caption geometry already done for ${assetId} — skipping`);
  } else if (wantsTextLayout) {
    asset.analysis.textLayout = "pending";
    const t0 = Date.now();
    try {
      const layout = await detectTextLayout(input);
      if (layout) {
        asset.textLayout = layout;
        asset.analysis.textLayout = "done";
        log(
          `caption geometry for ${assetId}: ${layout.zone}, ${layout.align}, ` +
            `height ${(layout.heightFraction * 100).toFixed(1)}% of frame, ${layout.movement} ` +
            `(text in ${layout.framesWithText}/${layout.framesAnalyzed} frames, confidence ${layout.confidence}) ` +
            `in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
        );
      } else {
        asset.analysis.textLayout = "skipped";
        log(`caption geometry for ${assetId}: no burned-in captions found`);
      }
    } catch (err) {
      asset.analysis.textLayout = "failed";
      log(`caption geometry failed for ${assetId}: ${msg(err)}`);
    }
    await push(asset).catch(() => {});
  }

  if (deadline.expired) return;
  /* ------------------------------- palette -------------------------------- */
  // Its own stage, not folded into vision: it is orders of magnitude cheaper
  // (ffmpeg + arithmetic, no CLIP), so assets tagged before palettes existed
  // backfill without re-embedding every frame.
  const wantsPalette = asset.kind === "video" || asset.kind === "image";
  if (wantsPalette && stageComplete(asset, "palette", asset.palette != null)) {
    log(`palette already done for ${assetId} — skipping`);
  } else if (wantsPalette) {
    asset.analysis.palette = "pending";
    const t0 = Date.now();
    try {
      const dur = asset.duration ?? 0;
      const timestamps =
        asset.kind === "image"
          ? [0]
          : pickFrameTimestamps(asset.sceneCuts ?? [], dur, 8);
      const palette = await extractPalette(input, timestamps);
      if (palette) {
        asset.palette = palette;
        asset.analysis.palette = "done";
        log(
          `palette for ${assetId}: ${palette.colors.join(" ")} (bg ${palette.background}, text ${palette.text}, accent ${palette.accent}) in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
        );
      } else {
        asset.analysis.palette = "skipped";
        log(`palette skipped for ${assetId}: no frame could be decoded`);
      }
    } catch (err) {
      asset.analysis.palette = "failed";
      log(`palette extraction failed for ${assetId}: ${msg(err)}`);
    }
    await push(asset).catch(() => {});
  } else {
    asset.analysis.palette = "skipped";
  }

  if (deadline.expired) return;
  /* --------------------------- frame tagging (CLIP) ----------------------- */
  const wantsVision = asset.kind === "video" || asset.kind === "image";
  // A completed vision stage is only reusable if its embeddings came from the
  // encoder we are running now. After a model change the stage re-runs, which
  // is how existing libraries get re-indexed instead of silently going unsearchable.
  const visionFresh =
    (asset.clipFrames?.length ?? 0) === 0 ||
    visionModelOf(asset) === activeVisionModelId();
  if (
    wantsVision &&
    visionFresh &&
    stageComplete(asset, "vision", (asset.tags?.length ?? 0) > 0)
  ) {
    log(`vision already done for ${assetId} — skipping`);
  } else if (wantsVision) {
    if (!visionFresh) {
      log(
        `re-indexing ${assetId}: frames are from ${visionModelOf(asset)}, active model is ${activeVisionModelId()}`,
      );
    }
    asset.analysis.vision = "pending";
    await push(asset).catch(() => {});
    const t0 = Date.now();
    try {
      const dur = asset.duration ?? 0;
      const timestamps =
        asset.kind === "image"
          ? [0]
          : pickFrameTimestamps(asset.sceneCuts ?? [], dur, 20);
      const { frames, tags, model } = await analyzeFrames(input, timestamps);
      asset.clipFrames = frames;
      asset.tags = tags;
      // Stamp the producing encoder — search/b-roll refuse to score frames from
      // a model other than the active one.
      asset.visionModel = model;
      asset.analysis.vision = "done";
      log(
        `tagged ${assetId}: ${frames.length} frames, ${tags.length} tags via ${model} in ${((Date.now() - t0) / 1000).toFixed(1)}s → [${tags.slice(0, 8).join(", ")}]`,
      );
    } catch (err) {
      asset.analysis.vision = "failed";
      log(`vision analysis failed for ${assetId}: ${msg(err)}`);
    }
    await push(asset).catch(() => {});
  } else {
    asset.analysis.vision = "skipped";
    await push(asset).catch(() => {});
  }

  if (deadline.expired) return;
  /* ------------------------- per-shot analysis (join) --------------------- */
  // Joins scene cuts + clip frames — both already computed above — into one
  // record per shot: motion measured over that span alone (not the whole-file
  // average) and a shot-size tag off the frame nearest its midpoint. This is
  // what lets reference-matching compare shot-to-shot instead of only
  // whole-clip-to-whole-clip. Depends on `scenes` + `vision` but does not
  // require either to have succeeded THIS run — it reads whatever is already
  // on the asset, so a re-run after vision alone is redone still re-joins.
  const wantsShots = asset.kind === "video";
  if (wantsShots && stageComplete(asset, "shots", (asset.shots?.length ?? 0) > 0)) {
    log(`shots already done for ${assetId} — skipping`);
  } else if (wantsShots) {
    asset.analysis.shots = "pending";
    await push(asset).catch(() => {});
    const t0 = Date.now();
    try {
      const shots = await buildShots(input, asset.sceneCuts, asset.duration, asset.clipFrames);
      asset.shots = shots;
      asset.analysis.shots = "done";
      log(
        `shots for ${assetId}: ${shots.length} shot(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
      );
    } catch (err) {
      asset.analysis.shots = "failed";
      log(`shot analysis failed for ${assetId}: ${msg(err)}`);
    }
    await push(asset).catch(() => {});
  } else {
    asset.analysis.shots = "skipped";
    await push(asset).catch(() => {});
  }
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
