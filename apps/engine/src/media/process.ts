import { writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { runFfmpeg, probe, FFPROBE_PATH } from "./ffmpeg.js";
import { probeKeyframeGap, needsMezzanine, buildMezzanine } from "./keyframes.js";
import { mediaQueue } from "./queue.js";
import {
  getAsset,
  updateAsset,
  listProcessingAssetsUnscoped,
  listAssetsUnscoped,
  getProjectUnscoped,
  type AssetMeta,
} from "../db/repo.js";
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

/* -------------------------------------------------------------------------- */
/* Capture metadata: recordedAt / GPS / device, read from format_tags         */
/* -------------------------------------------------------------------------- */

interface CaptureMetadata {
  recordedAt?: string;
  location?: { lat: number; lon: number; altitude?: number; accuracy?: number };
  device?: { make?: string; model?: string };
}

/**
 * Parse an ISO 6709 compact geographic-position string, e.g.
 * `+40.7330-074.0075+007.938/` (lat, lon, optional altitude). The sign
 * characters ARE the field separators — do not assume fixed field widths.
 */
export function parseIso6709(
  value: string,
): { lat: number; lon: number; altitude?: number } | null {
  const m = /^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?/.exec(
    value.trim(),
  );
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const altitude = m[3] != null ? Number(m[3]) : undefined;
  return {
    lat,
    lon,
    altitude: altitude != null && Number.isFinite(altitude) ? altitude : undefined,
  };
}

/**
 * Read `format.tags` via a dedicated ffprobe call and extract whatever
 * capture metadata is present. Everything here is OPTIONAL — most footage
 * (screen recordings, WhatsApp-reprocessed clips, stock media) carries none of
 * it, and that is expected, not an error. Any failure (missing binary, bad
 * JSON, non-media file) is swallowed: capture metadata must never fail ingest.
 *
 * `creation_time` from ffprobe is UTC (trailing `Z`); we normalize through
 * `Date` and re-emit via `toISOString()` so the stored value is unambiguous
 * regardless of how the source string was formatted.
 */
export async function probeCaptureMetadata(
  filePath: string,
): Promise<CaptureMetadata> {
  const meta: CaptureMetadata = {};
  try {
    const stdout = await new Promise<string>((resolvePromise, reject) => {
      execFile(
        FFPROBE_PATH,
        ["-v", "quiet", "-print_format", "json", "-show_format", filePath],
        { maxBuffer: 8 * 1024 * 1024 },
        (err, out) => {
          if (err) {
            reject(err);
            return;
          }
          resolvePromise(out.toString());
        },
      );
    });
    const data = JSON.parse(stdout);
    const rawTags: Record<string, unknown> = data?.format?.tags ?? {};
    const tags: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawTags)) tags[k.toLowerCase()] = String(v);

    const creationTime = tags["creation_time"];
    if (creationTime) {
      const d = new Date(creationTime);
      if (!Number.isNaN(d.getTime())) meta.recordedAt = d.toISOString();
    }

    /*
     * Apple writes GPS under its own namespace; Android writes the SAME ISO6709
     * string under a bare `location` (sometimes `location-eng`) key. Reading
     * only the Apple tag silently loses every Android clip's position — five
     * clips in the test footage carry `com.android.version` and a generic
     * `location`, and one of them sits 0.7km from a query point yet never
     * appeared in a 5km radius search. A false negative, with nothing to
     * indicate the data had simply never been read.
     */
    const iso6709 =
      tags["com.apple.quicktime.location.iso6709"] ??
      tags["location"] ??
      tags["location-eng"];
    if (iso6709) {
      const parsed = parseIso6709(iso6709);
      /*
       * Reject null island. Android writes +00.0000+000.0000/ as its "no GPS
       * fix" sentinel, which is a real coordinate off the coast of Africa — so
       * an unguarded parse turns "location unknown" into a confident position
       * that would surface in radius searches near 0,0 and skew any future
       * clustering. Genuine footage shot within ~100m of that point is a cost
       * worth paying.
       */
      const isNullIsland =
        parsed != null &&
        Math.abs(parsed.lat) < 0.001 &&
        Math.abs(parsed.lon) < 0.001;
      if (parsed && !isNullIsland) {
        meta.location = { lat: parsed.lat, lon: parsed.lon };
        if (parsed.altitude != null) meta.location.altitude = parsed.altitude;
        const accuracyRaw = tags["com.apple.quicktime.location.accuracy.horizontal"];
        if (accuracyRaw != null) {
          const accuracy = Number(accuracyRaw);
          if (Number.isFinite(accuracy)) meta.location.accuracy = accuracy;
        }
      }
    }

    const make = tags["com.apple.quicktime.make"];
    const model = tags["com.apple.quicktime.model"];
    if (make || model) {
      meta.device = {};
      if (make) meta.device.make = make;
      if (model) meta.device.model = model;
    }
  } catch {
    /* best-effort — see doc comment above */
  }
  return meta;
}

/** Enqueue processing for an asset given the absolute path to its original. */
export function enqueueProcessing(
  projectId: string,
  assetId: string,
  originalPath: string,
  skipAnalysis = false,
): void {
  // Capture the enqueuing user so the background task (which runs OUTSIDE the
  // request's ALS scope) still sees the correct owner for its owner-scoped repo
  // reads/writes (H1). In local mode this is "local" — a transparent no-op.
  const ownerId = currentUserId();
  mediaQueue.push(() =>
    runWithUser(ownerId, () => processAsset(projectId, assetId, originalPath, skipAnalysis)),
  );
}

/**
 * Re-queue uploads a restart interrupted. Call once at boot, after initDb.
 *
 * The media queue is in-memory and, unlike the AI queue, keeps no job table —
 * the asset row IS the record: `ingestAssetBytes` writes it as "processing"
 * before enqueueing, and `processAsset` flips it to ready/error at the end.
 * Anything still "processing" at boot therefore never finished, and without
 * this it stayed that way: a spinner in the panel, no proxy, no analysis,
 * and no error to act on. Processing is a full re-run from the original, so
 * replaying it is safe; a row whose original file is gone becomes an explicit
 * error the user can see rather than a ghost.
 */
export async function resumeProcessingJobs(): Promise<number> {
  let stuck: Array<{ asset: AssetMeta; ownerId: string }>;
  try {
    stuck = await listProcessingAssetsUnscoped();
  } catch (err) {
    console.warn(
      `[lyra-media] could not scan for interrupted uploads: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 0;
  }
  let resumed = 0;
  for (const { asset, ownerId } of stuck) {
    const prefix = "/media/";
    if (!asset.originalUrl.startsWith(prefix)) {
      // No file we can re-read — say so instead of spinning forever.
      asset.status = "error";
      asset.error = "upload interrupted by a restart and the original could not be found";
      await runWithUser(ownerId, () => updateAsset(asset)).catch(() => {});
      continue;
    }
    const originalPath = resolve(MEDIA_DIR, asset.originalUrl.slice(prefix.length));
    mediaQueue.push(() =>
      runWithUser(ownerId, () => processAsset(asset.projectId, asset.id, originalPath)),
    );
    resumed++;
  }
  if (resumed > 0) console.log(`[lyra-media] resumed ${resumed} upload(s) interrupted by a restart`);
  return resumed;
}

async function processAsset(
  projectId: string,
  assetId: string,
  originalPath: string,
  /**
   * Skip the AI stages (transcription, vision, beats, scenes) for this asset.
   *
   * B-roll needs none of them: it is placed and trimmed by hand, not found by
   * semantic search or cut against a transcript. Analysis is the most expensive
   * part of ingest — roughly real-time per clip — so importing a folder of
   * cutaways spends far longer analysing than doing anything the user is
   * waiting on. Probe, proxy and thumbnail still run, which is all a clip needs
   * to be placeable.
   */
  skipAnalysis = false,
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

    // Best-effort: capture time / GPS / device, read from format_tags. Never
    // throws — see probeCaptureMetadata's doc comment.
    const capture = await probeCaptureMetadata(originalPath);
    if (capture.recordedAt) asset.recordedAt = capture.recordedAt;
    if (capture.location) asset.location = capture.location;
    if (capture.device) asset.device = capture.device;

    const dir = assetDir(projectId, assetId);

    if (asset.kind === "video") {
      await buildVideoDerivatives(asset, originalPath, dir, info.hasAudio);
      // A video's audio is worth editing in its own right — detaching it,
      // ducking it, or just seeing where the dialogue sits needs the same peaks
      // an audio asset gets. Without this a detached audio clip draws as a
      // blank bar and the sound is invisible on the timeline.
      if (info.hasAudio) {
        await buildWaveform(asset, originalPath, dir, info.duration);
      }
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
  if (asset.status === "ready" && !skipAnalysis) {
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

  // Proxy: scale to max 1080 height (even dimensions), h264 veryfast crf23,
  // +faststart, aac audio if present.
  //
  // The keyframe interval matters more than the bitrate here. The editor
  // previews a multi-cut timeline by SEEKING one <video> element, and a seek
  // has to decode forward from the preceding keyframe — so at x264's default
  // GOP (~250 frames / ~8s) every cut costs up to eight seconds of decode and
  // the preview shows black until it lands. A jump-cut edit turns that into a
  // blink at every cut. `-g 15` (half a second at 30fps) with scene-cut
  // insertion disabled makes the GOP uniform and seeks effectively instant, at
  // a modest size cost that is irrelevant for a local scratch file.
  const proxyPath = resolve(dir, "proxy.mp4");
  const proxyArgs = [
    "-y",
    "-i",
    input,
    "-vf",
    "scale=-2:'min(1080,ih)'",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-g",
    "15",
    "-keyint_min",
    "15",
    "-sc_threshold",
    "0",
    "-movflags",
    "+faststart",
    "-pix_fmt",
    "yuv420p",
  ];
  if (hasAudio) {
    proxyArgs.push("-c:a", "aac", "-b:a", "192k");
  } else {
    proxyArgs.push("-an");
  }
  proxyArgs.push(proxyPath);
  await runFfmpeg(proxyArgs);
  asset.proxyUrl = mediaUrl(projectId, assetId, "proxy.mp4");

  // Render-safe mezzanine, but ONLY for sources that actually seek badly.
  //
  // Phone HEVC typically carries a keyframe every 3-4 seconds; Remotion seeks
  // per frame, so those sources decode a long way forward for every frame it
  // composites. A full-resolution CFR copy with a keyframe every second fixes
  // that — at the cost of a second full-size file on disk, which is why the
  // earlier unconditional version of this was reverted. Probing first means
  // most footage pays nothing. See media/keyframes.ts for the measurements and
  // for what this is explicitly NOT a fix for (the memory bug).
  //
  // Best-effort throughout: a probe or encode failure leaves the asset
  // perfectly usable via its original, so it must never fail ingest.
  // Probe keyframe spacing now (cheap: packet flags, no decode) but build the
  // copy LATER, at export, and only for clips that made the cut. Phone HEVC
  // almost always probes sparse, so building at ingest meant a full-resolution
  // re-encode of most of a 10 GB upload before the user had picked a single
  // clip — the slowest thing in ingest, spent mostly on footage that never
  // reaches the timeline. See ensureMezzanine / ensureMezzaninesForProject.
  //   LYRA_MEZZANINE=auto  (default) probe now, build at export for placed clips
  //   LYRA_MEZZANINE=ingest         probe and build now (the old behaviour)
  //   LYRA_MEZZANINE=force          build now regardless of the probe
  //   LYRA_MEZZANINE=off            never build
  const mezzMode = (process.env.LYRA_MEZZANINE ?? "auto").toLowerCase();
  if (mezzMode !== "off") {
    try {
      asset.keyframeStats = asset.keyframeStats ?? (await probeKeyframeGap(input));
      if (mezzMode === "force" || (mezzMode === "ingest" && needsMezzanine(asset.keyframeStats))) {
        await buildMezzanineFor(asset, input, dir, hasAudio);
      }
    } catch (err) {
      console.warn(
        `[mezzanine] ${assetId}: probe skipped — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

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

async function buildMezzanineFor(
  asset: AssetMeta,
  input: string,
  dir: string,
  hasAudio: boolean,
): Promise<void> {
  const mezzPath = resolve(dir, "mezzanine.mp4");
  await buildMezzanine(input, mezzPath, hasAudio, asset.fps ?? 30);
  asset.mezzanineUrl = mediaUrl(asset.projectId, asset.id, "mezzanine.mp4");
  const stats = asset.keyframeStats;
  console.log(
    `[mezzanine] ${asset.id}: ` +
      (stats
        ? `keyframe gap ${stats.maxGap.toFixed(2)}s max / ${stats.meanGap.toFixed(2)}s mean over ${stats.probedSeconds.toFixed(1)}s — `
        : "") +
      "built",
  );
}

/**
 * Build the render-safe copy for one asset if it needs one and lacks one.
 * Returns true when a build happened. Best-effort: a failure leaves the asset
 * rendering from its original, exactly as it would have before.
 */
export async function ensureMezzanine(asset: AssetMeta): Promise<boolean> {
  if (asset.kind !== "video" || asset.mezzanineUrl) return false;
  const mode = (process.env.LYRA_MEZZANINE ?? "auto").toLowerCase();
  if (mode === "off") return false;
  const prefix = "/media/";
  if (!asset.originalUrl.startsWith(prefix)) return false;
  const input = resolve(MEDIA_DIR, asset.originalUrl.slice(prefix.length));
  try {
    const stats = asset.keyframeStats ?? (await probeKeyframeGap(input));
    asset.keyframeStats = stats;
    if (mode !== "force" && !needsMezzanine(stats)) return false;
    await buildMezzanineFor(asset, input, assetDir(asset.projectId, asset.id), asset.hasAudio !== false);
    await updateAsset(asset);
    return true;
  } catch (err) {
    console.warn(
      `[mezzanine] ${asset.id}: skipped — ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * Export-time hook: build mezzanines for the video assets actually placed on
 * the timeline (the doc passed in, or the stored one). A one-minute cut from
 * an hour of footage re-encodes the handful of clips in the cut, not the hour.
 */
export async function ensureMezzaninesForProject(
  projectId: string,
  doc?: { tracks: Array<{ items: Array<{ type: string; assetId?: string }> }> },
): Promise<string[]> {
  const project = doc ?? (await getProjectUnscoped(projectId))?.project;
  if (!project) return [];
  const placed = new Set<string>();
  for (const t of project.tracks) {
    for (const i of t.items) if (i.type === "video" && i.assetId) placed.add(i.assetId);
  }
  if (placed.size === 0) return [];
  const built: string[] = [];
  for (const a of await listAssetsUnscoped(projectId)) {
    if (!placed.has(a.id)) continue;
    if (await ensureMezzanine(a)) built.push(a.id);
  }
  return built;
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
