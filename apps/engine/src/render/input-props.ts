import type { Project } from "@lyra/timeline";
import { getProject, listAssets } from "../db/repo.js";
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
  const row = await getProject(projectId);
  if (!row) return null;

  const project: Project = {
    ...row.project,
    width: overrides.width ?? row.project.width,
    height: overrides.height ?? row.project.height,
    fps: overrides.fps ?? row.project.fps,
  };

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
    };
  }

  return { project, assets };
}
