import { Hono } from "hono";
import { nanoid } from "nanoid";
import { mkdir, writeFile, rm, copyFile, rename, readFile, stat, readdir, open as openFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { resolve, extname, basename } from "node:path";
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
import { enqueueAnalysis, cancelAnalysis } from "../ai/analyze.js";
import {
  visionIndexState,
  visionIndexReport,
  reindexStaleVision,
} from "../ai/reindex.js";
import { buildCaptionOps, CaptionBuildError } from "../ai/caption-ops.js";
import { planPacing, PacingError } from "../ai/pacing-ops.js";
import { planGradeMatch, GradeError } from "../ai/grade-ops.js";
import { planAudioFixOps } from "../ai/audio-ops.js";
import { planBrandApply } from "../ai/brand-apply-ops.js";
import { brandKitForProject } from "../brand/apply.js";
import type { Transcript } from "../ai/whisper.js";
import { aiQueue } from "../ai/queue.js";
import { MEDIA_DIR, DATA_DIR } from "../paths.js";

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
  return ingestAsset(projectId, filename, mime, initialMeta, (originalPath) =>
    writeFile(originalPath, buf),
  );
}

/**
 * Ingest from a readable stream, writing straight to disk. This is the path
 * for anything large: a 3 GB phone clip must never exist as one Node buffer
 * (which is what the multipart route did, and what fell over first on a
 * 10 GB day of footage).
 */
export async function ingestAssetFromStream(
  projectId: string,
  filename: string,
  stream: Readable,
  mime = "",
  initialMeta?: Partial<AssetMeta>,
): Promise<AssetMeta> {
  return ingestAsset(projectId, filename, mime, initialMeta, async (originalPath) => {
    await pipeline(stream, createWriteStream(originalPath));
  });
}

/**
 * Ingest a file already on this machine's disk (the data/import folder, a
 * cast-intro freeze extracted to a temp dir). Copies — never reads the file
 * into memory. `move` renames instead, for a temp file nobody needs after.
 */
export async function ingestAssetFromPath(
  projectId: string,
  filename: string,
  sourcePath: string,
  mime = "",
  opts: { move?: boolean; initialMeta?: Partial<AssetMeta>; skipAnalysis?: boolean } = {},
): Promise<AssetMeta> {
  return ingestAsset(projectId, filename, mime, opts.initialMeta, async (originalPath) => {
    if (opts.move) {
      try {
        await rename(sourcePath, originalPath);
        return;
      } catch {
        /* cross-device: fall through to copy */
      }
    }
    await copyFile(sourcePath, originalPath);
  }, opts.skipAnalysis === true);
}

/** Shared tail of every ingest: allocate id + dir, `write` the original, insert, enqueue. */
async function ingestAsset(
  projectId: string,
  filename: string,
  mime: string,
  initialMeta: Partial<AssetMeta> | undefined,
  write: (originalPath: string) => Promise<void>,
  skipAnalysis = false,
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
  try {
    await write(originalPath);
  } catch (err) {
    // A half-written original is worse than none: nothing else references
    // this directory yet, so drop it and let the caller see the failure.
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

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
  enqueueProcessing(projectId, assetId, originalPath, skipAnalysis);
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

/**
 * Streaming upload: one file per request, the raw body IS the file. The
 * browser streams a File body without loading it (fetch does), and the engine
 * pipes it to disk without buffering. This is how anything over a few hundred
 * MB gets in; the multipart route below stays for small files and old callers
 * and refuses bodies it would have to hold in memory whole.
 *
 * Headers: `X-Filename` (URI-encoded original name, required), `Content-Type`
 * (the file's MIME, optional — the extension decides when absent).
 */
assetsRoute.put("/:id/assets/stream", async (c) => {
  const projectId = c.req.param("id");
  const row = await getProject(projectId);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const rawName = c.req.header("x-filename");
  if (!rawName) {
    return c.json({ error: { code: "INVALID_ARGS", message: "X-Filename header required" } }, 400);
  }
  let filename: string;
  try {
    filename = decodeURIComponent(rawName);
  } catch {
    filename = rawName;
  }
  const body = c.req.raw.body;
  if (!body) return c.json({ error: { code: "INVALID_ARGS", message: "empty body" } }, 400);
  const mime = (c.req.header("content-type") ?? "").split(";")[0]!.trim();
  try {
    const asset = await ingestAssetFromStream(
      projectId,
      filename,
      Readable.fromWeb(body as never),
      mime === "application/octet-stream" ? "" : mime,
    );
    return c.json(toAssetJson(asset), 201);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("UNSUPPORTED_FILE_TYPE")) {
      return c.json({ error: { code: "UNSUPPORTED_FILE_TYPE", message } }, 415);
    }
    return c.json({ error: { code: "UPLOAD_FAILED", message } }, 500);
  }
});

/* ------------------------------ resumable ---------------------------------- */

/**
 * Resumable, chunked uploads for phones.
 *
 * The streaming route above is one request per file. On Wi-Fi that is fine;
 * on a phone that walks between cells a dropped connection restarts a 3 GB
 * clip from byte zero. Here the client opens an upload, PUTs chunks at
 * explicit offsets, can ask where it got to after a drop, and completes it
 * when the last byte lands — at which point the part file is MOVED into the
 * asset's directory (no second copy) and ingested exactly like any upload.
 *
 *   POST /:id/uploads                      {filename, size, mime} → {uploadId, received}
 *   GET  /:id/uploads/:uploadId            → {received, size}
 *   PUT  /:id/uploads/:uploadId?offset=N   body = chunk bytes → {received}
 *   POST /:id/uploads/:uploadId/complete   → asset
 *
 * Parts live under data/uploads/<uploadId>.part with a sidecar .json. An
 * offset that is not exactly the bytes received so far is refused with the
 * real offset, so a retried chunk never double-writes.
 */
const UPLOADS_DIR = resolve(DATA_DIR, "uploads");
/** Parts nobody has touched for this long are swept at boot. */
const STALE_UPLOAD_MS = 48 * 60 * 60 * 1000;

interface UploadMeta {
  uploadId: string;
  projectId: string;
  filename: string;
  size: number;
  mime: string;
  createdAt: number;
}

function partPath(uploadId: string): string {
  return resolve(UPLOADS_DIR, `${uploadId}.part`);
}
function metaPath(uploadId: string): string {
  return resolve(UPLOADS_DIR, `${uploadId}.json`);
}
function safeUploadId(raw: string): string | null {
  return /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : null;
}
async function readUploadMeta(uploadId: string): Promise<UploadMeta | null> {
  try {
    return JSON.parse(await readFile(metaPath(uploadId), "utf8")) as UploadMeta;
  } catch {
    return null;
  }
}
async function receivedBytes(uploadId: string): Promise<number> {
  try {
    return (await stat(partPath(uploadId))).size;
  } catch {
    return 0;
  }
}

/** Remove abandoned part files. Best-effort, called once at boot. */
export async function sweepStaleUploads(now = Date.now()): Promise<number> {
  let removed = 0;
  try {
    await mkdir(UPLOADS_DIR, { recursive: true });
    for (const name of await readdir(UPLOADS_DIR)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      const meta = await readUploadMeta(id);
      let lastTouch = meta?.createdAt ?? 0;
      try {
        lastTouch = Math.max(lastTouch, (await stat(partPath(id))).mtimeMs);
      } catch {
        /* no part yet */
      }
      if (now - lastTouch > STALE_UPLOAD_MS) {
        await rm(partPath(id), { force: true }).catch(() => {});
        await rm(metaPath(id), { force: true }).catch(() => {});
        removed++;
      }
    }
  } catch {
    /* sweeping is a courtesy */
  }
  return removed;
}

assetsRoute.post("/:id/uploads", async (c) => {
  const projectId = c.req.param("id");
  if (!(await getProject(projectId))) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  let body: { filename?: string; size?: number; mime?: string } = {};
  try {
    body = await c.req.json();
  } catch {
    /* fall through */
  }
  const filename = String(body.filename ?? "").trim();
  const size = Number(body.size);
  if (!filename || !Number.isFinite(size) || size <= 0) {
    return c.json({ error: { code: "INVALID_ARGS", message: "filename and size required" } }, 400);
  }
  if (!detectKind(filename, String(body.mime ?? ""))) {
    return c.json({ error: { code: "UNSUPPORTED_FILE_TYPE", message: `UNSUPPORTED_FILE_TYPE: ${filename}` } }, 415);
  }
  await mkdir(UPLOADS_DIR, { recursive: true });
  const uploadId = nanoid(21);
  const meta: UploadMeta = {
    uploadId,
    projectId,
    filename,
    size,
    mime: String(body.mime ?? ""),
    createdAt: Date.now(),
  };
  await writeFile(metaPath(uploadId), JSON.stringify(meta), "utf8");
  await writeFile(partPath(uploadId), Buffer.alloc(0));
  return c.json({ uploadId, received: 0, size }, 201);
});

assetsRoute.get("/:id/uploads/:uploadId", async (c) => {
  const uploadId = safeUploadId(c.req.param("uploadId"));
  const meta = uploadId ? await readUploadMeta(uploadId) : null;
  if (!uploadId || !meta || meta.projectId !== c.req.param("id")) {
    return c.json({ error: { code: "NOT_FOUND", message: "Upload not found" } }, 404);
  }
  return c.json({ uploadId, received: await receivedBytes(uploadId), size: meta.size });
});

assetsRoute.put("/:id/uploads/:uploadId", async (c) => {
  const uploadId = safeUploadId(c.req.param("uploadId"));
  const meta = uploadId ? await readUploadMeta(uploadId) : null;
  if (!uploadId || !meta || meta.projectId !== c.req.param("id")) {
    return c.json({ error: { code: "NOT_FOUND", message: "Upload not found" } }, 404);
  }
  const offset = Number(c.req.query("offset") ?? NaN);
  const received = await receivedBytes(uploadId);
  if (!Number.isFinite(offset) || offset !== received) {
    // The client is ahead or behind us (a retried chunk, a lost reply). Tell
    // it where we really are; it resumes from there. Nothing is written.
    return c.json({ error: { code: "OFFSET_MISMATCH", message: `expected offset ${received}` }, received }, 409);
  }
  const body = c.req.raw.body;
  if (!body) return c.json({ error: { code: "INVALID_ARGS", message: "empty chunk" } }, 400);
  const fh = await openFile(partPath(uploadId), "a");
  try {
    await pipeline(Readable.fromWeb(body as never), fh.createWriteStream());
  } finally {
    await fh.close().catch(() => {});
  }
  const now = await receivedBytes(uploadId);
  if (now > meta.size) {
    await rm(partPath(uploadId), { force: true }).catch(() => {});
    await rm(metaPath(uploadId), { force: true }).catch(() => {});
    return c.json({ error: { code: "TOO_LARGE", message: "more bytes than declared" } }, 400);
  }
  return c.json({ received: now, size: meta.size });
});

assetsRoute.post("/:id/uploads/:uploadId/complete", async (c) => {
  const projectId = c.req.param("id");
  const uploadId = safeUploadId(c.req.param("uploadId"));
  const meta = uploadId ? await readUploadMeta(uploadId) : null;
  if (!uploadId || !meta || meta.projectId !== projectId) {
    return c.json({ error: { code: "NOT_FOUND", message: "Upload not found" } }, 404);
  }
  const received = await receivedBytes(uploadId);
  if (received !== meta.size) {
    return c.json(
      { error: { code: "INCOMPLETE", message: `received ${received} of ${meta.size} bytes` }, received },
      409,
    );
  }
  try {
    const asset = await ingestAssetFromPath(projectId, meta.filename, partPath(uploadId), meta.mime, { move: true });
    await rm(metaPath(uploadId), { force: true }).catch(() => {});
    await rm(partPath(uploadId), { force: true }).catch(() => {});
    return c.json(toAssetJson(asset), 201);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "UPLOAD_FAILED", message } }, 500);
  }
});

/** Multipart bodies larger than this are refused — use the streaming route. */
const MULTIPART_MAX_BYTES = 256 * 1024 * 1024;

assetsRoute.post("/:id/assets", async (c) => {
  const projectId = c.req.param("id");
  const row = await getProject(projectId);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);

  // parseBody buffers the entire multipart body in memory. Refuse anything
  // that would hold a large clip as one Buffer rather than fall over mid-way.
  const declared = Number(c.req.header("content-length") ?? 0);
  if (declared > MULTIPART_MAX_BYTES) {
    return c.json(
      {
        error: {
          code: "BODY_TOO_LARGE",
          message: `Multipart upload is ${(declared / 1024 ** 2).toFixed(0)} MB; use PUT /assets/stream (one file per request) for large media.`,
        },
      },
      413,
    );
  }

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

/* --------------------------- audio leveling ------------------------------ */

/**
 * Re-run per-span audio leveling (ai/audio-ops.ts) over the CURRENT timeline
 * and return the ops (clean/fix + useFixedAudio + per-item volume patches),
 * same "return ops, don't apply them" contract as /captions/plan,
 * /pacing/plan and /grade/plan — the caller posts them through /ops/batch so
 * leveling lands as one undo.
 *
 * This used to only run once, as a stage inside `draft/build` — so a clip
 * appended to the timeline after the draft was built played at whatever
 * level its own source recorded (measured on a real export: act one at
 * -14.44 LUFS, act two at -21.63 LUFS after a post-draft addition, a 7dB
 * cliff at the join). Exposing the same planner as its own route makes
 * leveling re-runnable any time the timeline changes — same idea as
 * /captions/plan's onlyGaps default: pressing it again should extend
 * coverage to what's new, not redo work that already measured correctly.
 * planAudioFixOps only emits an op when a clip's fixed/useFixedAudio state or
 * measured span volume actually needs to change (see its "near-no-op" and
 * "already uses fixed audio" skips), so re-running this over an unchanged
 * timeline returns no ops rather than reapplying identical corrections.
 */
assetsRoute.post("/:id/audio/level/plan", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const body = await c.req
    .json<{ masterLoudness?: boolean }>()
    .catch(() => ({}) as Record<string, never>);
  const assets = await listAssets(projectId);
  const result = await planAudioFixOps(projectId, project.project, assets, {
    masterLoudness: body.masterLoudness,
  });
  return c.json(result);
});

/* ------------------------------- captions -------------------------------- */

/**
 * Build the caption items for a project's placed transcripts and return them as
 * ops — the same ops the `addCaptions` MCP tool applies (shared builder in
 * ai/caption-ops.ts), including brand/persona style precedence and per-speaker
 * styles.
 *
 * Returns ops instead of applying them so the editor can post them through
 * `/ops/batch`, which puts captions in the normal undo history and updates the
 * client's project state the same way every other edit does.
 *
 * IDEMPOTENCY (this is the button behind the editor's "Captions" action, so it
 * WILL be pressed more than once on the same project — after a clip is added,
 * after a retry, or just because the user clicked it twice): this route used
 * to rebuild captions for the entire timeline unconditionally, so a second
 * call stacked a full second set on top of the first with no notion of what
 * already existed (observed on a real project: 24 -> 76 captions, 27
 * overlapping pairs). Gap-filling is now the DEFAULT — a call with no
 * `replace`/`onlyGaps` flags only captions stretches that have no caption
 * yet, which is safe to press repeatedly and never touches a caption the user
 * hand-edited. Pass `replace:true` to explicitly discard every existing
 * caption and rebuild from scratch (the destructive option — never the
 * default, because it silently eats hand edits); pass `onlyGaps:false`
 * (without `replace`) only if a caller genuinely wants the old
 * stack-everything behaviour.
 */
assetsRoute.post("/:id/captions/plan", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const body = await c.req.json<{
    style?: string | Record<string, unknown>;
    trackId?: string;
    maxWordsPerCaption?: number;
    /** Delete the project's existing caption items before adding the new ones.
     *  Destructive — discards hand-edited captions. Takes precedence over
     *  `onlyGaps`. Not the default; see the route doc above. */
    replace?: boolean;
    /** "reference" forces the reference palette over an attached brand kit. */
    styleFrom?: "auto" | "reference" | "brand";
    /**
     * Caption only stretches that have none yet, leaving existing captions
     * untouched — the complement of `replace`. This is what services a clip
     * added or extended after the first pass, or one whose transcription only
     * succeeded on a retry, without rebuilding the whole timeline.
     *
     * DEFAULT: true whenever `replace` is not set — see the route doc above.
     * Pass `onlyGaps:false` explicitly to force the legacy stack-everything
     * behaviour instead.
     */
    onlyGaps?: boolean;
  }>().catch(() => ({}) as Record<string, never>);

  // `replace` clears every caption first, so gap-filtering afterwards would
  // have nothing to filter against. Treat replace as the stronger intent.
  // Otherwise default to gap-filling (onlyGaps !== false) so a re-run — the
  // common case, not the exception — is idempotent by default rather than by
  // opt-in. See the route doc above for why the old "additive unless asked"
  // default was the bug.
  const onlyGaps = body.replace === true ? false : body.onlyGaps !== false;

  // Captions are additive, so running this twice stacks duplicates on top of
  // each other. Report what is already there so the caller can decide, and
  // offer `replace` to clear them in the same undo-able batch.
  const existing = project.project.tracks
    .flatMap((t) => t.items)
    .filter((i) => i.type === "caption")
    .map((i) => i.id);

  try {
    const built = await buildCaptionOps({
      projectId,
      project: project.project,
      assets: await listAssets(projectId),
      style: body.style,
      trackId: body.trackId,
      maxWordsPerCaption: body.maxWordsPerCaption,
      styleFrom: body.styleFrom,
      onlyGaps,
    });
    const removeOps =
      body.replace && existing.length > 0
        ? [{ op: "deleteItems", args: { itemIds: existing } as Record<string, unknown> }]
        : [];
    return c.json({
      // Removals first so the replace lands as one atomic batch.
      ops: [...removeOps, ...built.ops],
      count: built.count,
      speakers: built.speakers,
      styleSource: built.styleSource,
      existingCaptions: existing.length,
      replaced: removeOps.length > 0 ? existing.length : 0,
      onlyGaps,
      // Clips that produced nothing because they have no transcript. Silently
      // dropping these made a partial run look like a complete one.
      skippedNoTranscript: built.skippedNoTranscript,
      skippedAlreadyCaptioned: built.skippedAlreadyCaptioned,
      // Pure text-based scoring (packages/timeline/caption-emphasis.ts) — no
      // model, no network — surfaced so the UI can say "N key moments found".
      emphasisHighlights: built.emphasisHighlights,
    });
  } catch (err) {
    if (err instanceof CaptionBuildError) {
      return c.json({ error: { code: err.code, message: err.message } }, 422);
    }
    throw err;
  }
});

/* ----------------------------- brand pass -------------------------------- */

/**
 * Apply the project's brand kit over an existing edit: recolour captions/titles
 * to brand colours and set the brand typeface, leaving every reference-derived
 * choice (size, position, timing, karaoke windowing, stroke width, per-word
 * variation) untouched.
 *
 * This is the second step of the reference-then-brand workflow, which is why it
 * is an explicit action rather than a style-precedence rule — see
 * ai/brand-apply-ops.ts. Returns ops so it lands as a single undo.
 */
assetsRoute.post("/:id/brand/apply/plan", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const kit = await brandKitForProject(projectId).catch(() => null);
  if (!kit) {
    return c.json(
      {
        error: {
          code: "NO_BRAND_KIT",
          message: "No brand kit attached to this project.",
        },
      },
      422,
    );
  }
  const body = await c.req
    .json<{ includeText?: boolean }>()
    .catch(() => ({}) as Record<string, never>);
  const plan = planBrandApply(project.project, kit, {
    includeText: body.includeText,
  });
  if (plan.ops.length === 0) {
    return c.json(
      {
        error: {
          code: "NOTHING_TO_RESTYLE",
          message: "No captions or titles on the timeline to apply the brand to.",
        },
      },
      422,
    );
  }
  return c.json({ ...plan, brandName: kit.name });
});

/* -------------------------------- pacing --------------------------------- */

/**
 * Plan a retime of the timeline toward the reference video's cutting rhythm.
 * Returns ops (not applied) so the editor can post them to /ops/batch and the
 * whole retime lands as a single undo — same contract as /captions/plan.
 */
assetsRoute.post("/:id/pacing/plan", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const assets = await listAssets(projectId);
  const body = await c.req
    .json<{ assetId?: string; tolerance?: number; minClipSeconds?: number }>()
    .catch(() => ({}) as Record<string, never>);
  const reference = body.assetId
    ? assets.find((a) => a.id === body.assetId)
    : assets.find((a) => a.isReference && Array.isArray(a.sceneCuts));
  if (!reference) {
    return c.json(
      {
        error: {
          code: "NO_REFERENCE",
          message: "No analyzed reference video on this project — mark one and run analysis.",
        },
      },
      422,
    );
  }
  try {
    const plan = planPacing({
      project: project.project,
      assets,
      reference,
      tolerance: body.tolerance,
      minClipSeconds: body.minClipSeconds,
    });
    return c.json({ ...plan, referenceFilename: reference.filename });
  } catch (err) {
    if (err instanceof PacingError) {
      return c.json({ error: { code: err.code, message: err.message } }, 422);
    }
    throw err;
  }
});

/* --------------------------------- grade ---------------------------------- */

/**
 * Plan a colour-grade match toward the reference video's look. Sibling to
 * /pacing/plan: same reference-lookup contract, same "return ops, don't apply
 * them" contract, so the whole grade lands as one undo through /ops/batch.
 */
assetsRoute.post("/:id/grade/plan", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const assets = await listAssets(projectId);
  const body = await c.req
    .json<{ assetId?: string; tolerance?: number }>()
    .catch(() => ({}) as Record<string, never>);
  const reference = body.assetId
    ? assets.find((a) => a.id === body.assetId)
    : assets.find((a) => a.isReference);
  if (!reference) {
    return c.json(
      {
        error: {
          code: "NO_REFERENCE",
          message: "No reference video on this project — mark one first.",
        },
      },
      422,
    );
  }
  try {
    const plan = await planGradeMatch({
      project: project.project,
      assets,
      reference,
      tolerance: body.tolerance,
    });
    return c.json({ ...plan, referenceFilename: reference.filename });
  } catch (err) {
    if (err instanceof GradeError) {
      return c.json({ error: { code: err.code, message: err.message } }, 422);
    }
    throw err;
  }
});

/* ------------------------ processing (re-run) ---------------------------- */

/**
 * Re-run media processing (probe → proxy/thumb/waveform) for one asset.
 *
 * `process.ts` sets `status = "error"` when it cannot even probe the file, and
 * nothing retries it — the asset is stranded, and the UI has no way to move it
 * forward. This lets a transient failure (a locked file, a half-copied upload,
 * a missing ffprobe) be retried without re-uploading. Analysis is re-enqueued
 * automatically afterwards, as it is on first upload.
 */
assetsRoute.post("/:id/assets/:assetId/reprocess", async (c) => {
  const projectId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const asset = await getAsset(projectId, assetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);
  const originalPath = originalPathForAsset(asset);
  if (!originalPath) {
    return c.json(
      { error: { code: "NO_SOURCE", message: "Asset has no resolvable original file" } },
      422,
    );
  }
  asset.status = "processing";
  asset.error = undefined;
  await updateAsset(asset);
  broadcast(projectId, { type: "asset:update", projectId, asset: toAssetJson(asset) });
  enqueueProcessing(projectId, assetId, originalPath);
  return c.json({ queued: true, asset: toAssetJson(asset) });
});

/* ------------------------ analysis (re-run) ------------------------------ */

/**
 * Re-run full AI analysis (transcription → diarization → vision) for one asset.
 *
 * Analysis otherwise runs exactly once, right after upload (`media/process.ts`),
 * so a run that failed for a transient reason — a model that could not be
 * downloaded, say — leaves the asset permanently without a transcript and the
 * only recovery is re-uploading the file. This makes that recoverable.
 *
 * Queued on the AI queue (concurrency 1) and answered immediately; watch for
 * `asset:update` broadcasts to see `analysis.transcription` go pending → done.
 */
assetsRoute.post("/:id/assets/:assetId/analyze", async (c) => {
  const projectId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const asset = await getAsset(projectId, assetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);
  await enqueueAnalysis(projectId, assetId);
  return c.json({ queued: true, assetId, pending: aiQueue.pending });
});

/**
 * Stop analysis for this project and forget what was queued.
 *
 * The counterpart to `analyze-missing`. Analysis is a concurrency-1 queue of
 * long native jobs, so a folder import can leave hours of work in flight with
 * no way to call it off — and because `ai_jobs` is replayed at boot, killing
 * the process does not cancel it either. The clip currently executing is
 * allowed to finish; everything behind it is dropped.
 */
assetsRoute.post("/:id/assets/cancel-analysis", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const result = await cancelAnalysis(projectId);
  return c.json(result);
});

/**
 * Assets no item on the timeline references.
 *
 * Imports accumulate — 77 clips came in for one edit and 44 were used — and
 * nothing in the app distinguishes "footage I chose" from "footage I looked at
 * and rejected". That matters as soon as a project is archived, moved, or
 * handed over, and it is what Premiere's Project Manager exists for.
 *
 * Read-only: it reports bytes and ids, and deletes nothing. Removing media is
 * not reversible, and an asset absent from the timeline today may be the one
 * you reach for tomorrow.
 */
assetsRoute.get("/:id/assets/unused", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const used = new Set<string>();
  for (const track of project.project.tracks) {
    for (const item of track.items) {
      const assetId = (item as { assetId?: string }).assetId;
      if (assetId) used.add(assetId);
    }
  }
  const assets = await listAssets(projectId);
  const unused = assets.filter((a) => !used.has(a.id));
  const bytesFor = async (a: (typeof assets)[number]) => {
    let total = 0;
    for (const rel of [a.originalUrl, a.proxyUrl, a.mezzanineUrl]) {
      if (!rel) continue;
      try {
        const st = await stat(resolve(MEDIA_DIR, projectId, a.id, basename(rel)));
        total += st.size;
      } catch {
        /* a missing derivative is not an error here */
      }
    }
    return total;
  };
  const rows = await Promise.all(
    unused.map(async (a) => ({
      id: a.id,
      filename: a.filename,
      kind: a.kind,
      durationSeconds: a.duration,
      bytes: await bytesFor(a),
    })),
  );
  return c.json({
    unused: rows.sort((x, y) => y.bytes - x.bytes),
    unusedCount: rows.length,
    totalCount: assets.length,
    reclaimableBytes: rows.reduce((sum, r) => sum + r.bytes, 0),
  });
});

/**
 * Bulk companion to the above: re-analyze every asset in a project whose
 * analysis is incomplete — never ran, or previously failed/skipped.
 *
 * Covers both halves of the pipeline, because either can fail independently:
 * speech (no transcript on an audio-bearing asset) and vision (no tags on a
 * video or image). An image whose frame tagging failed has no other recovery
 * path — it is not audio-bearing, so a transcript-only sweep would skip it
 * forever. `?force=1` re-runs everything regardless.
 *
 * Also picks up assets whose frame embeddings came from a superseded vision
 * model — they look analyzed but are unusable for visual search. See
 * `/assets/reindex-vision` below for that case on its own.
 *
 * Assets stuck in `status: "error"` are skipped: they never probed, so there is
 * nothing to analyze. Use the reprocess route above to revive those first.
 */
assetsRoute.post("/:id/assets/analyze-missing", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const force = c.req.query("force") === "1";
  const assets = await listAssets(projectId);
  const targets = assets.filter((a) => {
    if (a.status !== "ready") return false;
    if (force) return true;
    const wantsSpeech =
      (a.kind === "video" && a.hasAudio !== false) || a.kind === "audio";
    const needsSpeech = wantsSpeech && a.transcript == null;
    const wantsVision = a.kind === "video" || a.kind === "image";
    const needsVision = wantsVision && (a.tags == null || a.tags.length === 0);
    // Palette is its own stage (it drives reference-based caption styling), so
    // an asset that is tagged but has no palette still needs a pass.
    const needsPalette = wantsVision && a.palette == null;
    // Motion is its own stage too (pacing depends on it).
    const needsMotion = a.kind === "video" && a.motion == null;
    // Frame embeddings from a superseded vision model are not "missing" — the
    // asset has tags and looks analyzed — but they are unusable for search, and
    // nothing else would ever bring this asset back through the pipeline.
    const needsReindex = visionIndexState(a) === "stale";
    return needsSpeech || needsVision || needsPalette || needsMotion || needsReindex;
  });
  // Analysis is a concurrency-1 queue running at roughly real time per clip, so
  // ORDER is the whole experience: a library of 100 imports means the three
  // clips actually in the cut can sit behind ninety-seven that are not. Assets
  // placed on the timeline go first, earliest use first, so the work arrives in
  // the order the video plays. Unplaced assets still run, just last.
  const placedAssetIds = new Map<string, number>();
  for (const track of project.project.tracks) {
    for (const item of track.items) {
      const assetId = (item as { assetId?: string }).assetId;
      if (!assetId) continue;
      const at = placedAssetIds.get(assetId);
      if (at === undefined || item.start < at) placedAssetIds.set(assetId, item.start);
    }
  }
  targets.sort((a, b) => {
    const pa = placedAssetIds.get(a.id);
    const pb = placedAssetIds.get(b.id);
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;
    return 0;
  });

  // Report what this call actually started — assets already queued or running
  // are skipped, so echoing every target would overstate the work.
  const queued: string[] = [];
  const alreadyQueued: string[] = [];
  for (const a of targets) {
    // Analysis skips stages already marked "done", so `force` has to clear the
    // markers rather than pass a flag — that also survives a restart, since the
    // resumed job reads the same (now cleared) state.
    if (force && a.analysis) {
      a.analysis = {};
      await updateAsset(a);
    }
    if (await enqueueAnalysis(projectId, a.id)) queued.push(a.id);
    else alreadyQueued.push(a.id);
  }
  return c.json({
    queued,
    count: queued.length,
    alreadyQueued: alreadyQueued.length,
    pending: aiQueue.pending,
  });
});

/**
 * Re-index assets whose frame embeddings came from a superseded vision model.
 *
 * Distinct from analyze-missing: these assets are not missing anything, their
 * embeddings are simply in a different space than the one queries are embedded
 * in, so visual search skips them. Nothing else would ever bring them back
 * through the pipeline, which is why this needs its own trigger rather than
 * waiting for a re-upload.
 *
 * GET reports the index state without changing anything; POST queues the work.
 * Both are owner-scoped via getProject/listAssets.
 */
assetsRoute.get("/:id/assets/vision-index", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  return c.json(await visionIndexReport(projectId));
});

assetsRoute.post("/:id/assets/reindex-vision", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const res = await reindexStaleVision(projectId, {
    includeUnindexed: c.req.query("includeUnindexed") === "1",
  });
  return c.json({ ...res, count: res.queued.length, pending: aiQueue.pending });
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
  }, `Identifying speakers · ${asset.id}`);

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
