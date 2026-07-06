import { resolve } from "node:path";
import { getAsset, updateAsset, type AssetMeta } from "../db/repo.js";
import { toAssetJson } from "../media/asset-json.js";
import { broadcast } from "../ws.js";
import { MEDIA_DIR } from "../paths.js";
import { aiQueue } from "./queue.js";
import { transcribeFile, type Transcript } from "./whisper.js";
import { detectSceneCuts, pickFrameTimestamps } from "./scenes.js";
import { analyzeFrames } from "./vision.js";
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

/** Enqueue full analysis for an asset (call after it becomes "ready"). */
export function enqueueAnalysis(projectId: string, assetId: string): void {
  // Preserve the owner scope across the AI queue boundary (H1).
  const ownerId = currentUserId();
  aiQueue.push(() => runWithUser(ownerId, () => analyzeAsset(projectId, assetId)));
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
    asset.analysis.transcription = "pending";
    await push(asset).catch(() => {});
    const t0 = Date.now();
    try {
      const transcript: Transcript = await transcribeFile(input);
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

      /* -------------------------- diarization (14D) ------------------------- */
      // Attribute utterances to speakers when there are ≥2 utterances. Writes
      // `speaker` onto transcript utterances + words. Best-effort: a model-load
      // or decode failure marks the stage "skipped" and leaves the transcript
      // speakerless — the rest of analysis (and captions) still work.
      if (transcript.utterances.length >= 2) {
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
      } else {
        asset.analysis.diarization = "skipped";
      }
    } catch (err) {
      asset.analysis.transcription = "failed";
      log(`transcription failed for ${assetId}: ${msg(err)}`);
    }
    await push(asset).catch(() => {});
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
  if (wantsBeats) {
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
  if (asset.kind === "video") {
    asset.analysis.scenes = "pending";
    try {
      const cuts = await detectSceneCuts(input);
      asset.sceneCuts = cuts;
      asset.analysis.scenes = "done";
      log(`scene cuts for ${assetId}: ${cuts.length}`);
    } catch (err) {
      asset.analysis.scenes = "failed";
      log(`scene detection failed for ${assetId}: ${msg(err)}`);
    }
    await push(asset).catch(() => {});
  } else {
    asset.analysis.scenes = "skipped";
  }

  /* --------------------------- frame tagging (CLIP) ----------------------- */
  if (asset.kind === "video" || asset.kind === "image") {
    asset.analysis.vision = "pending";
    await push(asset).catch(() => {});
    const t0 = Date.now();
    try {
      const dur = asset.duration ?? 0;
      const timestamps =
        asset.kind === "image"
          ? [0]
          : pickFrameTimestamps(asset.sceneCuts ?? [], dur, 20);
      const { frames, tags } = await analyzeFrames(input, timestamps);
      asset.clipFrames = frames;
      asset.tags = tags;
      asset.analysis.vision = "done";
      log(
        `tagged ${assetId}: ${frames.length} frames, ${tags.length} tags in ${((Date.now() - t0) / 1000).toFixed(1)}s → [${tags.slice(0, 8).join(", ")}]`,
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
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
