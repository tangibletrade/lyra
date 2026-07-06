import type { Project } from "@lyra/timeline";
// Render runs on a background queue OUTSIDE the request's ALS user scope, on a
// project whose ownership was already verified at enqueue time — so it uses the
// ownership-bypassing repo reads (H1).
import { getProjectUnscoped as getProject, listAssetsUnscoped as listAssets } from "../db/repo.js";
import { PORT } from "../paths.js";

/**
 * Builds the `{project, assets}` inputProps the "Timeline" composition expects.
 *
 * AssetRef.src must be an absolute file-URL-or-http URL. For export we prefer
 * ORIGINAL files (CONTRACT: export uses originalUrl) served by the engine
 * itself over http://localhost:<PORT>/media/... — the engine is up during the
 * render, and OffthreadVideo/Img in headless Chrome fetch these over HTTP with
 * Range support (already implemented in media/static.ts).
 */

export interface AssetRef {
  src: string;
  width?: number;
  height?: number;
  duration?: number;
  kind: "video" | "audio" | "image";
  /**
   * Wave 15-P1: absolute URL of the cleaned-up ("Fix audio") variant, when one
   * exists. Items with `useFixedAudio` play this instead of `src` in preview
   * and export.
   */
  audioFixedSrc?: string;
}

export interface RenderInputProps {
  project: Project;
  assets: Record<string, AssetRef>;
}

/** Turn a relative `/media/...` URL into an absolute self-served http URL. */
function absoluteMediaUrl(relOrAbs: string): string {
  if (/^https?:\/\//i.test(relOrAbs) || relOrAbs.startsWith("file:")) {
    return relOrAbs;
  }
  const path = relOrAbs.startsWith("/") ? relOrAbs : `/${relOrAbs}`;
  return `http://localhost:${PORT}${path}`;
}

export interface CanvasOverrides {
  width?: number;
  height?: number;
  fps?: number;
  /**
   * 15-P2 export matrix: render this in-memory Project doc verbatim instead of
   * loading the stored project. The doc already carries its target canvas +
   * reframe keyframes (built by ai/reframe.computeReframedDoc); width/height/fps
   * overrides are ignored when this is set. Assets are still resolved from the
   * project's DB rows (originals), keyed by `assetId`.
   */
  docOverride?: Project;
}

/** Build the {assetId → AssetRef} map for a project from its DB asset rows. */
async function buildAssetMap(projectId: string): Promise<Record<string, AssetRef>> {
  const assetRows = await listAssets(projectId);
  const assets: Record<string, AssetRef> = {};
  for (const a of assetRows) {
    // Export prefers the ORIGINAL file per CONTRACT.
    const src = absoluteMediaUrl(a.originalUrl);
    assets[a.id] = {
      src,
      width: a.width,
      height: a.height,
      duration: a.duration,
      kind: a.kind,
      // Wave 15-P1: cleaned-up audio variant (used when item.useFixedAudio).
      audioFixedSrc: a.audioFixedUrl
        ? absoluteMediaUrl(a.audioFixedUrl)
        : undefined,
    };
  }
  return assets;
}

/**
 * Load the project doc + asset rows and build inputProps. Optional canvas
 * overrides are applied to the project doc (calculateMetadata derives size/
 * duration from these), so we don't rely on renderMedia scale tricks.
 */
export async function buildInputProps(
  projectId: string,
  overrides: CanvasOverrides = {},
): Promise<RenderInputProps | null> {
  // 15-P2 export matrix: an in-memory reframed doc is rendered verbatim. Its
  // canvas/keyframes are already the target; the stored project is untouched.
  if (overrides.docOverride) {
    const assets = await buildAssetMap(projectId);
    return { project: overrides.docOverride, assets };
  }

  const row = await getProject(projectId);
  if (!row) return null;

  const project: Project = {
    ...row.project,
    width: overrides.width ?? row.project.width,
    height: overrides.height ?? row.project.height,
    fps: overrides.fps ?? row.project.fps,
  };

  const assets = await buildAssetMap(projectId);
  return { project, assets };
}
