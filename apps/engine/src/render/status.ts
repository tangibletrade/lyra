/**
 * What of the timeline is already rendered, and what still owes work.
 *
 * The editor has never been able to say this. A render is a black box that
 * either has or has not been run, so the only safe assumption after any edit is
 * "everything is stale" — which is how six full 4143-frame passes got spent in
 * one session on changes that touched a few percent of the picture.
 *
 * The cache already records the exact document that produced the last output,
 * so the answer is a diff away. Exposing it turns the render bar above the
 * timeline into something honest: green is genuinely reusable, amber genuinely
 * is not, and the user can see before pressing Export how much it will cost.
 */
import type { Project } from "@lyra/timeline";
import { diffProjects, invertRanges, mergeRanges, type FrameRange } from "@lyra/timeline";
import { loadCache, type RenderCacheEntry } from "./incremental.js";

export interface RenderStatus {
  kind: string;
  /**
   * Can the next export actually reuse the last one?
   *
   * Not the same as "a cache record exists": a record of a different shape is
   * present but useless, and reporting that as a cache paints a green bar over
   * frames nothing will reuse. `cachedAt` says whether a record exists; this
   * says whether it is worth anything.
   */
  reusable: boolean;
  fps: number;
  totalFrames: number;
  durationSeconds: number;
  /** Frames reusable from the last render. */
  clean: FrameRange[];
  /** Frames needing work. */
  dirty: FrameRange[];
  dirtyFraction: number;
  /** Tracks whose output is unchanged — useful for a per-track tint later. */
  cleanTrackIds: string[];
  dirtyTrackIds: string[];
  /**
   * Set when the cache exists but cannot be spliced into at all (the timeline
   * got longer, the canvas changed). The bar shows cold rather than amber,
   * because "needs a full pass" is a different fact from "needs a patch".
   */
  invalidatedBy: string[];
  cachedAt: number | null;
}

/** Frames the composition spans, by the furthest item end. */
export function projectFrameCount(project: Project, fps: number): number {
  let end = 0;
  for (const track of project.tracks) {
    for (const item of track.items) if (item.end > end) end = item.end;
  }
  return Math.ceil(end * fps);
}

export function renderStatus(
  projectId: string,
  project: Project,
  opts: { kind?: string } = {},
): RenderStatus {
  const kind = opts.kind ?? "overlay";
  return renderStatusFrom(loadCache(projectId, kind), project, kind);
}

/**
 * The decision itself, with the cache entry handed in.
 *
 * Split out so the rules that matter — which mismatches make a cache unusable —
 * can be tested without a filesystem or a renderer. Getting one of these wrong
 * paints a green bar over frames the next export will not actually reuse, which
 * is exactly the kind of plausible-and-wrong this whole cache is meant to end.
 */
export function renderStatusFrom(
  cached: RenderCacheEntry | null,
  project: Project,
  kind = "overlay",
): RenderStatus {
  const fps = project.fps ?? 30;
  const totalFrames = projectFrameCount(project, fps);
  const cold = (invalidatedBy: string[], cachedAt: number | null): RenderStatus => ({
    kind,
    reusable: false,
    fps,
    totalFrames,
    durationSeconds: totalFrames / fps,
    clean: [],
    dirty: totalFrames > 0 ? [{ from: 0, to: totalFrames }] : [],
    dirtyFraction: 1,
    cleanTrackIds: [],
    dirtyTrackIds: project.tracks.map((t) => t.id),
    invalidatedBy,
    cachedAt,
  });

  if (!cached) return cold(["no previous render"], null);

  // A cache of a different shape cannot be spliced into. Say so plainly rather
  // than painting a green bar the next export will not honour.
  if (cached.fps !== fps) return cold(["frame rate changed since the last render"], cached.savedAt);
  if (cached.frames !== totalFrames) {
    return cold(["the timeline got longer or shorter since the last render"], cached.savedAt);
  }

  const diff = diffProjects(cached.project, project, { fps });
  if (diff.invalidatedBy.length > 0) return cold(diff.invalidatedBy, cached.savedAt);

  const dirty = mergeRanges(diff.dirtyFrames);
  return {
    kind,
    reusable: true,
    fps,
    totalFrames,
    durationSeconds: totalFrames / fps,
    clean: invertRanges(dirty, totalFrames),
    dirty,
    dirtyFraction: diff.dirtyFraction,
    cleanTrackIds: diff.cleanTrackIds,
    dirtyTrackIds: diff.dirtyTrackIds,
    invalidatedBy: [],
    cachedAt: cached.savedAt,
  };
}
