import { resolve } from "node:path";
import { getAsset, updateAsset, type AssetMeta } from "../db/repo.js";
import { getClient } from "../db/client.js";
import { toAssetJson } from "../media/asset-json.js";
import { broadcast } from "../ws.js";
import { MEDIA_DIR } from "../paths.js";
import { aiQueue } from "./queue.js";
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

/** Push the actual work onto the in-memory queue (does NOT write ai_jobs). */
function pushJob(projectId: string, assetId: string, ownerId: string): void {
  aiQueue.push(async () => {
    await markJobRunning(projectId, assetId).catch(() => {});
    await setAnalysisState(projectId, assetId, "running").catch(() => {});
    try {
      await runWithUser(ownerId, () => analyzeAsset(projectId, assetId));
    } finally {
      await setAnalysisState(projectId, assetId, undefined).catch(() => {});
      // Drop the record either way: analyzeAsset already persists per-stage
      // "failed" markers, so a retained row would re-run on every boot forever.
      await clearJob(projectId, assetId).catch(() => {});
    }
  }, `Analyzing ${assetId}`);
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

async function analyzeAsset(projectId: string, assetId: string): Promise<void> {
  const asset = await getAsset(projectId, assetId);
  if (!asset) return;
  const input = originalPathFor(asset);
  if (!input) return;

  asset.analysis = { ...(asset.analysis ?? {}) };

  /* ----------------------------- transcription ---------------------------- */
  const wantsSpeech =
    (asset.kind === "video" && asset.hasAudio !== false) ||
    asset.kind === "audio";
  if (wantsSpeech) {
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
        transcript = await transcribeFile(input);
        asset.transcript = transcript;
        if (transcript.language) asset.language = transcript.language;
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
