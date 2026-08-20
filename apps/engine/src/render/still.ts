import { selectComposition, renderStill } from "@remotion/renderer";
import { projectDuration } from "@lyra/timeline";
import { resolve } from "node:path";
import { readFile, unlink, mkdir } from "node:fs/promises";
import { nanoid } from "nanoid";
import { RENDERS_DIR } from "../paths.js";
import { getServeUrl } from "./bundle.js";
import {
  ensureBrowserBounded,
  withSoftwareGlFallback,
  withTimeout,
} from "./chromium.js";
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

// Bounds for the two in-browser steps of a still render. Chromium boot itself
// is bounded separately inside ensureBrowserBounded(); these guard against a
// hung page load / paint on an already-booted browser so a single bad frame
// request can never wedge the shared engine process (see chromium.ts).
const SELECT_COMPOSITION_TIMEOUT_MS = 20_000;

// BACKSTOP, not the fix: renderStill's internal delayRender (OffthreadVideo's
// first-frame fetch of a video asset, see input-props.ts's CONTRACT comment)
// defaults to 30s, and a still can hit the same one-time full-file-download
// cost a video export can. The real fix is input-props.ts preferring the
// smaller generated proxy for video assets, which makes that download small
// and fast; DELAY_RENDER_TIMEOUT_MS just gives an unusually slow/uncached
// fetch (or a proxy-less original) real room instead of dying right at
// Remotion's default edge. RENDER_STILL_TIMEOUT_MS wraps the whole call and
// is kept comfortably above it so the delayRender timeout is the one that can
// actually fire.
const DELAY_RENDER_TIMEOUT_MS = 45_000;
const RENDER_STILL_TIMEOUT_MS = 60_000;

/**
 * Render a single frame of a project at `tSeconds` and return the PNG bytes.
 * Used by GET /api/projects/:id/frame and (via render/index) the MCP
 * captureFrame tool. `tSeconds` is clamped to [0, duration).
 *
 * `docOverride` renders an in-memory document instead of the stored one,
 * leaving the project untouched — buildInputProps has supported this since the
 * export matrix (input-props.ts) and this just forwards it. It exists so a
 * diagnostic can render the same frame under a hypothetical change (e.g. the
 * render-safety check's font A/B) WITHOUT writing to the user's project and
 * relying on a restore that a crash could skip.
 */
export async function renderStillFrame(
  projectId: string,
  tSeconds: number,
  docOverride?: Project,
): Promise<Buffer> {
  const inputProps = await buildInputProps(projectId, { docOverride });
  if (!inputProps) {
    throw new Error(`project not found: ${projectId}`);
  }

  await ensureBrowserBounded();
  const serveUrl = await getServeUrl();

  const composition = await withSoftwareGlFallback(
    (chromiumOptions) =>
      withTimeout(
        selectComposition({
          serveUrl,
          id: "Timeline",
          inputProps: asProps(inputProps),
          chromiumOptions,
        }),
        SELECT_COMPOSITION_TIMEOUT_MS,
        "selectComposition",
      ),
    "still selectComposition",
  );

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
    await withSoftwareGlFallback(
      (chromiumOptions) =>
        withTimeout(
          renderStill({
            composition,
            serveUrl,
            frame,
            output: outPath,
            inputProps: asProps(inputProps),
            chromiumOptions,
            imageFormat: "png",
            timeoutInMilliseconds: DELAY_RENDER_TIMEOUT_MS,
          }),
          RENDER_STILL_TIMEOUT_MS,
          "renderStill",
        ),
      "still renderStill",
    );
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
  await ensureBrowserBounded();
  const serveUrl = await getServeUrl();

  const inputProps: RenderInputProps = { project: doc, assets };

  const composition = await withSoftwareGlFallback(
    (chromiumOptions) =>
      withTimeout(
        selectComposition({
          serveUrl,
          id: "Timeline",
          inputProps: asProps(inputProps),
          chromiumOptions,
        }),
        SELECT_COMPOSITION_TIMEOUT_MS,
        "selectComposition",
      ),
    "still selectComposition",
  );

  const clampedFrame = Math.min(
    composition.durationInFrames - 1,
    Math.max(0, Math.round(frame)),
  );
  const clampedScale = Math.max(0.1, Math.min(scale, 4));

  await mkdir(STILL_DIR, { recursive: true });
  const outPath = resolve(STILL_DIR, `thumb_${nanoid(8)}.png`);

  try {
    await withSoftwareGlFallback(
      (chromiumOptions) =>
        withTimeout(
          renderStill({
            composition,
            serveUrl,
            frame: clampedFrame,
            output: outPath,
            inputProps: asProps(inputProps),
            chromiumOptions,
            imageFormat: "png",
            scale: clampedScale,
            timeoutInMilliseconds: DELAY_RENDER_TIMEOUT_MS,
          }),
          RENDER_STILL_TIMEOUT_MS,
          "renderStill",
        ),
      "thumbnail renderStill",
    );
    return await readFile(outPath);
  } finally {
    await unlink(outPath).catch(() => {});
  }
}
