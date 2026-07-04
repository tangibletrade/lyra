import {
  ensureBrowser,
  selectComposition,
  renderStill,
} from "@remotion/renderer";
import { projectDuration } from "@lyra/timeline";
import { resolve } from "node:path";
import { readFile, unlink, mkdir } from "node:fs/promises";
import { nanoid } from "nanoid";
import { RENDERS_DIR } from "../paths.js";
import { getServeUrl } from "./bundle.js";
import { CHROMIUM_OPTIONS } from "./chromium.js";
import {
  buildInputProps,
  type RenderInputProps,
  type AssetRef,
} from "./input-props.js";
import type { Project } from "@lyra/timeline";

/** Remotion's inputProps type wants a Record; our props are structurally ok. */
function asProps(p: RenderInputProps): Record<string, unknown> {
  return p as unknown as Record<string, unknown>;
}

const STILL_DIR = resolve(RENDERS_DIR, "stills");

/**
 * Render a single frame of a project at `tSeconds` and return the PNG bytes.
 * Used by GET /api/projects/:id/frame and (via render/index) the MCP
 * captureFrame tool. `tSeconds` is clamped to [0, duration).
 */
export async function renderStillFrame(
  projectId: string,
  tSeconds: number,
): Promise<Buffer> {
  const inputProps = await buildInputProps(projectId);
  if (!inputProps) {
    throw new Error(`project not found: ${projectId}`);
  }

  await ensureBrowser();
  const serveUrl = await getServeUrl();

  const composition = await selectComposition({
    serveUrl,
    id: "Timeline",
    inputProps: asProps(inputProps),
    chromiumOptions: CHROMIUM_OPTIONS,
  });

  const fps = inputProps.project.fps;
  const durationSec = Math.max(0, projectDuration(inputProps.project));
  const clampedT = Math.max(0, Math.min(tSeconds, Math.max(0, durationSec - 1 / fps)));
  const frame = Math.min(
    composition.durationInFrames - 1,
    Math.max(0, Math.round(clampedT * fps)),
  );

  await mkdir(STILL_DIR, { recursive: true });
  const outPath = resolve(STILL_DIR, `still_${nanoid(8)}.png`);

  try {
    await renderStill({
      composition,
      serveUrl,
      frame,
      output: outPath,
      inputProps: asProps(inputProps),
      chromiumOptions: CHROMIUM_OPTIONS,
      imageFormat: "png",
    });
    return await readFile(outPath);
  } finally {
    await unlink(outPath).catch(() => {});
  }
}

/**
 * Render a single frame of a Project doc that is passed DIRECTLY (not loaded
 * from the DB) and return the PNG bytes. Used by the thumbnail studio (Wave 8H):
 * thumbnails are single-frame Lyra docs, so we render frame `frame` (default 0)
 * of the given doc against the provided asset map.
 *
 * `scale` upscales the output linearly (1 = canvas size, 2 = 2x, capped at 4)
 * for crisp exports at retina/print sizes. The doc's own width/height define the
 * base canvas; scaling is applied via Remotion's `scale` render option.
 */
export async function renderDocStill(
  doc: Project,
  assets: Record<string, AssetRef>,
  frame = 0,
  scale = 1,
): Promise<Buffer> {
  await ensureBrowser();
  const serveUrl = await getServeUrl();

  const inputProps: RenderInputProps = { project: doc, assets };

  const composition = await selectComposition({
    serveUrl,
    id: "Timeline",
    inputProps: asProps(inputProps),
    chromiumOptions: CHROMIUM_OPTIONS,
  });

  const clampedFrame = Math.min(
    composition.durationInFrames - 1,
    Math.max(0, Math.round(frame)),
  );
  const clampedScale = Math.max(0.1, Math.min(scale, 4));

  await mkdir(STILL_DIR, { recursive: true });
  const outPath = resolve(STILL_DIR, `thumb_${nanoid(8)}.png`);

  try {
    await renderStill({
      composition,
      serveUrl,
      frame: clampedFrame,
      output: outPath,
      inputProps: asProps(inputProps),
      chromiumOptions: CHROMIUM_OPTIONS,
      imageFormat: "png",
      scale: clampedScale,
    });
    return await readFile(outPath);
  } finally {
    await unlink(outPath).catch(() => {});
  }
}
