import { nanoid } from "nanoid";
import { resolve } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { getClient } from "../db/client.js";
import { getProject, getAsset, listAssets, type AssetMeta } from "../db/repo.js";
import { ingestAssetBytes } from "../media/assets.js";
import { runFfmpeg } from "../media/ffmpeg.js";
import { MEDIA_DIR, PORT } from "../paths.js";
import type { AssetRef } from "../render/input-props.js";

/**
 * Thumbnail studio persistence + media helpers (Wave 8H).
 *
 * A thumbnail is a saved single-frame Lyra doc (id, project_id, name, doc,
 * updated_at). This module owns:
 *   - the `thumbnails` table (lazy CREATE TABLE IF NOT EXISTS, like
 *     services/checkpoints.ts, to stay additive & conflict-free)
 *   - CRUD over that table
 *   - `extractFrame`: full-res ffmpeg grab of a video/image asset at t → a NEW
 *     image asset (via ingestAssetBytes)
 *   - `buildBackgroundAsset`: pre-render solid/gradient/blurred-frame PNGs to a
 *     NEW image asset (compositions are read-only, so backgrounds are baked)
 *   - `assetMapFor`: build the {assetId: AssetRef} map renderDocStill needs.
 */

/* ------------------------------ table create ------------------------------ */

let tableReady: Promise<void> | null = null;

function ensureTable(): Promise<void> {
  if (tableReady) return tableReady;
  tableReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS thumbnails (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        doc TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_thumbnails_project
       ON thumbnails (project_id, updated_at DESC)`,
    );
  })();
  tableReady.catch(() => {
    tableReady = null;
  });
  return tableReady;
}

/* --------------------------------- types ---------------------------------- */

export interface ThumbnailMeta {
  id: string;
  projectId: string;
  name: string;
  updatedAt: number;
}

export interface ThumbnailRow extends ThumbnailMeta {
  /** The single-frame Lyra Project doc (parsed JSON). */
  doc: unknown;
}

function rowToMeta(r: Record<string, unknown>): ThumbnailMeta {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    name: String(r.name),
    updatedAt: Number(r.updated_at),
  };
}

/* --------------------------------- CRUD ----------------------------------- */

export async function listThumbnails(projectId: string): Promise<ThumbnailMeta[]> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT id, project_id, name, updated_at FROM thumbnails
          WHERE project_id = ? ORDER BY updated_at DESC, id DESC`,
    args: [projectId],
  });
  return res.rows.map((r) => rowToMeta(r as Record<string, unknown>));
}

export async function getThumbnail(
  projectId: string,
  thumbnailId: string,
): Promise<ThumbnailRow | null> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM thumbnails WHERE id = ? AND project_id = ?`,
    args: [thumbnailId, projectId],
  });
  const r = res.rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    ...rowToMeta(r),
    doc: JSON.parse(String(r.doc)),
  };
}

export async function createThumbnail(
  projectId: string,
  name: string,
  doc: unknown,
): Promise<ThumbnailMeta> {
  await ensureTable();
  const db = getClient();
  const meta: ThumbnailMeta = {
    id: `thumb_${nanoid(10)}`,
    projectId,
    name: name.trim() || "Untitled thumbnail",
    updatedAt: Date.now(),
  };
  await db.execute({
    sql: `INSERT INTO thumbnails (id, project_id, name, doc, updated_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [meta.id, projectId, meta.name, JSON.stringify(doc), meta.updatedAt],
  });
  return meta;
}

export async function updateThumbnail(
  projectId: string,
  thumbnailId: string,
  patch: { name?: string; doc?: unknown },
): Promise<ThumbnailMeta | null> {
  await ensureTable();
  const existing = await getThumbnail(projectId, thumbnailId);
  if (!existing) return null;
  const name = patch.name?.trim() || existing.name;
  const doc = patch.doc !== undefined ? patch.doc : existing.doc;
  const updatedAt = Date.now();
  const db = getClient();
  await db.execute({
    sql: `UPDATE thumbnails SET name = ?, doc = ?, updated_at = ?
          WHERE id = ? AND project_id = ?`,
    args: [name, JSON.stringify(doc), updatedAt, thumbnailId, projectId],
  });
  return { id: thumbnailId, projectId, name, updatedAt };
}

export async function deleteThumbnail(
  projectId: string,
  thumbnailId: string,
): Promise<boolean> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `DELETE FROM thumbnails WHERE id = ? AND project_id = ?`,
    args: [thumbnailId, projectId],
  });
  return res.rowsAffected > 0;
}

/**
 * Remove all thumbnails for a project (project-deletion hygiene). Not yet wired
 * into repo.deleteProject (owned by another agent); callable when that lands.
 */
export async function deleteProjectThumbnails(projectId: string): Promise<void> {
  await ensureTable();
  const db = getClient();
  await db.execute({
    sql: `DELETE FROM thumbnails WHERE project_id = ?`,
    args: [projectId],
  });
}

/* ------------------------------ media helpers ----------------------------- */

/** Map an asset's originalUrl (`/media/{p}/{a}/original.ext`) to a real path. */
function originalPathFor(asset: AssetMeta): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

/** Turn a relative `/media/...` URL into an absolute self-served http URL. */
function absoluteMediaUrl(relOrAbs: string): string {
  if (/^https?:\/\//i.test(relOrAbs) || relOrAbs.startsWith("file:")) {
    return relOrAbs;
  }
  const path = relOrAbs.startsWith("/") ? relOrAbs : `/${relOrAbs}`;
  return `http://localhost:${PORT}${path}`;
}

/**
 * Build the {assetId: AssetRef} map renderDocStill needs, for every asset in a
 * project (uses ORIGINAL files, like the export path). Thumbnails only reference
 * project assets, so this map always covers them.
 */
export async function assetMapFor(
  projectId: string,
): Promise<Record<string, AssetRef>> {
  const rows = await listAssets(projectId);
  const map: Record<string, AssetRef> = {};
  for (const a of rows) {
    map[a.id] = {
      src: absoluteMediaUrl(a.originalUrl),
      width: a.width,
      height: a.height,
      duration: a.duration,
      kind: a.kind,
    };
  }
  return map;
}

/**
 * Extract a full-resolution frame from a video (or copy an image) at `tSeconds`
 * and ingest it as a NEW image asset. Returns the created asset.
 */
export async function extractFrame(
  projectId: string,
  assetId: string,
  tSeconds: number,
): Promise<AssetMeta> {
  const asset = await getAsset(projectId, assetId);
  if (!asset) throw new Error(`ASSET_NOT_FOUND: ${assetId}`);
  const input = originalPathFor(asset);
  if (!input) throw new Error(`ASSET_PATH_UNRESOLVED: ${assetId}`);

  const t = Math.max(0, Number.isFinite(tSeconds) ? tSeconds : 0);
  const dir = await mkdtemp(resolve(tmpdir(), "lyra-frame-"));
  const outPath = resolve(dir, "frame.png");
  try {
    if (asset.kind === "image") {
      // Just re-encode/copy the image to PNG at full res.
      await runFfmpeg(["-y", "-i", input, "-frames:v", "1", outPath]);
    } else {
      // Accurate seek (input -ss for speed, then re-decode 1 frame at full res).
      await runFfmpeg([
        "-y",
        "-ss",
        t.toFixed(3),
        "-i",
        input,
        "-frames:v",
        "1",
        "-q:v",
        "2",
        outPath,
      ]);
    }
    const png = await readFile(outPath);
    const base = asset.filename.replace(/\.[^.]+$/, "");
    const name = `${base}-frame-${t.toFixed(1)}s.png`;
    return await ingestAssetBytes(projectId, name, png, "image/png");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/* --------------------------- background baking ---------------------------- */

export type BackgroundMode = "solid" | "gradient" | "blurred-frame" | "frame";

export interface BackgroundSpec {
  mode: BackgroundMode;
  width: number;
  height: number;
  /** For solid/gradient. */
  color?: string;
  color2?: string;
  /** For gradient: 0=vertical(top→bottom), 90=horizontal, etc. */
  angle?: number;
  /** For blurred-frame: the source image/frame asset id + blur strength. */
  frameAssetId?: string;
  blur?: number;
}

/** Normalize a #rgb/#rrggbb to ffmpeg's 0xRRGGBB form. */
function ffColor(hex: string | undefined, fallback: string): string {
  const h = (hex ?? fallback).trim();
  const m = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(h);
  if (!m) return fallback.replace("#", "0x");
  let v = m[1]!;
  if (v.length === 3) v = v.split("").map((c) => c + c).join("");
  return `0x${v}`;
}

/**
 * Pre-render a background PNG for a thumbnail and ingest it as a NEW image
 * asset. Backgrounds are baked (not composited live) because the read-only
 * compositions have no gradient/full-canvas primitive.
 */
export async function buildBackgroundAsset(
  projectId: string,
  spec: BackgroundSpec,
): Promise<AssetMeta> {
  const { width: w, height: h } = spec;
  const dir = await mkdtemp(resolve(tmpdir(), "lyra-bg-"));
  const outPath = resolve(dir, "bg.png");
  try {
    if (spec.mode === "solid") {
      const c = ffColor(spec.color, "#0b0b12");
      await runFfmpeg([
        "-y",
        "-f",
        "lavfi",
        "-i",
        `color=c=${c}:s=${w}x${h}`,
        "-frames:v",
        "1",
        outPath,
      ]);
    } else if (spec.mode === "gradient") {
      const c0 = ffColor(spec.color, "#1a1030");
      const c1 = ffColor(spec.color2 ?? spec.color, "#0b0b12");
      const angle = spec.angle ?? 90;
      // lavfi `gradients` blends c0→c1 with a direction from x0y0→x1y1.
      const rad = (angle * Math.PI) / 180;
      const x1 = Math.round((Math.cos(rad) * 0.5 + 0.5) * w);
      const y1 = Math.round((Math.sin(rad) * 0.5 + 0.5) * h);
      const x0 = w - x1;
      const y0 = h - y1;
      await runFfmpeg([
        "-y",
        "-f",
        "lavfi",
        "-i",
        `gradients=s=${w}x${h}:c0=${c0}:c1=${c1}:x0=${x0}:y0=${y0}:x1=${x1}:y1=${y1}`,
        "-frames:v",
        "1",
        outPath,
      ]);
    } else if (spec.mode === "blurred-frame" || spec.mode === "frame") {
      if (!spec.frameAssetId) throw new Error("BACKGROUND_NEEDS_FRAME");
      const asset = await getAsset(projectId, spec.frameAssetId);
      if (!asset) throw new Error(`ASSET_NOT_FOUND: ${spec.frameAssetId}`);
      const input = originalPathFor(asset);
      if (!input) throw new Error(`ASSET_PATH_UNRESOLVED: ${spec.frameAssetId}`);
      // Cover-scale-crop to canvas, then (optionally) blur + darken for legibility.
      const cover = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`;
      const blur =
        spec.mode === "blurred-frame"
          ? `,gblur=sigma=${Math.max(2, spec.blur ?? 24)},eq=brightness=-0.06`
          : "";
      await runFfmpeg([
        "-y",
        "-i",
        input,
        "-vf",
        `${cover}${blur}`,
        "-frames:v",
        "1",
        outPath,
      ]);
    } else {
      throw new Error(`UNKNOWN_BACKGROUND_MODE: ${spec.mode}`);
    }
    const png = await readFile(outPath);
    return await ingestAssetBytes(projectId, `thumb-bg-${spec.mode}.png`, png, "image/png");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Whether a project exists (thin guard for routes). */
export async function projectExists(projectId: string): Promise<boolean> {
  return (await getProject(projectId)) != null;
}
