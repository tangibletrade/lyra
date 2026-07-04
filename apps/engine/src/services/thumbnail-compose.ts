import { resolve } from "node:path";
import { getProject, getAsset, type AssetMeta } from "../db/repo.js";
import { probe } from "../media/ffmpeg.js";
import { ingestAssetBytes } from "../media/assets.js";
import { readFile } from "node:fs/promises";
import { removeBackgroundToPng } from "../ai/remove-bg.js";
import { MEDIA_DIR } from "../paths.js";
import { renderDocStill } from "../render/index.js";
import {
  buildThumbnailDoc,
  canvasSize,
  getThumbnailPreset,
  type PresetInput,
} from "./thumbnail-presets.js";
import {
  extractFrame,
  buildBackgroundAsset,
  assetMapFor,
  createThumbnail as persistThumbnail,
  type BackgroundMode,
} from "./thumbnails.js";

/**
 * One-shot thumbnail composition (Wave 8H), shared by the REST render/create
 * route and the `createThumbnail` MCP tool so both produce byte-identical PNGs.
 *
 * Pipeline:
 *   1. optional extract-frame (video asset + tSeconds → image asset)
 *   2. optional subject cutout (RMBG → transparent PNG image asset)
 *   3. bake the background (frame/blurred/solid/gradient) → image asset
 *   4. build the preset doc, render via renderDocStill
 *   5. optional save-as-asset (PNG) + persist the thumbnail doc
 */

function originalPathFor(asset: AssetMeta): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

/** Probe an image asset's pixel dimensions (async processing may not be done). */
async function dimsOf(
  asset: AssetMeta,
): Promise<{ width?: number; height?: number }> {
  if (asset.width && asset.height) return { width: asset.width, height: asset.height };
  const p = originalPathFor(asset);
  if (!p) return {};
  try {
    const r = await probe(p);
    return { width: r.width, height: r.height };
  } catch {
    return {};
  }
}

/** Cut out the subject of an image asset → a NEW transparent-PNG image asset. */
async function cutoutSubject(
  projectId: string,
  imageAssetId: string,
): Promise<AssetMeta> {
  const asset = await getAsset(projectId, imageAssetId);
  if (!asset) throw new Error(`ASSET_NOT_FOUND: ${imageAssetId}`);
  const input = originalPathFor(asset);
  if (!input) throw new Error(`ASSET_PATH_UNRESOLVED: ${imageAssetId}`);
  const derived = resolve(input, "..", "cutout.png");
  await removeBackgroundToPng(input, derived);
  const png = await readFile(derived);
  const base = asset.filename.replace(/\.[^.]+$/, "");
  return ingestAssetBytes(projectId, `${base}-cutout.png`, png, "image/png");
}

export interface ComposeThumbnailOptions {
  projectId: string;
  presetName: string;
  title: string;
  subtitle?: string;
  emoji?: string;
  sizeKey?: string;
  /** Source video/image asset to grab a frame from. */
  assetId?: string;
  tSeconds?: number;
  /** Cut the subject out of the grabbed frame (RMBG). */
  cutout?: boolean;
  /** Background mode (default: blurred-frame if a frame exists, else gradient). */
  background?: BackgroundMode;
  bgColor?: string;
  bgColor2?: string;
  /** Persist the resulting thumbnail doc under this name. */
  saveName?: string;
  /** Render scale (1..4). */
  scale?: number;
}

export interface ComposeThumbnailResult {
  png: Buffer;
  doc: unknown;
  width: number;
  height: number;
  /** The created PNG asset when saveAsAsset was requested. */
  savedAssetId?: string;
  thumbnailId?: string;
  frameAssetId?: string;
  subjectAssetId?: string;
  bgAssetId?: string;
}

/**
 * Compose (and optionally persist) a thumbnail. Returns the rendered PNG plus
 * the doc and any created asset ids. `saveAsAsset` additionally ingests the PNG
 * as a project image asset (so it shows up in the project's assets).
 */
export async function composeThumbnail(
  opts: ComposeThumbnailOptions,
  saveAsAsset = false,
): Promise<ComposeThumbnailResult> {
  const row = await getProject(opts.projectId);
  if (!row) throw new Error(`NOT_FOUND: Project not found: ${opts.projectId}`);

  const size = canvasSize(opts.sizeKey ?? "yt");
  const preset = getThumbnailPreset(opts.presetName) ?? { usesSubject: true, name: "big-bold" };

  let frameAssetId: string | undefined;
  let subjectAssetId: string | undefined;
  let subjectSrc: { width?: number; height?: number } | undefined;

  // 1. Extract a frame from the source asset.
  if (opts.assetId) {
    const frame = await extractFrame(opts.projectId, opts.assetId, opts.tSeconds ?? 0);
    frameAssetId = frame.id;
  }

  // 2. Optional subject cutout.
  if (opts.cutout && frameAssetId && preset.usesSubject) {
    const cut = await cutoutSubject(opts.projectId, frameAssetId);
    subjectAssetId = cut.id;
    subjectSrc = await dimsOf(cut);
  } else if (opts.cutout && opts.assetId && !frameAssetId) {
    // Source is already an image — cut it directly.
    const cut = await cutoutSubject(opts.projectId, opts.assetId);
    subjectAssetId = cut.id;
    subjectSrc = await dimsOf(cut);
  }

  // 3. Background.
  const bgMode: BackgroundMode =
    opts.background ?? (frameAssetId ? "blurred-frame" : "gradient");
  const bg = await buildBackgroundAsset(opts.projectId, {
    mode: bgMode,
    width: size.width,
    height: size.height,
    color: opts.bgColor,
    color2: opts.bgColor2,
    frameAssetId: bgMode === "frame" || bgMode === "blurred-frame" ? frameAssetId : undefined,
  }).catch(async () => {
    // If a frame-based bg fails (no frame), fall back to gradient.
    return buildBackgroundAsset(opts.projectId, {
      mode: "gradient",
      width: size.width,
      height: size.height,
      color: opts.bgColor,
      color2: opts.bgColor2,
    });
  });

  const input: PresetInput = {
    title: opts.title,
    subtitle: opts.subtitle,
    emoji: opts.emoji,
    bgAssetId: bg.id,
    subjectAssetId,
    frameAssetId,
    subjectSrc,
  };

  const doc = buildThumbnailDoc({
    projectId: opts.projectId,
    presetName: opts.presetName,
    input,
    width: size.width,
    height: size.height,
    fps: row.project.fps,
    style: row.project.style,
  });

  // 4. Render.
  const assets = await assetMapFor(opts.projectId);
  const png = await renderDocStill(doc, assets, 0, opts.scale ?? 1);

  const result: ComposeThumbnailResult = {
    png,
    doc,
    width: size.width,
    height: size.height,
    frameAssetId,
    subjectAssetId,
    bgAssetId: bg.id,
  };

  // 5. Save-as-asset + persist the doc.
  if (saveAsAsset) {
    const saved = await ingestAssetBytes(
      opts.projectId,
      `thumbnail-${opts.presetName}.png`,
      png,
      "image/png",
    );
    result.savedAssetId = saved.id;
  }
  if (opts.saveName) {
    const meta = await persistThumbnail(opts.projectId, opts.saveName, doc);
    result.thumbnailId = meta.id;
  }

  return result;
}
