import { Hono } from "hono";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { resolve, extname } from "node:path";
import type { AssetKind } from "@lyra/timeline";
import {
  getProject,
  insertAsset,
  listAssets,
  getAsset,
  deleteAsset,
  nextAssetId,
  type AssetMeta,
} from "../db/repo.js";
import { toAssetJson } from "./asset-json.js";
import { enqueueProcessing } from "./process.js";
import { MEDIA_DIR } from "../paths.js";

/**
 * Asset upload / list / delete. Upload saves the original, inserts a
 * `processing` row, responds immediately, then processes asynchronously.
 */

export const assetsRoute = new Hono();

const VIDEO_EXT = new Set(["mp4", "mov", "webm", "mkv", "avi", "m4v"]);
const AUDIO_EXT = new Set(["mp3", "wav", "m4a", "aac", "ogg", "flac"]);
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

function detectKind(filename: string, mime: string): AssetKind | null {
  const ext = extname(filename).slice(1).toLowerCase();
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (IMAGE_EXT.has(ext)) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("image/")) return "image";
  return null;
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
    const kind = detectKind(filename, file.type || "");
    if (!kind) {
      // Skip unsupported file type; continue with the rest.
      continue;
    }

    const assetId = await nextAssetId(projectId, kind);
    const ext = extname(filename).slice(1).toLowerCase() || "bin";
    const dir = resolve(MEDIA_DIR, projectId, assetId);
    await mkdir(dir, { recursive: true });
    const originalName = `original.${ext}`;
    const originalPath = resolve(dir, originalName);

    const buf = Buffer.from(await file.arrayBuffer());
    await writeFile(originalPath, buf);

    const asset: AssetMeta = {
      id: assetId,
      projectId,
      kind,
      filename,
      status: "processing",
      originalUrl: `/media/${projectId}/${assetId}/${originalName}`,
      createdAt: Date.now(),
    };
    await insertAsset(asset);
    created.push(asset);

    // Fire async processing (does not block the response).
    enqueueProcessing(projectId, assetId, originalPath);
  }

  if (created.length === 0) {
    return c.json({ error: { code: "INVALID_ARGS", message: "No supported files" } }, 400);
  }

  return c.json(created.map(toAssetJson));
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
