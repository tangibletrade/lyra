/**
 * Reuse the previous render for the frames that did not change.
 *
 * Six full overlay passes were run in one editing session. Every one re-rendered
 * all 4143 frames; the actual change was usually a handful of clips — one
 * brightness tweak touched 136 frames, 3.3%, and cost 25 minutes. Doing that by
 * hand afterwards took under a minute, which is the whole argument for this.
 *
 * ProRes 4444 is all-intra: every frame decodes independently, so a partial
 * render splices into a previous pass with a stream copy — no re-encode, no
 * generation loss, and cuts land exactly on frame boundaries. That property is
 * why this is currently limited to the alpha/overlay path. An inter-frame codec
 * (h264) would need the cut points to fall on keyframes, and getting that
 * subtly wrong produces a file that plays but is wrong somewhere in the middle
 * — the exact failure this codebase has been bitten by before.
 *
 * Every step is checked against the frame count. If the spliced result is not
 * frame-for-frame the length it should be, it is discarded and the caller falls
 * back to a full render. A slow correct render always beats a fast wrong one.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { promisify } from "node:util";
import type { Project } from "@lyra/timeline";
import { diffProjects, shouldRenderIncrementally, type CacheDiff, type FrameRange } from "@lyra/timeline";
import { RENDERS_DIR } from "../paths.js";

const run = promisify(execFile);

function ffmpegPath(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("ffmpeg-static") as string | { default: string };
  return typeof mod === "string" ? mod : mod.default;
}
function ffprobePath(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("ffprobe-static") as { path: string };
  return mod.path;
}

/* -------------------------------------------------------------------------- */
/* The record of what was last rendered                                       */
/* -------------------------------------------------------------------------- */

export interface RenderCacheEntry {
  /** The document that produced `outputPath`, verbatim. */
  project: Project;
  outputPath: string;
  frames: number;
  fps: number;
  width: number;
  height: number;
  /** Distinguishes an overlay pass from a full one — they are not interchangeable. */
  kind: string;
  savedAt: number;
}

const CACHE_DIR = resolve(RENDERS_DIR, ".cache");

function cachePath(projectId: string, kind: string): string {
  return resolve(CACHE_DIR, `${projectId}.${kind}.json`);
}

export function loadCache(projectId: string, kind: string): RenderCacheEntry | null {
  try {
    const entry = JSON.parse(readFileSync(cachePath(projectId, kind), "utf8")) as RenderCacheEntry;
    // A cache pointing at a file that no longer exists is worse than none: it
    // would send us down the incremental path with nothing to splice onto.
    if (!entry.outputPath || !existsSync(entry.outputPath)) return null;
    return entry;
  } catch {
    return null;
  }
}

export function saveCache(projectId: string, entry: RenderCacheEntry): void {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(cachePath(projectId, entry.kind), JSON.stringify(entry));
  } catch {
    /* a cache that cannot be written just means the next render is full */
  }
}

/* -------------------------------------------------------------------------- */
/* Planning                                                                   */
/* -------------------------------------------------------------------------- */

export interface IncrementalPlan {
  /** Render only this span, then splice. */
  frameRange: [number, number];
  basePath: string;
  totalFrames: number;
  diff: CacheDiff;
  /** Share of the timeline being skipped, for logging. */
  savedFraction: number;
}

/**
 * Decide whether this render can reuse the last one, and over what span.
 *
 * Returns null — meaning "render everything" — whenever anything does not line
 * up exactly. Dimensions, fps and frame count must all match: a cache from a
 * different output shape cannot be spliced into, and pretending otherwise is
 * how a plausible-looking wrong file gets made.
 *
 * The dirty span is collapsed to ONE contiguous range even when the diff has
 * several. Rendering the hull of two edits is a little wasteful but splices in
 * a single cut; stitching many spans multiplies the chances of an off-by-one at
 * a boundary, and this is a speed optimisation, not a correctness feature.
 */
export function planIncremental(
  projectId: string,
  project: Project,
  opts: { kind: string; fps: number; width: number; height: number; totalFrames: number },
): IncrementalPlan | null {
  const cached = loadCache(projectId, opts.kind);
  if (!cached) return null;
  if (
    cached.fps !== opts.fps ||
    cached.width !== opts.width ||
    cached.height !== opts.height ||
    cached.frames !== opts.totalFrames
  ) {
    return null;
  }
  const diff = diffProjects(cached.project, project, { fps: opts.fps });
  if (!shouldRenderIncrementally(diff)) return null;

  const from = Math.max(0, Math.min(...diff.dirtyFrames.map((r) => r.from)));
  const to = Math.min(opts.totalFrames, Math.max(...diff.dirtyFrames.map((r) => r.to)));
  if (!(to > from)) return null;
  const span = to - from;
  if (span >= opts.totalFrames) return null; // nothing saved

  return {
    frameRange: [from, to - 1], // Remotion's frameRange is inclusive
    basePath: cached.outputPath,
    totalFrames: opts.totalFrames,
    diff,
    savedFraction: 1 - span / opts.totalFrames,
  };
}

/* -------------------------------------------------------------------------- */
/* Splicing                                                                   */
/* -------------------------------------------------------------------------- */

async function countFrames(file: string): Promise<number> {
  const { stdout } = await run(ffprobePath(), [
    "-v", "error", "-select_streams", "v:0", "-count_frames",
    "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file,
  ]);
  return Number(stdout.trim());
}

/**
 * head(base) + patch + tail(base) -> out, by stream copy.
 *
 * Verifies the result is exactly `totalFrames` and throws otherwise, so a bad
 * splice can never be mistaken for a good render.
 */
export async function spliceRender(args: {
  basePath: string;
  patchPath: string;
  outPath: string;
  from: number;
  to: number;
  fps: number;
  totalFrames: number;
}): Promise<void> {
  const { basePath, patchPath, outPath, from, to, fps, totalFrames } = args;
  const ffmpeg = ffmpegPath();
  const work = resolve(dirname(outPath), `.splice-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  const head = resolve(work, "head.mov");
  const tail = resolve(work, "tail.mov");
  const list = resolve(work, "list.txt");
  const parts: string[] = [];
  try {
    if (from > 0) {
      await run(ffmpeg, ["-y", "-loglevel", "error", "-i", basePath, "-t", (from / fps).toFixed(6), "-c", "copy", head]);
      parts.push(head);
    }
    parts.push(patchPath);
    if (to + 1 < totalFrames) {
      await run(ffmpeg, ["-y", "-loglevel", "error", "-ss", ((to + 1) / fps).toFixed(6), "-i", basePath, "-c", "copy", tail]);
      parts.push(tail);
    }
    writeFileSync(list, parts.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"));
    await run(ffmpeg, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", outPath], {
      maxBuffer: 1 << 26,
    });
    const got = await countFrames(outPath);
    if (got !== totalFrames) {
      throw new Error(`spliced render has ${got} frames, expected ${totalFrames}`);
    }
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

/** One-line summary for the render log. */
export function describePlan(plan: IncrementalPlan): string {
  const [from, to] = plan.frameRange;
  return (
    `incremental: frames ${from}-${to} of ${plan.totalFrames} ` +
    `(${Math.round((1 - plan.savedFraction) * 100)}% of the timeline, ` +
    `${plan.diff.dirtyTrackIds.length} track(s) changed)`
  );
}

export type { CacheDiff, FrameRange };
