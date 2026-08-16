import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runFfmpeg, probe } from "./ffmpeg.js";
import { mediaQueue } from "./queue.js";
import { getAsset, updateAsset, type AssetMeta } from "../db/repo.js";
import { toAssetJson } from "./asset-json.js";
import { broadcast } from "../ws.js";
import { MEDIA_DIR } from "../paths.js";
import { enqueueAnalysis } from "../ai/analyze.js";
import { currentUserId, runWithUser } from "../auth/context.js";

/**
 * Async media processing: probe + derive proxy / thumbnail / filmstrip /
 * waveform depending on asset kind. Runs through a concurrency-2 queue; on
 * completion updates the DB row and broadcasts `asset:update`.
 */

function assetDir(projectId: string, assetId: string): string {
  return resolve(MEDIA_DIR, projectId, assetId);
}

function mediaUrl(projectId: string, assetId: string, file: string): string {
  return `/media/${projectId}/${assetId}/${file}`;
}

/** Enqueue processing for an asset given the absolute path to its original. */
export function enqueueProcessing(
  projectId: string,
  assetId: string,
  originalPath: string,
): void {
  // Capture the enqueuing user so the background task (which runs OUTSIDE the
  // request's ALS scope) still sees the correct owner for its owner-scoped repo
  // reads/writes (H1). In local mode this is "local" — a transparent no-op.
  const ownerId = currentUserId();
  mediaQueue.push(() =>
    runWithUser(ownerId, () => processAsset(projectId, assetId, originalPath)),
  );
}

async function processAsset(
  projectId: string,
  assetId: string,
  originalPath: string,
): Promise<void> {
  const asset = await getAsset(projectId, assetId);
  if (!asset) return;

  try {
    const info = await probe(originalPath);
    asset.duration = info.duration;
    asset.width = info.width;
    asset.height = info.height;
    asset.fps = info.fps;
    asset.hasAudio = info.hasAudio;

    const dir = assetDir(projectId, assetId);

    if (asset.kind === "video") {
      await buildVideoDerivatives(asset, originalPath, dir, info.hasAudio);
    } else if (asset.kind === "image") {
      await buildImageThumb(asset, originalPath, dir);
    } else if (asset.kind === "audio") {
      await buildWaveform(asset, originalPath, dir, info.duration);
    }

    asset.status = "ready";
    asset.error = undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // If we never got basic probe metadata, treat as a hard failure. If we
    // have metadata but a derivative (proxy/thumb) failed, keep the asset
    // usable and record the error.
    if (asset.duration == null && asset.width == null) {
      asset.status = "error";
    } else {
      asset.status = "ready";
    }
    asset.error = message;
  }

  await updateAsset(asset);
  broadcast(projectId, {
    type: "asset:update",
    projectId,
    asset: toAssetJson(asset),
  });

  // Wave 3: once the asset is usable, kick off local AI analysis (transcription
  // + scene detection + tagging) on the separate concurrency-1 AI queue. It
  // updates meta and broadcasts asset:update as each stage completes, and never
  // blocks or fails the asset itself.
  if (asset.status === "ready") {
    // Fire-and-forget: enqueueAnalysis is async only so callers that report
    // queue depth can await it. Processing must not block on analysis.
    void enqueueAnalysis(projectId, assetId).catch(() => {
      /* analysis is best-effort; ignore enqueue errors */
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Video: proxy + thumb + filmstrip                                           */
/* -------------------------------------------------------------------------- */

async function buildVideoDerivatives(
  asset: AssetMeta,
  input: string,
  dir: string,
  hasAudio: boolean,
): Promise<void> {
  const projectId = asset.projectId;
  const assetId = asset.id;

  // Proxy: scale to max 720 height (even dimensions), h264 veryfast crf28,
  // +faststart, aac audio if present.
  const proxyPath = resolve(dir, "proxy.mp4");
  const proxyArgs = [
    "-y",
    "-i",
    input,
    "-vf",
    "scale=-2:'min(720,ih)'",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "28",
    "-movflags",
    "+faststart",
    "-pix_fmt",
    "yuv420p",
  ];
  if (hasAudio) {
    proxyArgs.push("-c:a", "aac", "-b:a", "128k");
  } else {
    proxyArgs.push("-an");
  }
  proxyArgs.push(proxyPath);
  await runFfmpeg(proxyArgs);
  asset.proxyUrl = mediaUrl(projectId, assetId, "proxy.mp4");

  // Thumbnail at 25% duration, 320w. Nice-to-have: swallow failures.
  const seek = asset.duration != null ? asset.duration * 0.25 : 0;
  try {
    const thumbPath = resolve(dir, "thumb.jpg");
    await runFfmpeg([
      "-y",
      "-ss",
      String(seek),
      "-i",
      input,
      "-frames:v",
      "1",
      "-vf",
      "scale=320:-2",
      "-q:v",
      "3",
      thumbPath,
    ]);
    asset.thumbUrl = mediaUrl(projectId, assetId, "thumb.jpg");
  } catch {
    /* skip on failure */
  }

  // Filmstrip: 10 frames tiled horizontally, 160px each. Nice-to-have.
  try {
    const dur = asset.duration ?? 0;
    const stripPath = resolve(dir, "strip.jpg");
    if (dur > 0) {
      // Sample 10 frames evenly across the clip: fps = 10/duration.
      const fps = 10 / dur;
      await runFfmpeg([
        "-y",
        "-i",
        input,
        "-vf",
        `fps=${fps.toFixed(6)},scale=160:-2,tile=10x1`,
        "-frames:v",
        "1",
        "-q:v",
        "4",
        stripPath,
      ]);
      asset.stripUrl = mediaUrl(projectId, assetId, "strip.jpg");
    }
  } catch {
    /* skip on failure */
  }
}

/* -------------------------------------------------------------------------- */
/* Image: thumbnail                                                           */
/* -------------------------------------------------------------------------- */

async function buildImageThumb(
  asset: AssetMeta,
  input: string,
  dir: string,
): Promise<void> {
  const thumbPath = resolve(dir, "thumb.jpg");
  await runFfmpeg([
    "-y",
    "-i",
    input,
    "-vf",
    "scale=320:-2",
    "-frames:v",
    "1",
    "-q:v",
    "3",
    thumbPath,
  ]);
  asset.thumbUrl = mediaUrl(asset.projectId, asset.id, "thumb.jpg");
}

/* -------------------------------------------------------------------------- */
/* Audio: waveform peaks                                                      */
/* -------------------------------------------------------------------------- */

const WAVEFORM_BUCKETS = 1000;
const WAVEFORM_RATE = 8000;

async function buildWaveform(
  asset: AssetMeta,
  input: string,
  dir: string,
  duration: number | undefined,
): Promise<void> {
  // Extract mono s16le PCM at 8kHz to stdout.
  const { stdout } = await runFfmpeg([
    "-i",
    input,
    "-ac",
    "1",
    "-ar",
    String(WAVEFORM_RATE),
    "-f",
    "s16le",
    "-acodec",
    "pcm_s16le",
    "pipe:1",
  ]);

  const sampleCount = Math.floor(stdout.length / 2);
  const peaks: number[] = new Array(WAVEFORM_BUCKETS).fill(0);
  if (sampleCount > 0) {
    const perBucket = Math.max(1, Math.floor(sampleCount / WAVEFORM_BUCKETS));
    for (let b = 0; b < WAVEFORM_BUCKETS; b++) {
      const startSample = b * perBucket;
      if (startSample >= sampleCount) break;
      const endSample = Math.min(startSample + perBucket, sampleCount);
      let peak = 0;
      for (let s = startSample; s < endSample; s++) {
        const v = Math.abs(stdout.readInt16LE(s * 2)) / 32768;
        if (v > peak) peak = v;
      }
      peaks[b] = Math.round(peak * 1000) / 1000;
    }
  }

  const wfPath = resolve(dir, "waveform.json");
  await writeFile(
    wfPath,
    JSON.stringify({ peaks, duration: duration ?? 0 }),
    "utf8",
  );
  asset.waveformUrl = mediaUrl(asset.projectId, asset.id, "waveform.json");
}
