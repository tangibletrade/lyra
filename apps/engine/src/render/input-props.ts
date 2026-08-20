import type { Project } from "@lyra/timeline";
// Render runs on a background queue OUTSIDE the request's ALS user scope, on a
// project whose ownership was already verified at enqueue time — so it uses the
// ownership-bypassing repo reads (H1).
import { getProjectUnscoped as getProject, listAssetsUnscoped as listAssets } from "../db/repo.js";
import { PORT } from "../paths.js";

/**
 * Builds the `{project, assets}` inputProps the "Timeline" composition expects.
 *
 * AssetRef.src must be an absolute file-URL-or-http URL, served by the engine
 * itself over http://localhost:<PORT>/media/... — the engine is up during the
 * render, and OffthreadVideo/Img in headless Chrome fetch these over HTTP.
 *
 * CONTRACT: export uses full source resolution, as the README promises —
 * `originalUrl`, or `mezzanineUrl` when the source probed sparse at ingest.
 * The mezzanine is NOT a downgrade: it is the same pixel dimensions, re-encoded
 * constant-frame-rate with a keyframe every second so per-frame seeking is
 * accurate (media/keyframes.ts explains why phone HEVC needs it). `preferProxy`
 * is the only thing that lowers resolution — it opts a single render down to
 * the 720p proxy for draft speed, and it is never the default.
 *
 * Why that needs saying: the export-reliability investigation found a real
 * problem here and proposed swapping to the proxy wholesale. That does fix the
 * symptom, but it silently caps every export at 720p against a 1080x1920
 * canvas. The timeout backstop in queue.ts addresses the same failure without
 * touching output quality, so the proxy stays opt-in.
 *
 * The underlying constraint is worth knowing when changing any of this:
 * OffthreadVideo cannot read local files directly — Remotion's own asset
 * downloader (@remotion/renderer's OffthreadVideoServer) only ever fetches
 * http(s) URLs, and for the FIRST frame it needs from a given src it must
 * download that src's ENTIRE body over HTTP into a temp file before it can
 * extract anything — a one-time-per-src cost, but a synchronous one, sitting
 * on the critical path of a delayRender() with (absent an override, see
 * queue.ts/still.ts) a 30s default timeout. A large original .mov downloaded
 * over loopback on a memory-constrained box under concurrent render workers
 * can blow past that and kill the whole export (observed: video_15/original
 * .mov timing out at exactly ~28s into the default 30s window).
 *
 * A proxy is generated for every video at ingest (media/process.ts, ffmpeg
 * scale=-2:min(720,ih)), so `preferProxy` has something to reach for when a
 * caller genuinely wants a fast draft. Images and audio have no proxy and are
 * unaffected either way — they never hit OffthreadVideo's frame-extraction path.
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
  /**
   * Render video from the 720p proxy instead of the original ("draft quality").
   *
   * Off by default, deliberately. Rendering from the proxy does shrink
   * Remotion's one-time full-file download dramatically — which is why the
   * investigation reached for it — but it also caps every video stream at 720p,
   * and the canvas here is 1080x1920, so the picture would be upscaled and
   * softer. That is a silent downgrade of the one output the user actually
   * keeps, to work around a timeout that the 120s backstop in queue.ts already
   * covers. Quality loss should be something a user chooses, not something they
   * discover.
   */
  preferProxy?: boolean;
}

/** Build the {assetId → AssetRef} map for a project from its DB asset rows. */
async function buildAssetMap(
  projectId: string,
  preferProxy = false,
): Promise<Record<string, AssetRef>> {
  const assetRows = await listAssets(projectId);
  const assets: Record<string, AssetRef> = {};
  for (const a of assetRows) {
    // Originals by default (full source resolution, as README promises); the
    // smaller proxy only when the caller explicitly asked for draft quality.
    // Images/audio have no proxy and always use the original.
    const src = absoluteMediaUrl(
      preferProxy && a.kind === "video" && a.proxyUrl
        ? a.proxyUrl
        : // Prefer the mezzanine when one exists: same resolution as the
          // original, but a keyframe every second instead of every 3-4, so
          // OffthreadVideo's per-frame seeks land accurately. Only sparse
          // sources have one (media/keyframes.ts), so most assets fall through
          // to the original exactly as before.
          (a.kind === "video" && a.mezzanineUrl) || a.originalUrl,
    );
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
    const assets = await buildAssetMap(projectId, overrides.preferProxy);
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

  const assets = await buildAssetMap(projectId, overrides.preferProxy);
  return { project, assets };
}
