/**
 * What changed, and therefore what has to be re-rendered.
 *
 * The app currently redoes finished work because it cannot answer that
 * question. Editing one caption re-renders 4143 frames of 4K footage that did
 * not change — measured this session: a single clip's brightness touched 3.3%
 * of the frames and cost a full pass.
 *
 * Two ideas, both pure and both testable without a renderer:
 *
 *   1. A layer is a track. Hash the state that actually reaches the renderer
 *      for that track, and a layer whose hash is unchanged can be reused
 *      wholesale rather than re-rendered.
 *   2. Within a changed layer, only the frames its changed items occupy are
 *      dirty. Everything else can still be copied from the previous pass.
 *
 * The hash must cover exactly what the renderer reads and nothing else. Too
 * little and a stale frame ships — the failure mode this session kept
 * producing, where output looks plausible and is wrong. Too much (an id, a
 * timestamp, a selection flag) and the cache never hits, which is merely slow.
 * When in doubt this errs toward invalidating.
 */
import type { Item, Project, Track } from "./schema.js";

/** A half-open frame span, `[from, to)`. */
export interface FrameRange {
  from: number;
  to: number;
}

export interface LayerState {
  trackId: string;
  /** Changes whenever anything the renderer reads for this track changes. */
  hash: string;
  /** Frames this track has any content on at all. */
  occupied: FrameRange[];
}

export interface CacheDiff {
  /** Tracks whose output is unchanged and can be reused as-is. */
  cleanTrackIds: string[];
  /** Tracks that must be re-rendered. */
  dirtyTrackIds: string[];
  /**
   * Frames that must be re-rendered, merged across every dirty track. Empty
   * when nothing changed; a single full-length span when something global did.
   */
  dirtyFrames: FrameRange[];
  /** Fraction of the timeline needing work, 0..1. For deciding whether to bother. */
  dirtyFraction: number;
  /** Why the whole thing is dirty, when it is. Empty when the diff is precise. */
  invalidatedBy: string[];
}

/* -------------------------------------------------------------------------- */
/* Hashing                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * FNV-1a, 32-bit, hex. Not cryptographic and does not need to be: this guards
 * against accidental collision between two states of the same project, not
 * against an adversary. It is stable across processes, which matters because
 * cache entries outlive the session that wrote them.
 */
function hashString(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Stable JSON: object keys sorted, so two structurally identical states hash
 * the same regardless of how they were built. Without this, a doc round-tripped
 * through a different code path invalidates the entire cache for no reason.
 */
function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/**
 * Fields of an item that do NOT affect its rendered pixels.
 *
 * Only `locked` qualifies — it is an editor affordance the renderer never
 * reads. Everything else is deliberately left in, including fields whose
 * influence is indirect, because a missed field means a stale frame and a
 * needless field only means a cache miss.
 */
const NON_VISUAL_ITEM_FIELDS = new Set(["locked"]);

function itemSignature(item: Item): string {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item as unknown as Record<string, unknown>)) {
    if (NON_VISUAL_ITEM_FIELDS.has(k)) continue;
    copy[k] = v;
  }
  return stable(copy);
}

/**
 * Project-level state every layer depends on. A change here dirties everything,
 * so it is kept separate from per-track hashes rather than folded into them.
 */
function globalSignature(project: Project): string {
  return stable({
    width: project.width,
    height: project.height,
    fps: project.fps,
    style: (project as { style?: unknown }).style ?? null,
    brandKit: (project as { brandKit?: unknown }).brandKit ?? null,
  });
}

function trackSignature(track: Track): string {
  return stable({
    kind: track.kind,
    // index decides paint order, so it changes the picture
    index: track.index,
    muted: track.muted ?? false,
    hidden: track.hidden ?? false,
    items: [...track.items]
      .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))
      .map(itemSignature),
  });
}

/** Per-track hashes plus the frames each occupies. */
export function layerStates(project: Project, fps?: number): LayerState[] {
  const rate = fps ?? project.fps ?? 30;
  const global = globalSignature(project);
  return project.tracks.map((track) => ({
    trackId: track.id,
    hash: hashString(`${global}|${trackSignature(track)}`),
    occupied: mergeRanges(
      track.items.map((i) => ({
        from: Math.floor(i.start * rate),
        to: Math.ceil(i.end * rate),
      })),
    ),
  }));
}

/* -------------------------------------------------------------------------- */
/* Diffing                                                                    */
/* -------------------------------------------------------------------------- */

/** Merge overlapping/adjacent spans so a diff reads as few ranges, not many. */
export function mergeRanges(ranges: readonly FrameRange[]): FrameRange[] {
  const sorted = [...ranges].filter((r) => r.to > r.from).sort((a, b) => a.from - b.from);
  const out: FrameRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else out.push({ ...r });
  }
  return out;
}

/** Pad a span by `frames` on each side and clamp into `[0, total)`. */
export function padRanges(ranges: readonly FrameRange[], frames: number, total: number): FrameRange[] {
  return mergeRanges(
    ranges.map((r) => ({
      from: Math.max(0, r.from - frames),
      to: Math.min(total, r.to + frames),
    })),
  );
}

/**
 * Frames whose picture differs between two documents.
 *
 * Compares per-item rather than per-track so a changed caption dirties its own
 * span instead of the whole caption track — the difference between re-rendering
 * 136 frames and 4143.
 *
 * A structural change (a track added, removed, reordered, or a project-level
 * setting altered) invalidates everything and says so in `invalidatedBy`,
 * because the safe answer there is the whole timeline.
 */
export function diffProjects(
  before: Project | null,
  after: Project,
  opts: { fps?: number; padFrames?: number } = {},
): CacheDiff {
  const fps = opts.fps ?? after.fps ?? 30;
  const pad = opts.padFrames ?? 1;
  const totalFrames = Math.max(
    0,
    ...after.tracks.flatMap((t) => t.items.map((i) => Math.ceil(i.end * fps))),
  );
  const everything = (why: string): CacheDiff => ({
    cleanTrackIds: [],
    dirtyTrackIds: after.tracks.map((t) => t.id),
    dirtyFrames: totalFrames > 0 ? [{ from: 0, to: totalFrames }] : [],
    dirtyFraction: 1,
    invalidatedBy: [why],
  });

  if (!before) return everything("no previous render");
  if (globalSignature(before) !== globalSignature(after)) {
    return everything("canvas, fps or project style changed");
  }
  const beforeIds = before.tracks.map((t) => t.id).join(",");
  const afterIds = after.tracks.map((t) => t.id).join(",");
  if (beforeIds !== afterIds) return everything("tracks added, removed or reordered");

  const beforeByTrack = new Map(before.tracks.map((t) => [t.id, t]));
  const clean: string[] = [];
  const dirty: string[] = [];
  const dirtyFrames: FrameRange[] = [];

  for (const track of after.tracks) {
    const prev = beforeByTrack.get(track.id)!;
    if (trackSignature(prev) === trackSignature(track)) {
      clean.push(track.id);
      continue;
    }
    dirty.push(track.id);
    // A track-level flag (mute, hide, reorder) changes every frame it occupies.
    const flagsChanged =
      prev.kind !== track.kind ||
      prev.index !== track.index ||
      (prev.muted ?? false) !== (track.muted ?? false) ||
      (prev.hidden ?? false) !== (track.hidden ?? false);
    if (flagsChanged) {
      for (const i of [...prev.items, ...track.items]) {
        dirtyFrames.push({ from: Math.floor(i.start * fps), to: Math.ceil(i.end * fps) });
      }
      continue;
    }
    // Otherwise only the items that actually differ are dirty — and an item
    // that MOVED dirties both where it was and where it now is.
    const prevItems = new Map(prev.items.map((i) => [i.id, i]));
    const nextItems = new Map(track.items.map((i) => [i.id, i]));
    for (const [id, item] of nextItems) {
      const was = prevItems.get(id);
      if (was && itemSignature(was) === itemSignature(item)) continue;
      if (was) dirtyFrames.push({ from: Math.floor(was.start * fps), to: Math.ceil(was.end * fps) });
      dirtyFrames.push({ from: Math.floor(item.start * fps), to: Math.ceil(item.end * fps) });
    }
    for (const [id, was] of prevItems) {
      if (nextItems.has(id)) continue;
      dirtyFrames.push({ from: Math.floor(was.start * fps), to: Math.ceil(was.end * fps) });
    }
  }

  const merged = padRanges(dirtyFrames, pad, totalFrames);
  const dirtyCount = merged.reduce((sum, r) => sum + (r.to - r.from), 0);
  return {
    cleanTrackIds: clean,
    dirtyTrackIds: dirty,
    dirtyFrames: merged,
    dirtyFraction: totalFrames > 0 ? dirtyCount / totalFrames : 0,
    invalidatedBy: [],
  };
}

/**
 * Worth rendering a subset rather than the whole thing?
 *
 * A partial render costs a second pass over the file to splice, so below some
 * fraction it is not a saving. The default 0.6 is deliberately generous: even
 * re-rendering 60% beats a full pass, and the splice is a stream copy.
 */
export function shouldRenderIncrementally(diff: CacheDiff, threshold = 0.6): boolean {
  return diff.invalidatedBy.length === 0 && diff.dirtyFrames.length > 0 && diff.dirtyFraction < threshold;
}

/**
 * The complement of a set of spans within `[0, total)`.
 *
 * The render bar needs the frames that are FINE, which is the inverse of what
 * `diffProjects` reports. Deriving it here rather than in the UI keeps the two
 * halves from ever disagreeing about a boundary frame — one place decides, and
 * `invert(invert(x)) === merge(x)` is a property worth being able to test.
 */
export function invertRanges(ranges: readonly FrameRange[], total: number): FrameRange[] {
  if (total <= 0) return [];
  const merged = mergeRanges(ranges).filter((r) => r.from < total);
  const out: FrameRange[] = [];
  let cursor = 0;
  for (const r of merged) {
    const from = Math.max(0, r.from);
    if (from > cursor) out.push({ from: cursor, to: from });
    cursor = Math.max(cursor, Math.min(total, r.to));
  }
  if (cursor < total) out.push({ from: cursor, to: total });
  return out;
}
