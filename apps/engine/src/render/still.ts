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
import { buildInputProps, type RenderInputProps } from "./input-props.js";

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
