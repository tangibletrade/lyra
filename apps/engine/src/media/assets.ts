import { Hono } from "hono";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { resolve, extname } from "node:path";
import type { AssetKind } from "@lyra/timeline";
import {
  getProject,
  insertAsset,
  updateAsset,
  listAssets,
  getAsset,
  deleteAsset,
  nextAssetId,
  type AssetMeta,
} from "../db/repo.js";
import { broadcast } from "../ws.js";
import { toAssetJson } from "./asset-json.js";
import { enqueueProcessing } from "./process.js";
import { enqueueRemoveBackground } from "../ai/remove-bg.js";
import { fixAudioForAsset } from "./audio-fix.js";
import { analyzeBeatsFile } from "../ai/beats.js";
import { diarizeTranscript } from "../ai/diarize.js";
import type { Transcript } from "../ai/whisper.js";
import { aiQueue } from "../ai/queue.js";
import { MEDIA_DIR } from "../paths.js";

/**
 * Asset upload / list / delete. Upload saves the original, inserts a
 * `processing` row, responds immediately, then processes asynchronously.
 */

export const assetsRoute = new Hono();

const VIDEO_EXT = new Set(["mp4", "mov", "webm", "mkv", "avi", "m4v"]);
const AUDIO_EXT = new Set(["mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac"]);
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

/**
 * Containers whose extension is ambiguous between audio and video (webm/ogg can
 * hold either). MediaRecorder voice-overs come through as `.webm`/`.ogg` with an
 * `audio/*` mime — so for these we trust the mime type over the extension.
 */
const AMBIGUOUS_EXT = new Set(["webm", "ogg"]);

export function detectKind(filename: string, mime: string): AssetKind | null {
  const ext = extname(filename).slice(1).toLowerCase();
  const m = mime.toLowerCase();
  // Ambiguous containers: an audio/* mime means audio-only (e.g. VO recordings).
  if (AMBIGUOUS_EXT.has(ext) && m.startsWith("audio/")) return "audio";
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (IMAGE_EXT.has(ext)) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  if (m.startsWith("image/")) return "image";
  return null;
}

/**
 * Ingest a single media file's bytes into a project as a new asset: allocate an
 * id, write the original under data/media/, insert a `processing` row, and
 * enqueue the same async processing pipeline uploads use. Returns the created
 * asset meta. Shared by the HTTP upload route and MCP `importFromDir`.
 */
export async function ingestAssetBytes(
  projectId: string,
  filename: string,
  buf: Buffer,
  mime = "",
  /**
   * Optional initial meta merged onto the inserted row (G1). Seeding fields at
   * INSERT time — rather than patching after — is race-safe against the async
   * processing pipeline, which reads the row up front and rewrites it on
   * completion (a post-ingest patch would be clobbered). Use this for the
   * generation recipe + provenance tags.
   */
  initialMeta?: Partial<AssetMeta>,
): Promise<AssetMeta> {
  const kind = detectKind(filename, mime);
  if (!kind) {
    throw new Error(`UNSUPPORTED_FILE_TYPE: ${filename}`);
  }
  const assetId = await nextAssetId(projectId, kind);
  const ext = extname(filename).slice(1).toLowerCase() || "bin";
  const dir = resolve(MEDIA_DIR, projectId, assetId);
  await mkdir(dir, { recursive: true });
  const originalName = `original.${ext}`;
  const originalPath = resolve(dir, originalName);
  await writeFile(originalPath, buf);

  const asset: AssetMeta = {
    ...(initialMeta ?? {}),
    id: assetId,
    projectId,
    kind,
    filename,
    status: "processing",
    originalUrl: `/media/${projectId}/${assetId}/${originalName}`,
    createdAt: Date.now(),
  };
  await insertAsset(asset);
  enqueueProcessing(projectId, assetId, originalPath);
  return asset;
}

/* --------------------------------- list ---------------------------------- */

assetsRoute.get("/:id/assets", async (c) => {
  const projectId = c.req.param("id");
  const row = await getProject(projectId);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const assets = (await listAssets(projectId)).map(toAssetJson);
  return c.json(assets);
});

/* -------------------------------- upload --------------------------------- */

assetsRoute.post("/:id/assets", async (c) => {
  const projectId = c.req.param("id");
  const row = await getProject(projectId);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);

  const body = await c.req.parseBody({ all: true });
  // Collect all "file" fields (repeatable).
  const raw = body["file"];
  const files: File[] = [];
  if (Array.isArray(raw)) {
    for (const f of raw) if (f instanceof File) files.push(f);
  } else if (raw instanceof File) {
    files.push(raw);
  }

  if (files.length === 0) {
    return c.json({ error: { code: "INVALID_ARGS", message: "No file field provided" } }, 400);
  }

  const created: AssetMeta[] = [];
  for (const file of files) {
    const filename = file.name || "upload";
    const buf = Buffer.from(await file.arrayBuffer());
    try {
      const asset = await ingestAssetBytes(
        projectId,
        filename,
        buf,
        file.type || "",
      );
      created.push(asset);
    } catch {
      // Skip unsupported file type; continue with the rest.
    }
  }

  if (created.length === 0) {
    return c.json({ error: { code: "INVALID_ARGS", message: "No supported files" } }, 400);
  }

  return c.json(created.map(toAssetJson));
});

/* --------------------------- mark reference ------------------------------ */

/**
 * Toggle an asset's `isReference` flag (Wave 5). Reference assets guide the
 * AI's style and are hidden from the Footage tab. Broadcasts asset:update.
 */
assetsRoute.patch("/:id/assets/:assetId", async (c) => {
  const projectId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const asset = await getAsset(projectId, assetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);
  let body: { isReference?: unknown; speakerNames?: unknown } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  if (typeof body.isReference === "boolean") {
    asset.isReference = body.isReference;
  }
  // Wave 14D: rename diarized speakers. Merge onto existing names; blank/empty
  // values drop the override (falls back to the SPEAKER_N label in the UI).
  if (body.speakerNames && typeof body.speakerNames === "object") {
    const next: Record<string, string> = { ...(asset.speakerNames ?? {}) };
    for (const [k, v] of Object.entries(body.speakerNames as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim().length > 0) next[k] = v.trim();
      else delete next[k];
    }
    asset.speakerNames = Object.keys(next).length > 0 ? next : undefined;
  }
  await updateAsset(asset);
  broadcast(projectId, {
    type: "asset:update",
    projectId,
    asset: toAssetJson(asset),
  });
  return c.json({ asset: toAssetJson(asset) });
});

/* --------------------------- remove background --------------------------- */

/**
 * Remove the background from an image asset (Wave 5). Runs the RMBG matting
 * model on the AI queue and creates a NEW transparent-PNG image asset
 * (`<orig>-nobg.png`). Responds with the created asset; its processing (thumb
 * etc.) continues async and readiness arrives via WS `asset:update`.
 */
assetsRoute.post("/:id/assets/:assetId/remove-background", async (c) => {
  const projectId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const asset = await getAsset(projectId, assetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);
  if (asset.kind !== "image") {
    return c.json(
      { error: { code: "UNSUPPORTED", message: "Background removal supports images only" } },
      422,
    );
  }
  try {
    const { newAsset } = await enqueueRemoveBackground(projectId, assetId);
    return c.json({ asset: toAssetJson(newAsset) }, 201);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "REMOVE_BG_FAILED", message } }, 500);
  }
});

/* --------------------------- audio cleanup (15-P1) ------------------------ */

/**
 * Wave 15-P1: "Fix audio" — run highpass+afftdn+loudnorm over the asset's
 * original audio, writing a `fixed.m4a` variant and recording
 * `meta.audioFixedUrl` (+ measured loudness/noise stats). Items set to
 * `useFixedAudio` then play the cleaned track in preview and export. The
 * original file is never modified. Runs on the media queue (ffmpeg-bound).
 */
assetsRoute.post("/:id/assets/:assetId/fix-audio", async (c) => {
  const projectId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const asset = await getAsset(projectId, assetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);
  const hasAudio =
    asset.kind === "audio" || (asset.kind === "video" && asset.hasAudio !== false);
  if (!hasAudio) {
    return c.json(
      { error: { code: "UNSUPPORTED", message: "Fix audio requires an audio or video-with-audio asset" } },
      422,
    );
  }
  try {
    const result = await fixAudioForAsset(projectId, assetId);
    return c.json(result, 201);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "FIX_AUDIO_FAILED", message } }, 500);
  }
});

/* ---------------------- beat analysis (backfill) ------------------------- */

/** Map an asset's originalUrl (`/media/{p}/{a}/original.ext`) to a real path. */
function originalPathForAsset(asset: AssetMeta): string | null {
  const prefix = "/media/";
  if (!asset.originalUrl.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, asset.originalUrl.slice(prefix.length));
}

/**
 * Wave 12B: on-demand beat/onset re-analysis for an audio or video asset.
 * Runs synchronously (pure-Node DSP is fast) and persists `meta.beats`.
 */
assetsRoute.post("/:id/assets/:assetId/analyze-beats", async (c) => {
  const projectId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const asset = await getAsset(projectId, assetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);
  const hasAudio =
    asset.kind === "audio" || (asset.kind === "video" && asset.hasAudio !== false);
  if (!hasAudio) {
    return c.json(
      { error: { code: "UNSUPPORTED", message: "Beat analysis requires an audio or video-with-audio asset" } },
      422,
    );
  }
  const input = originalPathForAsset(asset);
  if (!input) {
    return c.json({ error: { code: "NO_SOURCE", message: "Asset has no resolvable original file" } }, 422);
  }
  try {
    const result = await analyzeBeatsFile(input, asset.duration);
    asset.beats = result ?? undefined;
    asset.analysis = { ...(asset.analysis ?? {}), beats: result ? "done" : "skipped" };
    await updateAsset(asset);
    broadcast(projectId, {
      type: "asset:update",
      projectId,
      asset: toAssetJson(asset),
    });
    return c.json({ asset: toAssetJson(asset), beats: result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "BEATS_FAILED", message } }, 500);
  }
});

/* ---------------------- speaker diarization (backfill) -------------------- */

/**
 * Wave 14D: on-demand speaker diarization for an asset that already has a
 * transcript. Runs the WavLM x-vector encoder on the AI queue (concurrency 1,
 * shared with transcription/vision so we never thrash the CPU) and writes
 * `speaker` labels onto the transcript utterances + words. Graceful when the
 * model can't load: responds { status: "skipped" } and leaves the transcript
 * unchanged.
 */
assetsRoute.post("/:id/assets/:assetId/diarize", async (c) => {
  const projectId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const asset = await getAsset(projectId, assetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);

  const transcript = asset.transcript as Transcript | undefined;
  if (!transcript || !Array.isArray(transcript.utterances)) {
    return c.json(
      { error: { code: "NO_TRANSCRIPT", message: "Asset has no transcript to diarize — run transcription first" } },
      422,
    );
  }
  if (transcript.utterances.length < 2) {
    asset.analysis = { ...(asset.analysis ?? {}), diarization: "skipped" };
    await updateAsset(asset);
    broadcast(projectId, { type: "asset:update", projectId, asset: toAssetJson(asset) });
    return c.json({ status: "skipped", reason: "fewer than 2 utterances", speakers: 0, asset: toAssetJson(asset) });
  }
  const input = originalPathForAsset(asset);
  if (!input) {
    return c.json({ error: { code: "NO_SOURCE", message: "Asset has no resolvable original file" } }, 422);
  }

  // Run on the AI queue so it serialises with other model work. We await a
  // deferred promise resolved inside the queued task.
  let resolveDone!: (v: unknown) => void;
  let rejectDone!: (e: unknown) => void;
  const done = new Promise((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  aiQueue.push(async () => {
    try {
      const result = await diarizeTranscript(input, transcript);
      if (result.status === "done") {
        asset.transcript = transcript;
      }
      asset.analysis = {
        ...(asset.analysis ?? {}),
        diarization: result.status === "done" ? "done" : "skipped",
      };
      await updateAsset(asset);
      broadcast(projectId, { type: "asset:update", projectId, asset: toAssetJson(asset) });
      resolveDone(result);
    } catch (err) {
      rejectDone(err);
    }
  });

  try {
    const result = (await done) as {
      status: string;
      speakers: number;
      labels: string[];
      model?: string;
      reason?: string;
    };
    return c.json({ ...result, asset: toAssetJson(asset) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "DIARIZE_FAILED", message } }, 500);
  }
});

/* -------------------------------- delete --------------------------------- */

assetsRoute.delete("/:id/assets/:assetId", async (c) => {
  const projectId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const asset = await getAsset(projectId, assetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);

  await deleteAsset(projectId, assetId);
  // Remove files (best-effort).
  try {
    await rm(resolve(MEDIA_DIR, projectId, assetId), {
      recursive: true,
      force: true,
    });
  } catch {
    /* ignore */
  }
  return c.json({ ok: true });
});
