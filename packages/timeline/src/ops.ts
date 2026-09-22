import {
  BlendMode,
  Effect,
  Item,
  Keyframe,
  Marker,
  Mask,
  type MaskPointSample,
  Project,
  ProjectStyle,
  Track,
  Transform,
  Transition,
  type Easing,
  type ItemType,
  type TimeRemap,
  type TrackKind,
} from "./schema.js";
import { EFFECT_REGISTRY, defaultEffectParams } from "./effects-registry.js";
import { cameraMoveKeyframes, type CameraMove } from "./camera-moves.js";
import { resolveLayout, type ItemBox, type LayoutAnchor } from "./layout.js";

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type OpErrorCode =
  | "PROJECT_INVALID"
  | "TRACK_NOT_FOUND"
  | "TRACK_INDEX_TAKEN"
  | "ITEM_NOT_FOUND"
  | "ITEM_LOCKED"
  | "ASSET_NOT_FOUND"
  | "TIME_OUT_OF_BOUNDS"
  | "INVALID_ARGS"
  | "UNKNOWN_EFFECT"
  | "UNSUPPORTED_ITEM_TYPE"
  | "SPLIT_OUT_OF_BOUNDS"
  | "MASK_NOT_FOUND"
  | "MARKER_NOT_FOUND"
  | "VALIDATION_FAILED";

export class OpError extends Error {
  code: OpErrorCode;
  details?: unknown;
  constructor(code: OpErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "OpError";
    this.code = code;
    this.details = details;
  }
}

/* -------------------------------------------------------------------------- */
/* Internal helpers                                                           */
/* -------------------------------------------------------------------------- */

/** Structured clone with a fallback for older runtimes. */
function clone<T>(v: T): T {
  if (typeof structuredClone === "function") return structuredClone(v);
  return JSON.parse(JSON.stringify(v)) as T;
}

/** Validate & normalize a project through Zod, throwing a typed OpError. */
function finalize(project: Project): Project {
  const parsed = Project.safeParse(project);
  if (!parsed.success) {
    throw new OpError("VALIDATION_FAILED", "Project failed validation", parsed.error.issues);
  }
  return parsed.data;
}

/** Validate a single item, throwing a typed OpError. */
function validateItem(item: unknown): Item {
  const parsed = Item.safeParse(item);
  if (!parsed.success) {
    throw new OpError("VALIDATION_FAILED", "Item failed validation", parsed.error.issues);
  }
  return parsed.data;
}

function findTrack(project: Project, trackId: string): Track {
  const t = project.tracks.find((tr) => tr.id === trackId);
  if (!t) throw new OpError("TRACK_NOT_FOUND", `Track not found: ${trackId}`);
  return t;
}

/** Locate an item across all tracks. */
function locateItem(
  project: Project,
  itemId: string,
): { track: Track; item: Item } {
  for (const track of project.tracks) {
    const item = track.items.find((i) => i.id === itemId);
    if (item) return { track, item };
  }
  throw new OpError("ITEM_NOT_FOUND", `Item not found: ${itemId}`);
}

function assertNotLocked(item: Item): void {
  if (item.locked) {
    throw new OpError("ITEM_LOCKED", `Item is locked: ${item.id}`);
  }
}

/** Next agent-style item instance id: `{assetId}_{n}` or `{prefix}_{n}`. */
function nextInstanceId(project: Project, base: string): string {
  const existing = new Set<string>();
  for (const t of project.tracks) for (const i of t.items) existing.add(i.id);
  let n = 1;
  while (existing.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

/** Next standalone id like `text_1`, `shape_2`, `caption_1`, `motion_1`. */
function nextStandaloneId(project: Project, prefix: string): string {
  const existing = new Set<string>();
  for (const t of project.tracks) for (const i of t.items) existing.add(i.id);
  let n = 1;
  while (existing.has(`${prefix}_${n}`)) n++;
  return `${prefix}_${n}`;
}

function nextTrackId(project: Project): string {
  const existing = new Set(project.tracks.map((t) => t.id));
  let n = 1;
  while (existing.has(`track_${n}`)) n++;
  return `track_${n}`;
}

/** Next marker id `marker_N`, minted from the current max like item ids. */
function nextMarkerId(project: Project): string {
  const existing = new Set(project.markers.map((m) => m.id));
  let n = 1;
  while (existing.has(`marker_${n}`)) n++;
  return `marker_${n}`;
}

function nextEffectId(item: Item): string {
  const existing = new Set(item.effects.map((e) => e.id));
  let n = 1;
  while (existing.has(`effect_${n}`)) n++;
  return `effect_${n}`;
}

/** Replace a track in the project (returns a new project). */
function replaceTrack(project: Project, track: Track): Project {
  return {
    ...project,
    tracks: project.tracks.map((t) => (t.id === track.id ? track : t)),
  };
}

/** Replace an item wherever it lives (same track). */
function replaceItem(project: Project, item: Item): Project {
  return {
    ...project,
    tracks: project.tracks.map((t) => ({
      ...t,
      items: t.items.map((i) => (i.id === item.id ? item : i)),
    })),
  };
}

/** Item duration on the timeline. */
function itemDuration(item: Item): number {
  return item.end - item.start;
}

const TRIMMABLE = new Set<ItemType>(["video", "audio"]);
function hasTrim(item: Item): item is Item & { trimStart: number; trimEnd: number } {
  return TRIMMABLE.has(item.type);
}
function hasTransform(item: Item): item is Item & { transform: Transform } {
  return "transform" in item;
}
function hasVolume(item: Item): item is Item & { volume: number } {
  return item.type === "video" || item.type === "audio";
}

/* -------------------------------------------------------------------------- */
/* Track ops                                                                  */
/* -------------------------------------------------------------------------- */

export interface AddTrackArgs {
  kind: TrackKind;
  /** 1-based; defaults to append at the bottom (max index + 1). */
  index?: number;
  id?: string;
  /**
   * Human label for the track rail.
   *
   * Callers were already passing this and it was being dropped on the floor:
   * the track came out unnamed and nobody noticed, because a silently ignored
   * argument looks exactly like success. Tracks have carried `name` in the
   * schema all along, so this just removes the need for a second
   * setTrackProps call to use it.
   */
  name?: string;
}

export function addTrack(project: Project, args: AddTrackArgs): Project {
  const p = clone(project);
  const id = args.id ?? nextTrackId(p);
  if (p.tracks.some((t) => t.id === id)) {
    throw new OpError("INVALID_ARGS", `Track id already exists: ${id}`);
  }
  const maxIndex = p.tracks.reduce((m, t) => Math.max(m, t.index), 0);
  const index = args.index ?? maxIndex + 1;

  // Shift existing tracks down if inserting at an occupied index.
  if (p.tracks.some((t) => t.index === index)) {
    for (const t of p.tracks) if (t.index >= index) t.index += 1;
  }

  const track: Track = { id, index, kind: args.kind, items: [], ...(args.name ? { name: args.name } : {}) };
  p.tracks.push(track);
  p.tracks.sort((a, b) => a.index - b.index);
  return finalize(p);
}

export interface SetTrackPropsArgs {
  trackId: string;
  /** Rename the track (UI label). Pass null/"" to clear back to the default. */
  name?: string | null;
  /** Mute the track's audible items (volume 0 at render). */
  muted?: boolean;
  /** Hide the track (skipped at render). */
  hidden?: boolean;
  /** Lock the track (UI rejects drags/edits). */
  locked?: boolean;
}

/**
 * Set track-level display/behaviour props (name / muted / hidden / locked).
 * Additive: only the fields present in `args` are changed. Undefined-valued
 * boolean flags are cleared (removed) so the doc stays minimal.
 */
export function setTrackProps(
  project: Project,
  args: SetTrackPropsArgs,
): Project {
  const p = clone(project);
  const track = findTrack(p, args.trackId);
  const next: Track = { ...track };

  if ("name" in args) {
    const name = args.name;
    if (name == null || name.trim() === "") delete next.name;
    else next.name = name.trim();
  }
  const setFlag = (key: "muted" | "hidden" | "locked") => {
    if (key in args) {
      if (args[key]) next[key] = true;
      else delete next[key];
    }
  };
  setFlag("muted");
  setFlag("hidden");
  setFlag("locked");

  return finalize(replaceTrack(p, next));
}

/* -------------------------------------------------------------------------- */
/* Add item                                                                   */
/* -------------------------------------------------------------------------- */

export interface AddItemArgs {
  /** The item to add. `id` and `trackId` may be omitted and auto-assigned. */
  item: Record<string, unknown> & { type: ItemType };
  /** Target track id. If omitted, auto-creates/selects a track by kind. */
  trackId?: string;
  /** For auto-id: asset-backed items pass assetId; standalone use prefix. */
}

/** Pick a default track kind for an item type. */
function defaultTrackKindFor(type: ItemType): TrackKind {
  if (type === "audio") return "audio";
  if (type === "video" || type === "image") return "video";
  return "overlay";
}

/**
 * Visual stacking priority by track kind (lower = higher visual priority =
 * lower track index, painted on top). Overlays (text/captions/motion graphics)
 * sit ABOVE video, which sits above audio. Used when auto-creating a track so a
 * newly-added overlay lands on top of existing video instead of underneath it
 * (per ARCHITECTURE.md: lower index renders above).
 */
function trackKindPriority(kind: TrackKind): number {
  if (kind === "overlay") return 0;
  if (kind === "video") return 1;
  return 2; // audio
}

/**
 * Choose the 1-based index at which to insert a newly auto-created track of
 * `kind` so kinds stay grouped by stacking priority (overlay < video < audio).
 * Returns an index that `addTrack` will honor (shifting occupied tracks down).
 */
function autoTrackIndexForKind(project: Project, kind: TrackKind): number {
  const prio = trackKindPriority(kind);
  // Insert just below the last existing track whose priority is <= ours, so
  // same/higher-priority tracks stay above and lower-priority stay below.
  const above = project.tracks.filter(
    (t) => trackKindPriority(t.kind) <= prio,
  );
  if (above.length === 0) return 1; // nothing above → go to the very top
  return Math.max(...above.map((t) => t.index)) + 1;
}

/** Default id base/prefix for an item type. */
function idPrefixFor(type: ItemType): string {
  switch (type) {
    case "text":
      return "text";
    case "shape":
      return "shape";
    case "caption":
      return "caption";
    case "motionGraphic":
      return "motion";
    default:
      return type;
  }
}

export function addItem(project: Project, args: AddItemArgs): Project {
  const p = clone(project);
  const raw = { ...args.item };
  const type = raw.type as ItemType;

  // Resolve or create the target track.
  let trackId = args.trackId ?? (raw.trackId as string | undefined);
  if (!trackId) {
    const kind = defaultTrackKindFor(type);
    // Reuse the topmost existing track of the right kind, else create one.
    const existing = [...p.tracks]
      .filter((t) => t.kind === kind)
      .sort((a, b) => a.index - b.index)[0];
    if (existing) {
      trackId = existing.id;
    } else {
      // Insert the new track at a kind-appropriate index so overlays land on
      // top of video (lower index = higher visual priority) instead of being
      // appended at the bottom and hidden behind full-frame video.
      const index = autoTrackIndexForKind(p, kind);
      const newId = nextTrackId(p);
      const withTrack = addTrack(p, { kind, index, id: newId });
      trackId = newId;
      // Continue mutating the new project.
      p.tracks = clone(withTrack.tracks);
    }
  } else if (!p.tracks.some((t) => t.id === trackId)) {
    throw new OpError("TRACK_NOT_FOUND", `Track not found: ${trackId}`);
  }
  raw.trackId = trackId;

  // Assign an id if missing.
  if (!raw.id) {
    const assetId = raw.assetId as string | undefined;
    if (assetId) {
      raw.id = nextInstanceId(p, assetId);
    } else {
      raw.id = nextStandaloneId(p, idPrefixFor(type));
    }
  } else if ([...p.tracks].some((t) => t.items.some((i) => i.id === raw.id))) {
    throw new OpError("INVALID_ARGS", `Item id already exists: ${String(raw.id)}`);
  }

  const item = validateItem(raw);
  const track = findTrack(p, trackId);
  track.items = [...track.items, item].sort((a, b) => a.start - b.start);
  return finalize(replaceTrack(p, track));
}

/* -------------------------------------------------------------------------- */
/* Move item                                                                  */
/* -------------------------------------------------------------------------- */

export interface MoveItemArgs {
  itemId: string;
  /** New timeline start (seconds). Duration is preserved. */
  start?: number;
  /** Move to a different track. */
  trackId?: string;
}

export function moveItem(project: Project, args: MoveItemArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);

  const dur = itemDuration(item);
  const newStart = args.start ?? item.start;
  if (newStart < 0) {
    throw new OpError("TIME_OUT_OF_BOUNDS", `start must be >= 0, got ${newStart}`);
  }

  const targetTrackId = args.trackId ?? item.trackId;
  if (!p.tracks.some((t) => t.id === targetTrackId)) {
    throw new OpError("TRACK_NOT_FOUND", `Track not found: ${targetTrackId}`);
  }

  // A caption's `words` carry ABSOLUTE timeline seconds — CaptionItemView
  // compares them against the composition clock, not against the item box. So
  // sliding the box without sliding the words leaves the text outside its own
  // window and the caption renders empty. Any ripple hits this on every caption
  // it shifts, which is silent and total: the words are all still there, they
  // just never light up.
  const delta = newStart - item.start;
  const moved = {
    ...item,
    start: newStart,
    end: newStart + dur,
    trackId: targetTrackId,
    ...(item.type === "caption" && delta !== 0
      ? {
          words: (item as { words: Array<{ start: number; end: number }> }).words.map((w) => ({
            ...w,
            start: w.start + delta,
            end: w.end + delta,
          })),
        }
      : {}),
  } as Item;
  validateItem(moved);

  // Remove from old track, add to target.
  let tracks = p.tracks.map((t) => ({
    ...t,
    items: t.items.filter((i) => i.id !== item.id),
  }));
  tracks = tracks.map((t) =>
    t.id === targetTrackId
      ? { ...t, items: [...t.items, moved].sort((a, b) => a.start - b.start) }
      : t,
  );
  return finalize({ ...p, tracks });
}

/* -------------------------------------------------------------------------- */
/* Split item                                                                 */
/* -------------------------------------------------------------------------- */

export interface SplitItemArgs {
  itemId: string;
  /** Timeline time (seconds) at which to cut; must be strictly inside. */
  time: number;
}

export function splitItem(project: Project, args: SplitItemArgs): Project {
  const p = clone(project);
  const { track, item } = locateItem(p, args.itemId);
  assertNotLocked(item);

  const { time } = args;
  if (time <= item.start || time >= item.end) {
    throw new OpError(
      "SPLIT_OUT_OF_BOUNDS",
      `Split time ${time} must be strictly within (${item.start}, ${item.end})`,
    );
  }

  const offsetIntoItem = time - item.start;

  const left = clone(item);
  const right = clone(item);
  left.end = time;
  right.start = time;

  // Adjust source trims for trimmable media, respecting timeRemap speed.
  if (hasTrim(item) && hasTrim(left) && hasTrim(right)) {
    const speed =
      "timeRemap" in item && (item as { timeRemap?: TimeRemap }).timeRemap
        ? (item as { timeRemap: TimeRemap }).timeRemap.speed
        : 1;
    // Source seconds consumed for the left segment.
    const srcConsumed = offsetIntoItem * speed;
    const cutTrim = item.trimStart + srcConsumed;
    left.trimEnd = cutTrim;
    right.trimStart = cutTrim;
  }

  // New id for the right half; keep original id on the left.
  const base =
    "assetId" in item && item.assetId
      ? (item.assetId as string)
      : idPrefixFor(item.type);
  right.id = "assetId" in item && item.assetId
    ? nextInstanceId(p, base)
    : nextStandaloneId(p, base);

  const leftItem = validateItem(left);
  const rightItem = validateItem(right);

  const newTrack: Track = {
    ...track,
    items: track.items
      .flatMap((i) => (i.id === item.id ? [leftItem, rightItem] : [i]))
      .sort((a, b) => a.start - b.start),
  };
  return finalize(replaceTrack(p, newTrack));
}

/* -------------------------------------------------------------------------- */
/* Slip item                                                                  */
/* -------------------------------------------------------------------------- */

export interface SlipItemArgs {
  itemId: string;
  /**
   * Shift the source window by this many seconds without moving the item on
   * the timeline (both trimStart and trimEnd move together).
   */
  delta: number;
}

export function slipItem(project: Project, args: SlipItemArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (!hasTrim(item)) {
    throw new OpError("UNSUPPORTED_ITEM_TYPE", `Cannot slip a ${item.type} item`);
  }
  const next = clone(item) as Item & { trimStart: number; trimEnd: number };
  next.trimStart = item.trimStart + args.delta;
  next.trimEnd = item.trimEnd + args.delta;
  if (next.trimStart < 0) {
    throw new OpError("TIME_OUT_OF_BOUNDS", `trimStart would be negative (${next.trimStart})`);
  }
  return finalize(replaceItem(p, validateItem(next)));
}

/* -------------------------------------------------------------------------- */
/* Trim item                                                                  */
/* -------------------------------------------------------------------------- */

export interface TrimItemArgs {
  itemId: string;
  /** New timeline start (moves the head; adjusts trimStart for media). */
  start?: number;
  /** New timeline end (moves the tail; adjusts trimEnd for media). */
  end?: number;
}

export function trimItem(project: Project, args: TrimItemArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);

  const next = clone(item);
  const speed =
    "timeRemap" in item && (item as { timeRemap?: TimeRemap }).timeRemap
      ? (item as { timeRemap: TimeRemap }).timeRemap.speed
      : 1;

  if (args.start !== undefined) {
    if (args.start < 0) {
      throw new OpError("TIME_OUT_OF_BOUNDS", `start must be >= 0`);
    }
    const deltaStart = args.start - item.start;
    if (hasTrim(item) && hasTrim(next)) {
      next.trimStart = item.trimStart + deltaStart * speed;
      if (next.trimStart < 0) {
        throw new OpError("TIME_OUT_OF_BOUNDS", `trimStart would be negative`);
      }
    }
    next.start = args.start;
  }

  if (args.end !== undefined) {
    const deltaEnd = args.end - item.end;
    if (hasTrim(item) && hasTrim(next)) {
      next.trimEnd = item.trimEnd + deltaEnd * speed;
    }
    next.end = args.end;
  }

  if (next.end <= next.start) {
    throw new OpError("TIME_OUT_OF_BOUNDS", `end must be greater than start`);
  }

  return finalize(replaceItem(p, validateItem(next)));
}

/* -------------------------------------------------------------------------- */
/* Delete items                                                               */
/* -------------------------------------------------------------------------- */

export interface DeleteItemsArgs {
  itemIds: string[];
}

export function deleteItems(project: Project, args: DeleteItemsArgs): Project {
  const p = clone(project);
  const toDelete = new Set(args.itemIds);
  // Validate existence & lock state.
  for (const id of toDelete) {
    const { item } = locateItem(p, id);
    assertNotLocked(item);
  }
  const tracks = p.tracks.map((t) => ({
    ...t,
    items: t.items.filter((i) => !toDelete.has(i.id)),
  }));
  return finalize({ ...p, tracks });
}

/* -------------------------------------------------------------------------- */
/* Remove ranges (split-out + delete in-range segments)                       */
/* -------------------------------------------------------------------------- */

export interface RemoveRangesArgs {
  itemId: string;
  /**
   * Timeline-second ranges to cut OUT of the item. The item is split around
   * each range and the in-range segments are deleted. NOTHING else on the
   * timeline shifts — gaps remain where the removed segments were (close them
   * afterwards with moveItem). Ranges must lie within the item's [start, end)
   * and must not touch the item's exact head or tail wholesale in a way that
   * would delete the entire item.
   */
  ranges: Array<{ start: number; end: number }>;
}

/**
 * Split an item around each given timeline-second range and delete the
 * in-range segments, keeping the surviving segments in place (no ripple).
 * Trims for media items are recomputed from each surviving segment's timeline
 * offset (respecting timeRemap speed), matching splitItem's math. The leftmost
 * surviving segment keeps the original id; later segments get fresh ids.
 */
export function removeRanges(project: Project, args: RemoveRangesArgs): Project {
  const p = clone(project);
  const { track, item } = locateItem(p, args.itemId);
  assertNotLocked(item);

  if (!args.ranges || args.ranges.length === 0) {
    throw new OpError("INVALID_ARGS", "removeRanges requires at least one range");
  }

  // Normalize + validate ranges against the item bounds.
  const ranges = args.ranges
    .map((r) => ({ start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start);
  for (const r of ranges) {
    if (r.end <= r.start) {
      throw new OpError(
        "INVALID_ARGS",
        `Range end (${r.end}) must be greater than start (${r.start})`,
      );
    }
    if (r.start < item.start - 1e-9 || r.end > item.end + 1e-9) {
      throw new OpError(
        "TIME_OUT_OF_BOUNDS",
        `Range [${r.start}, ${r.end}] is outside item bounds [${item.start}, ${item.end}]`,
      );
    }
  }
  // Reject overlapping ranges (ambiguous).
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i]!.start < ranges[i - 1]!.end - 1e-9) {
      throw new OpError(
        "INVALID_ARGS",
        `Ranges overlap: [${ranges[i - 1]!.start}, ${ranges[i - 1]!.end}] and [${ranges[i]!.start}, ${ranges[i]!.end}]`,
      );
    }
  }

  // Compute the surviving segments (complement of the removed ranges within
  // the item). Clamp to item bounds and drop zero/negative-width slivers.
  const survivors: Array<{ start: number; end: number }> = [];
  let cursor = item.start;
  for (const r of ranges) {
    const segEnd = Math.max(item.start, Math.min(r.start, item.end));
    if (segEnd - cursor > 1e-6) survivors.push({ start: cursor, end: segEnd });
    cursor = Math.max(cursor, Math.min(r.end, item.end));
  }
  if (item.end - cursor > 1e-6) survivors.push({ start: cursor, end: item.end });

  if (survivors.length === 0) {
    throw new OpError(
      "INVALID_ARGS",
      "removeRanges would delete the entire item; use deleteItems instead",
    );
  }

  const speed =
    "timeRemap" in item && (item as { timeRemap?: TimeRemap }).timeRemap
      ? (item as { timeRemap: TimeRemap }).timeRemap.speed
      : 1;

  // Build a fresh item for each survivor. The first keeps the original id.
  const newItems: Item[] = [];
  survivors.forEach((seg, idx) => {
    const seg2 = clone(item);
    seg2.start = seg.start;
    seg2.end = seg.end;
    if (hasTrim(item) && hasTrim(seg2)) {
      // Source seconds consumed from the item's own head to this segment.
      const headOffset = (seg.start - item.start) * speed;
      const tailOffset = (seg.end - item.start) * speed;
      seg2.trimStart = item.trimStart + headOffset;
      seg2.trimEnd = item.trimStart + tailOffset;
    }
    if (idx > 0) {
      const base =
        "assetId" in item && item.assetId
          ? (item.assetId as string)
          : idPrefixFor(item.type);
      // Recompute id uniqueness against the project + already-minted ids.
      const taken = new Set<string>();
      for (const t of p.tracks) for (const i of t.items) taken.add(i.id);
      for (const ni of newItems) taken.add(ni.id);
      let n = 1;
      while (taken.has(`${base}_${n}`)) n++;
      seg2.id = `${base}_${n}`;
    }
    newItems.push(validateItem(seg2));
  });

  const newTrack: Track = {
    ...track,
    items: track.items
      .flatMap((i) => (i.id === item.id ? newItems : [i]))
      .sort((a, b) => a.start - b.start),
  };
  return finalize(replaceTrack(p, newTrack));
}

/* -------------------------------------------------------------------------- */
/* Ripple delete / insert                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Ripple is scoped PER TRACK, never across all tracks. A track holds one
 * continuous story (the A-roll, one overlay layer, one audio bed); shifting
 * everything on it in lockstep preserves that track's internal timing. But an
 * overlay on another track (a caption, a lower-third, a cutaway) is anchored
 * to a specific moment in a DIFFERENT track's footage — if a ripple delete on
 * the video track silently dragged that overlay along too, the caption would
 * end up captioning the wrong line, or the cutaway would fire over the wrong
 * shot. That desync is invisible until playback and is exactly the failure
 * mode this feature must not introduce. Cross-track alignment is a decision
 * for whoever is watching the timeline, not something a delete/insert should
 * make silently.
 */

export interface RippleDeleteItemsArgs {
  itemIds: string[];
  /**
   * Close the gap across EVERY track, not just the ones holding a deleted item.
   *
   * Per-track ripple (the default) is right when tracks are independent, but on
   * a captioned edit it desynchronises everything downstream: delete one shot
   * and the video track shortens while the captions, titles and SFX sit still,
   * so the picture runs out before the overlays do. This mode treats the
   * deleted time as removed from the TIMELINE — every item after it moves up,
   * on all tracks, and items that straddle the cut are trimmed by the part that
   * was removed.
   */
  allTracks?: boolean;
}

/** Merge the deleted items' time ranges into a sorted, non-overlapping union. */
function mergedSpans(items: Array<{ start: number; end: number }>): Array<[number, number]> {
  const sorted = items
    .map((i) => [i.start, i.end] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + 1e-9) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** Total removed time strictly before `t`. */
function removedBefore(spans: Array<[number, number]>, t: number): number {
  let acc = 0;
  for (const [s, e] of spans) {
    if (e <= t + 1e-9) acc += e - s;
    else if (s < t) acc += t - s;
  }
  return acc;
}

/**
 * Delete items, then close the gap on each affected track by pulling every
 * later item on that SAME track earlier by exactly that track's total
 * deleted span. Tracks with no deleted items are left completely untouched.
 * One op → one undo step, unlike composing deleteItems + moveItem client-side.
 */
export function rippleDeleteItems(
  project: Project,
  args: RippleDeleteItemsArgs,
): Project {
  const p = clone(project);
  const toDelete = new Set(args.itemIds);
  if (toDelete.size === 0) {
    throw new OpError("INVALID_ARGS", "rippleDeleteItems requires at least one itemId");
  }
  for (const id of toDelete) {
    const { item } = locateItem(p, id);
    assertNotLocked(item);
  }

  if (args.allTracks) {
    const deleted = p.tracks.flatMap((t) => t.items.filter((i) => toDelete.has(i.id)));
    const spans = mergedSpans(deleted);
    const tracks = p.tracks.map((t) => {
      const items: typeof t.items = [];
      for (const i of t.items) {
        if (toDelete.has(i.id)) continue;
        const cutInside = removedBefore(spans, i.end) - removedBefore(spans, i.start);
        const dur = itemDuration(i) - cutInside;
        // Wholly inside removed time — nothing of it survives.
        if (dur <= 1e-9) continue;
        const start = Math.max(0, i.start - removedBefore(spans, i.start));
        items.push({ ...i, start, end: start + dur });
      }
      return { ...t, items: items.sort((a, b) => a.start - b.start) };
    });
    return finalize({ ...p, tracks });
  }

  const tracks = p.tracks.map((t) => {
    const deleted = t.items.filter((i) => toDelete.has(i.id));
    if (deleted.length === 0) {
      // Untouched: no deleted item lives on this track.
      return t;
    }
    const span = deleted.reduce((s, i) => s + itemDuration(i), 0);
    const from = Math.min(...deleted.map((i) => i.start));
    const survivors = t.items.filter((i) => !toDelete.has(i.id));
    const shifted = survivors.map((i) => {
      if (i.start < from) return i; // upstream of the earliest deletion: untouched
      const dur = itemDuration(i);
      const start = Math.max(0, i.start - span);
      return { ...i, start, end: start + dur };
    });
    return { ...t, items: shifted.sort((a, b) => a.start - b.start) };
  });
  return finalize({ ...p, tracks });
}

export interface RippleInsertGapArgs {
  trackId: string;
  /** Timeline second at which to open the gap. */
  at: number;
  /** Gap width in seconds; every item starting at/after `at` shifts later by this. */
  duration: number;
}

/**
 * The inverse of a ripple delete: open a gap of `duration` seconds at `at` on
 * one track by pushing every item on that SAME track starting at/after `at`
 * later by `duration`. Items that only overlap `at` (started earlier, still
 * playing) are left alone — opening a gap mid-item would require splitting it,
 * which callers can do explicitly with splitItem first if that's what's wanted.
 * Leaves the gap itself empty; callers add/move an item into it afterwards.
 */
export function rippleInsertGap(
  project: Project,
  args: RippleInsertGapArgs,
): Project {
  if (args.duration <= 0) {
    throw new OpError("INVALID_ARGS", `duration must be > 0, got ${args.duration}`);
  }
  if (args.at < 0) {
    throw new OpError("TIME_OUT_OF_BOUNDS", `at must be >= 0, got ${args.at}`);
  }
  const p = clone(project);
  const track = findTrack(p, args.trackId);
  for (const i of track.items) {
    if (i.start >= args.at - 1e-9) assertNotLocked(i);
  }
  const shifted = track.items.map((i) => {
    if (i.start < args.at - 1e-9) return i; // before the gap: untouched
    const dur = itemDuration(i);
    const start = i.start + args.duration;
    return { ...i, start, end: start + dur };
  });
  const newTrack: Track = {
    ...track,
    items: shifted.sort((a, b) => a.start - b.start),
  };
  return finalize(replaceTrack(p, newTrack));
}

/* -------------------------------------------------------------------------- */
/* Set reference video (project-level style reference)                        */
/* -------------------------------------------------------------------------- */

export interface SetReferenceVideoArgs {
  /** Asset id to mark as the style reference, or null to clear it. */
  assetId: string | null;
}

export function setReferenceVideo(
  project: Project,
  args: SetReferenceVideoArgs,
): Project {
  const p = clone(project);
  if (args.assetId === null) {
    delete (p as { referenceAssetId?: string }).referenceAssetId;
  } else {
    p.referenceAssetId = args.assetId;
  }
  return finalize(p);
}

/* -------------------------------------------------------------------------- */
/* Clone item                                                                 */
/* -------------------------------------------------------------------------- */

export interface CloneItemArgs {
  itemId: string;
  /** Optional new start; defaults to placing right after the original. */
  start?: number;
  /** Optional target track; defaults to the same track. */
  trackId?: string;
}

export function cloneItem(project: Project, args: CloneItemArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);

  const dur = itemDuration(item);
  const newStart = args.start ?? item.end;
  const targetTrackId = args.trackId ?? item.trackId;
  if (!p.tracks.some((t) => t.id === targetTrackId)) {
    throw new OpError("TRACK_NOT_FOUND", `Track not found: ${targetTrackId}`);
  }

  const copy = clone(item);
  const base =
    "assetId" in item && item.assetId
      ? (item.assetId as string)
      : idPrefixFor(item.type);
  copy.id =
    "assetId" in item && item.assetId
      ? nextInstanceId(p, base)
      : nextStandaloneId(p, base);
  copy.start = newStart;
  copy.end = newStart + dur;
  copy.trackId = targetTrackId;
  copy.locked = false;

  const cloned = validateItem(copy);
  const tracks = p.tracks.map((t) =>
    t.id === targetTrackId
      ? { ...t, items: [...t.items, cloned].sort((a, b) => a.start - b.start) }
      : t,
  );
  return finalize({ ...p, tracks });
}

/* -------------------------------------------------------------------------- */
/* Edit item properties (deep partial merge)                                  */
/* -------------------------------------------------------------------------- */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Recursive deep merge; arrays and primitives are replaced wholesale. */
function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return (patch as T) ?? base;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

export interface EditItemPropertiesArgs {
  itemId: string;
  /** Deep-partial patch of item fields (id/type/trackId cannot change here). */
  patch: Record<string, unknown>;
}

export function editItemProperties(
  project: Project,
  args: EditItemPropertiesArgs,
): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);

  const patch = { ...args.patch };
  // Protect identity/structure fields.
  delete patch.id;
  delete patch.type;
  delete patch.trackId;

  const merged = deepMerge(item, patch) as Item;
  return finalize(replaceItem(p, validateItem(merged)));
}

/* -------------------------------------------------------------------------- */
/* Set transform                                                              */
/* -------------------------------------------------------------------------- */

export interface SetTransformArgs {
  itemId: string;
  transform: Partial<Transform>;
}

export function setTransform(project: Project, args: SetTransformArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (!hasTransform(item)) {
    throw new OpError("UNSUPPORTED_ITEM_TYPE", `${item.type} has no transform`);
  }
  const merged = {
    ...item,
    transform: Transform.parse({ ...item.transform, ...args.transform }),
  } as Item;
  return finalize(replaceItem(p, validateItem(merged)));
}

/* -------------------------------------------------------------------------- */
/* Set layout (re-anchor via the Layout DSL) — M2                             */
/* -------------------------------------------------------------------------- */

export interface SetLayoutArgs {
  itemId: string;
  /** A LayoutAnchor ({zone, inset?, offset?, platform?}) or a bare zone name. */
  anchor: LayoutAnchor | LayoutAnchor["zone"];
  /**
   * The item's rendered content size in canvas px, if known, so edge zones keep
   * the item on-canvas (e.g. "bottom" sits it above the bottom edge). Optional.
   */
  box?: ItemBox;
}

/**
 * Re-position an existing visual item using the Layout DSL: resolve the named
 * anchor against the project canvas (+ optional item box) to an {x,y} transform
 * offset and set it. Additive — the item keeps its scale/rotation/opacity.
 */
export function setLayout(project: Project, args: SetLayoutArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (!hasTransform(item)) {
    throw new OpError("UNSUPPORTED_ITEM_TYPE", `${item.type} has no transform to lay out`);
  }
  const { x, y } = resolveLayout(
    args.anchor,
    { width: p.width, height: p.height },
    args.box,
  );
  const merged = {
    ...item,
    transform: Transform.parse({ ...item.transform, x, y }),
  } as Item;
  return finalize(replaceItem(p, validateItem(merged)));
}

/* -------------------------------------------------------------------------- */
/* Write keyframes                                                            */
/* -------------------------------------------------------------------------- */

export interface WriteKeyframesArgs {
  itemId: string;
  /** Keyframes to write. Times are relative to the timeline item's local 0. */
  keyframes: Array<{
    property: string;
    time: number;
    value: number;
    easing?: Easing;
  }>;
  /**
   * "merge" (default): keep existing keyframes for other properties, replace
   * only the properties present in this call.
   * "replace": drop all existing keyframes on the item first.
   */
  mode?: "merge" | "replace";
}

export function writeKeyframes(
  project: Project,
  args: WriteKeyframesArgs,
): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);

  const dur = itemDuration(item);
  // Validate each keyframe time is within [0, duration].
  for (const kf of args.keyframes) {
    if (kf.time < 0 || kf.time > dur + 1e-9) {
      throw new OpError(
        "TIME_OUT_OF_BOUNDS",
        `Keyframe time ${kf.time} out of item bounds [0, ${dur}]`,
        { property: kf.property, time: kf.time },
      );
    }
  }

  const incoming = args.keyframes.map((k) =>
    Keyframe.parse({ easing: "linear", ...k }),
  );
  const touchedProps = new Set(incoming.map((k) => k.property));

  let base: Keyframe[];
  if (args.mode === "replace") {
    base = [];
  } else {
    // Drop existing keyframes for the properties we're rewriting.
    base = item.keyframes.filter((k) => !touchedProps.has(k.property));
  }

  const nextKfs = [...base, ...incoming].sort(
    (a, b) => a.time - b.time || a.property.localeCompare(b.property),
  );
  const next = { ...item, keyframes: nextKfs } as Item;
  return finalize(replaceItem(p, validateItem(next)));
}

/* -------------------------------------------------------------------------- */
/* Write effects                                                              */
/* -------------------------------------------------------------------------- */

export interface WriteEffectsArgs {
  itemId: string;
  add?: Array<{
    name: string;
    params?: Record<string, number | string | boolean>;
    enabled?: boolean;
    id?: string;
  }>;
  update?: Array<{
    id: string;
    params?: Record<string, number | string | boolean>;
    enabled?: boolean;
  }>;
  remove?: string[];
}

export function writeEffects(project: Project, args: WriteEffectsArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);

  let effects = [...item.effects];

  // Removals first.
  if (args.remove?.length) {
    const rm = new Set(args.remove);
    effects = effects.filter((e) => !rm.has(e.id));
  }

  // Updates.
  if (args.update?.length) {
    for (const u of args.update) {
      const idx = effects.findIndex((e) => e.id === u.id);
      if (idx === -1) {
        throw new OpError("INVALID_ARGS", `Effect not found for update: ${u.id}`);
      }
      const current = effects[idx]!;
      effects[idx] = Effect.parse({
        ...current,
        params: u.params ? { ...current.params, ...u.params } : current.params,
        enabled: u.enabled ?? current.enabled,
      });
    }
  }

  // Adds.
  if (args.add?.length) {
    for (const a of args.add) {
      const def = EFFECT_REGISTRY[a.name];
      if (!def) throw new OpError("UNKNOWN_EFFECT", `Unknown effect: ${a.name}`);
      if (!def.supportedTypes.includes(item.type)) {
        throw new OpError(
          "UNSUPPORTED_ITEM_TYPE",
          `Effect ${a.name} does not support ${item.type}`,
        );
      }
      const id = a.id ?? nextEffectId({ ...item, effects } as Item);
      if (effects.some((e) => e.id === id)) {
        throw new OpError("INVALID_ARGS", `Effect id already exists: ${id}`);
      }
      effects.push(
        Effect.parse({
          id,
          name: a.name,
          params: { ...defaultEffectParams(a.name), ...(a.params ?? {}) },
          enabled: a.enabled ?? true,
        }),
      );
    }
  }

  const next = { ...item, effects } as Item;
  return finalize(replaceItem(p, validateItem(next)));
}

/* -------------------------------------------------------------------------- */
/* Masks                                                                      */
/* -------------------------------------------------------------------------- */

export interface SetMaskArgs {
  itemId: string;
  mask: unknown;
}

/**
 * A "path" mask's points render as a CSS `polygon()` clip-path in
 * render-item.tsx, which requires >=3 points to draw anything at all — with
 * fewer, that renderer silently skips the mask branch rather than erroring,
 * so a bad path mask would look like "the tool did nothing" with no signal
 * why. Below the minimum is therefore rejected here instead.
 */
const MASK_PATH_MIN_POINTS = 3;

/**
 * Upper bound on points a path mask is allowed to carry. A traced contour
 * (e.g. SAM2 + marching squares, see SAM2-SPEC.md) can come back with
 * hundreds of points describing curvature a polygon clip-path does not need;
 * left unchecked those bloat the project document and slow down every future
 * parse/diff of it for no visible gain. Real simplification (Douglas-Peucker)
 * belongs upstream of this op, in whatever produces the contour — this is a
 * defensive cap, not a replacement for that.
 */
const MASK_PATH_MAX_POINTS = 200;

/**
 * Enforce the path-mask point-count bounds. Throws below the minimum
 * (nothing sensible can be drawn); uniformly decimates above the maximum
 * (keeps the overall contour shape rather than truncating to a prefix, which
 * would bias the kept points toward one side of the shape).
 */
function normalizePathPoints(
  points: { x: number; y: number }[],
): { x: number; y: number }[] {
  if (points.length < MASK_PATH_MIN_POINTS) {
    throw new OpError(
      "INVALID_ARGS",
      `path mask requires at least ${MASK_PATH_MIN_POINTS} points, got ${points.length}`,
    );
  }
  if (points.length <= MASK_PATH_MAX_POINTS) return points;
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < MASK_PATH_MAX_POINTS; i++) {
    const idx = Math.floor((i * points.length) / MASK_PATH_MAX_POINTS);
    out.push(points[idx]!);
  }
  return out;
}

/**
 * Validate a `Mask.pointTrack` for the invariants `interpolateMaskPoints`
 * (and the eventual pairwise lerp) depends on. Unlike `normalizePathPoints`,
 * this THROWS rather than decimating: a point-track sample must keep exactly
 * the point count it was resampled to upstream (see the engine's
 * contour-resample.ts), because decimating one sample independently of its
 * neighbours would give it a different count than the rest of the track and
 * break index-wise correspondence between samples. A 250-point sample is a
 * caller bug, not something this op should silently "fix" into a different,
 * unrequested shape.
 */
function validatePointTrack(track: MaskPointSample[]): void {
  if (track.length === 0) return;
  let prevTime = -Infinity;
  let pointCount: number | undefined;
  for (const sample of track) {
    if (sample.points.length < MASK_PATH_MIN_POINTS) {
      throw new OpError(
        "INVALID_ARGS",
        `pointTrack sample requires at least ${MASK_PATH_MIN_POINTS} points, got ${sample.points.length}`,
      );
    }
    if (pointCount === undefined) {
      pointCount = sample.points.length;
    } else if (sample.points.length !== pointCount) {
      throw new OpError(
        "INVALID_ARGS",
        `pointTrack samples must have equal point counts, got ${pointCount} and ${sample.points.length}`,
      );
    }
    if (sample.time <= prevTime) {
      throw new OpError(
        "INVALID_ARGS",
        `pointTrack sample times must be strictly increasing, got ${sample.time} after ${prevTime}`,
      );
    }
    prevTime = sample.time;
  }
}

export function setMask(project: Project, args: SetMaskArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  let mask = Mask.parse(args.mask);
  if (mask.pointTrack && mask.pointTrack.length > 0) {
    validatePointTrack(mask.pointTrack);
    mask = { ...mask, points: mask.pointTrack[0]!.points };
  }
  if (mask.shape === "path") {
    mask = { ...mask, points: normalizePathPoints(mask.points ?? []) };
  }
  const next = { ...item, mask } as Item;
  return finalize(replaceItem(p, validateItem(next)));
}

export interface RemoveMaskArgs {
  itemId: string;
}

export function removeMask(project: Project, args: RemoveMaskArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (!item.mask) {
    throw new OpError("MASK_NOT_FOUND", `Item has no mask: ${item.id}`);
  }
  const next = { ...item };
  delete (next as { mask?: Mask }).mask;
  return finalize(replaceItem(p, validateItem(next)));
}

/* -------------------------------------------------------------------------- */
/* Time remap                                                                 */
/* -------------------------------------------------------------------------- */

export interface SetTimeRemapArgs {
  itemId: string;
  /** null removes the remap. */
  timeRemap: Partial<TimeRemap> | null;
}

export function setTimeRemap(project: Project, args: SetTimeRemapArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (item.type !== "video" && item.type !== "audio") {
    throw new OpError("UNSUPPORTED_ITEM_TYPE", `${item.type} cannot be time-remapped`);
  }
  const next = { ...item } as Item & { timeRemap?: TimeRemap };
  if (args.timeRemap === null) {
    delete next.timeRemap;
  } else {
    const current = next.timeRemap ?? { speed: 1, reverse: false };
    next.timeRemap = { ...current, ...args.timeRemap } as TimeRemap;
  }
  return finalize(replaceItem(p, validateItem(next)));
}

/* -------------------------------------------------------------------------- */
/* Volume                                                                     */
/* -------------------------------------------------------------------------- */

export interface SetVolumeArgs {
  itemId: string;
  volume: number;
}

export function setVolume(project: Project, args: SetVolumeArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (!hasVolume(item)) {
    throw new OpError("UNSUPPORTED_ITEM_TYPE", `${item.type} has no volume`);
  }
  const next = { ...item, volume: args.volume } as Item;
  return finalize(replaceItem(p, validateItem(next)));
}

/* -------------------------------------------------------------------------- */
/* Consolidate tracks                                                         */
/* -------------------------------------------------------------------------- */

/** Remove empty tracks and reindex remaining tracks 1..n by current order. */
export function consolidateTracks(project: Project): Project {
  const p = clone(project);
  const nonEmpty = p.tracks
    .filter((t) => t.items.length > 0)
    .sort((a, b) => a.index - b.index);
  nonEmpty.forEach((t, i) => {
    t.index = i + 1;
  });
  return finalize({ ...p, tracks: nonEmpty });
}

/* -------------------------------------------------------------------------- */
/* Resize canvas                                                              */
/* -------------------------------------------------------------------------- */

export interface ResizeCanvasArgs {
  width: number;
  height: number;
  fps?: number;
}

export function resizeCanvas(project: Project, args: ResizeCanvasArgs): Project {
  if (args.width <= 0 || args.height <= 0) {
    throw new OpError("INVALID_ARGS", `width/height must be positive`);
  }
  const p = clone(project);
  p.width = Math.round(args.width);
  p.height = Math.round(args.height);
  if (args.fps !== undefined) {
    if (args.fps <= 0) throw new OpError("INVALID_ARGS", `fps must be positive`);
    p.fps = args.fps;
  }
  return finalize(p);
}

/* -------------------------------------------------------------------------- */
/* Set caption items (words)                                                  */
/* -------------------------------------------------------------------------- */

export interface SetCaptionItemsArgs {
  itemId: string;
  words: Array<{ text: string; start: number; end: number }>;
  style?: Record<string, unknown>;
}

export function setCaptionItems(
  project: Project,
  args: SetCaptionItemsArgs,
): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (item.type !== "caption") {
    throw new OpError("UNSUPPORTED_ITEM_TYPE", `${item.type} is not a caption item`);
  }
  const next = {
    ...item,
    words: args.words,
    style: args.style ? deepMerge(item.style, args.style) : item.style,
  } as Item;
  return finalize(replaceItem(p, validateItem(next)));
}

/* -------------------------------------------------------------------------- */
/* Set project style                                                          */
/* -------------------------------------------------------------------------- */

export interface SetProjectStyleArgs {
  /** Full project style, or null to clear it. */
  style: unknown | null;
}

export function setProjectStyle(
  project: Project,
  args: SetProjectStyleArgs,
): Project {
  const p = clone(project);
  if (args.style === null || args.style === undefined) {
    delete (p as { style?: unknown }).style;
  } else {
    p.style = ProjectStyle.parse(args.style);
  }
  return finalize(p);
}

/* -------------------------------------------------------------------------- */
/* Set blend mode                                                             */
/* -------------------------------------------------------------------------- */

/** Item types that carry a visual wrapper and support mix-blend-mode. */
const BLENDABLE = new Set<ItemType>([
  "video",
  "image",
  "text",
  "shape",
  "caption",
  "motionGraphic",
]);

export interface SetBlendModeArgs {
  itemId: string;
  /** A BlendMode, "normal", or null to clear (reverts to normal). */
  blendMode: string | null;
}

export function setBlendMode(project: Project, args: SetBlendModeArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (!BLENDABLE.has(item.type)) {
    throw new OpError(
      "UNSUPPORTED_ITEM_TYPE",
      `${item.type} items have no visual wrapper for blend modes`,
    );
  }
  const next = { ...item } as Item & { blendMode?: string };
  if (args.blendMode === null || args.blendMode === "normal") {
    delete next.blendMode;
  } else {
    next.blendMode = BlendMode.parse(args.blendMode);
  }
  return finalize(replaceItem(p, validateItem(next as Item)));
}

/* -------------------------------------------------------------------------- */
/* Set transition (Wave 16-Q1)                                                */
/* -------------------------------------------------------------------------- */

/** Item types that render a visual wrapper and can carry boundary transitions. */
const TRANSITIONABLE = new Set<ItemType>([
  "video",
  "image",
  "text",
  "shape",
  "caption",
  "motionGraphic",
]);

export interface SetTransitionArgs {
  itemId: string;
  /** Which edge: "in" (item head) or "out" (item tail). */
  edge: "in" | "out";
  /**
   * A transition ({kind, duration}) to set on the edge, or null to clear it.
   * `duration` defaults to 0.5s.
   */
  transition: { kind: string; duration?: number } | null;
}

/**
 * Set (or clear) a boundary transition on an item's in/out edge. Additive: only
 * the targeted edge changes; the other edge and every other field are untouched.
 * Transitions are visual-only, so audio items are rejected.
 */
export function setTransition(project: Project, args: SetTransitionArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (!TRANSITIONABLE.has(item.type)) {
    throw new OpError(
      "UNSUPPORTED_ITEM_TYPE",
      `${item.type} items cannot carry a boundary transition`,
    );
  }
  if (args.edge !== "in" && args.edge !== "out") {
    throw new OpError("INVALID_ARGS", `edge must be "in" or "out", got ${args.edge}`);
  }
  const key = args.edge === "in" ? "transitionIn" : "transitionOut";
  const next = { ...item } as Item & {
    transitionIn?: Transition;
    transitionOut?: Transition;
  };
  if (args.transition === null) {
    delete next[key];
  } else {
    next[key] = Transition.parse(args.transition);
  }
  return finalize(replaceItem(p, validateItem(next as Item)));
}

/* -------------------------------------------------------------------------- */
/* Set project persona (Wave 17)                                              */
/* -------------------------------------------------------------------------- */

export interface SetProjectPersonaArgs {
  /**
   * The persona ("mode") id to activate for this project, or null to clear it.
   * The op only stores the id — the persona record lives in the engine
   * `personas` table. Validation that the id exists happens at the engine
   * boundary; the pure op is intentionally permissive so the timeline package
   * stays dependency-free.
   */
  personaId: string | null;
}

/**
 * Set (or clear) the project's active persona id. Additive + project-level: no
 * item is touched. Passing null removes the field so the doc stays minimal.
 */
export function setProjectPersona(
  project: Project,
  args: SetProjectPersonaArgs,
): Project {
  const p = clone(project);
  if (args.personaId === null || args.personaId === undefined || args.personaId === "") {
    delete (p as { personaId?: string }).personaId;
  } else {
    if (typeof args.personaId !== "string") {
      throw new OpError("INVALID_ARGS", "personaId must be a string or null");
    }
    p.personaId = args.personaId;
  }
  return finalize(p);
}

/* -------------------------------------------------------------------------- */
/* Set project brand kit (M1)                                                 */
/* -------------------------------------------------------------------------- */

export interface SetProjectBrandKitArgs {
  /**
   * The brand kit id to attach to this project, or null to detach. The op only
   * stores the id — the kit record lives in the engine `brand_kits` table.
   * Existence + ownership are validated at the engine boundary; the pure op is
   * permissive so the timeline package stays dependency-free.
   *
   * Optionally carries a `style` (a resolved ProjectStyle derived from the kit)
   * so attaching a kit also updates the render-time project style in one op. Pass
   * `style: null` (or omit) to leave the project style untouched.
   */
  brandKitId: string | null;
  style?: unknown | null;
}

/**
 * Set (or clear) the project's attached brand kit id, and optionally set the
 * derived project style in the same op. Additive + project-level: no item is
 * touched. Passing null removes the field so the doc stays minimal.
 */
export function setProjectBrandKit(
  project: Project,
  args: SetProjectBrandKitArgs,
): Project {
  const p = clone(project);
  if (args.brandKitId === null || args.brandKitId === undefined || args.brandKitId === "") {
    delete (p as { brandKitId?: string }).brandKitId;
  } else {
    if (typeof args.brandKitId !== "string") {
      throw new OpError("INVALID_ARGS", "brandKitId must be a string or null");
    }
    p.brandKitId = args.brandKitId;
  }
  if (args.style !== undefined) {
    if (args.style === null) {
      delete (p as { style?: unknown }).style;
    } else {
      p.style = ProjectStyle.parse(args.style);
    }
  }
  return finalize(p);
}

/* -------------------------------------------------------------------------- */
/* Markers (Vyra parity: ruler pins flagging moments of interest)             */
/* -------------------------------------------------------------------------- */

function locateMarker(project: Project, markerId: string): Marker {
  const m = project.markers.find((mk) => mk.id === markerId);
  if (!m) throw new OpError("MARKER_NOT_FOUND", `Marker not found: ${markerId}`);
  return m;
}

export interface AddMarkerArgs {
  time: number;
  label?: string;
  color?: string;
  /** Explicit id; auto-minted as `marker_N` when omitted. */
  id?: string;
}

export function addMarker(project: Project, args: AddMarkerArgs): Project {
  const p = clone(project);
  if (args.time < 0) {
    throw new OpError("TIME_OUT_OF_BOUNDS", `time must be >= 0, got ${args.time}`);
  }
  const id = args.id ?? nextMarkerId(p);
  if (p.markers.some((m) => m.id === id)) {
    throw new OpError("INVALID_ARGS", `Marker id already exists: ${id}`);
  }
  const marker = Marker.parse({ id, time: args.time, label: args.label ?? "", color: args.color });
  p.markers = [...p.markers, marker].sort((a, b) => a.time - b.time);
  return finalize(p);
}

export interface RenameMarkerArgs {
  markerId: string;
  label: string;
}

export function renameMarker(project: Project, args: RenameMarkerArgs): Project {
  const p = clone(project);
  const marker = locateMarker(p, args.markerId);
  const next = Marker.parse({ ...marker, label: args.label });
  p.markers = p.markers.map((m) => (m.id === next.id ? next : m));
  return finalize(p);
}

export interface MoveMarkerArgs {
  markerId: string;
  time: number;
}

export function moveMarker(project: Project, args: MoveMarkerArgs): Project {
  const p = clone(project);
  const marker = locateMarker(p, args.markerId);
  if (args.time < 0) {
    throw new OpError("TIME_OUT_OF_BOUNDS", `time must be >= 0, got ${args.time}`);
  }
  const next = Marker.parse({ ...marker, time: args.time });
  p.markers = p.markers
    .map((m) => (m.id === next.id ? next : m))
    .sort((a, b) => a.time - b.time);
  return finalize(p);
}

export interface DeleteMarkerArgs {
  markerId: string;
}

export function deleteMarker(project: Project, args: DeleteMarkerArgs): Project {
  const p = clone(project);
  locateMarker(p, args.markerId); // throws MARKER_NOT_FOUND if missing
  p.markers = p.markers.filter((m) => m.id !== args.markerId);
  return finalize(p);
}

/* -------------------------------------------------------------------------- */
/* Ripple gap                                                                 */
/* -------------------------------------------------------------------------- */

export interface RippleGapArgs {
  /** Start of the range to remove, in timeline seconds. */
  start: number;
  /** End of the range to remove, exclusive. */
  end: number;
}

/**
 * Remove a span of time from the WHOLE timeline and close the hole.
 *
 * Every track moves together. That is the point: a cut only stays in sync if
 * the picture, its captions and the cutaways over it all shift by the same
 * amount. Rippling one track alone slides the footage out from under the
 * captions written for it.
 *
 * Per item, against the removed range:
 *
 *   entirely inside    deleted. The audio under it is gone, so a caption there
 *                      would show words nobody says.
 *   ends INSIDE it     tail cut back to the range start — its tail pointed at
 *                      picture that no longer exists.
 *   spans PAST it      shortened by the range length only. Cutting these back
 *                      to the range start would throw away everything after
 *                      the gap too: a 0.038s gap once cost a caption 0.368s.
 *   entirely after     shifted left by the range length, duration untouched.
 *
 * Caption `words` carry absolute timeline seconds, so a shifted caption has to
 * take its words with it — `moveItem` does this, and so does the shift here.
 * Without it the words fall outside their own item window and the caption
 * renders completely empty.
 */
export function rippleGap(project: Project, args: RippleGapArgs): Project {
  const { start, end } = args;
  if (!(end > start)) {
    throw new OpError("INVALID_ARGS", `end (${end}) must be greater than start (${start})`);
  }
  if (start < 0) {
    throw new OpError("TIME_OUT_OF_BOUNDS", `start must be >= 0, got ${start}`);
  }
  const delta = end - start;
  const EPS = 1e-6;
  const p = clone(project);

  for (const track of p.tracks) {
    const kept: Item[] = [];
    for (const item of track.items) {
      const inside = item.start >= start - EPS && item.end <= end + EPS;
      if (inside) {
        assertNotLocked(item);
        continue;
      }
      const next = clone(item);
      const speed =
        "timeRemap" in item && (item as { timeRemap?: TimeRemap }).timeRemap
          ? (item as { timeRemap: TimeRemap }).timeRemap.speed
          : 1;

      if (item.start >= end - EPS) {
        // entirely after the gap: slide left, keep the duration
        assertNotLocked(item);
        const shift = -delta;
        next.start = item.start + shift;
        next.end = item.end + shift;
        if (next.type === "caption") {
          next.words = next.words.map((w) => ({ ...w, start: w.start + shift, end: w.end + shift }));
        }
      } else if (item.end > start + EPS) {
        // straddles the gap
        assertNotLocked(item);
        const newEnd = item.end <= end + EPS ? start : item.end - delta;
        if (hasTrim(item) && hasTrim(next)) {
          next.trimEnd = item.trimEnd + (newEnd - item.end) * speed;
        }
        next.end = newEnd;
        if (next.end <= next.start + EPS) continue; // nothing left of it
      }
      kept.push(validateItem(next));
    }
    track.items = kept.sort((a, b) => a.start - b.start);
  }
  return finalize(p);
}

/* -------------------------------------------------------------------------- */
/* detachAudio                                                                */
/* -------------------------------------------------------------------------- */

export interface DetachAudioArgs {
  itemId: string;
  /** Audio track to land on. Defaults to the first one, or a new one. */
  trackId?: string;
}

/**
 * Split a video clip's sound onto its own audio clip.
 *
 * Until now a video's audio existed only as a single `volume` number buried on
 * the picture item: you could make it louder or silent, and nothing else. You
 * could not see where the dialogue was, trim a breath off the front, fade it
 * under music, or keep the sound running while the picture cut away — all of
 * which are ordinary edits, and all of which needed the audio to be a clip.
 *
 * The detached clip mirrors the source window exactly (trims, speed, fixed-audio
 * choice), so it plays the same sound in the same place; the picture is muted
 * rather than altered. Detaching twice is refused instead of quietly stacking a
 * second copy over the first, which would double the level.
 */
export function detachAudio(project: Project, args: DetachAudioArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (item.type !== "video") {
    throw new OpError("UNSUPPORTED_ITEM_TYPE", `${item.type} has no audio to detach`);
  }
  const video = item as Item & {
    assetId: string; trimStart: number; trimEnd: number; volume?: number;
    timeRemap?: TimeRemap; useFixedAudio?: boolean;
  };
  if ((video.volume ?? 1) === 0) {
    throw new OpError("INVALID_ARGS", `${item.id} is already silent — its audio may already be detached`);
  }

  let trackId = args.trackId;
  if (trackId) {
    const target = p.tracks.find((t) => t.id === trackId);
    if (!target) throw new OpError("TRACK_NOT_FOUND", `Track not found: ${trackId}`);
    if (target.kind !== "audio") {
      throw new OpError("INVALID_ARGS", `Track ${trackId} is not an audio track`);
    }
  } else {
    const existing = p.tracks.find((t) => t.kind === "audio");
    if (existing) trackId = existing.id;
    else {
      const maxIndex = p.tracks.reduce((m, t) => Math.max(m, t.index), 0);
      const fresh = { id: nextTrackId(p), index: maxIndex + 1, kind: "audio" as const, items: [], name: "audio" };
      p.tracks.push(fresh);
      trackId = fresh.id;
    }
  }

  const audio = {
    id: nextStandaloneId(p, "audio"),
    type: "audio" as const,
    trackId,
    start: item.start,
    end: item.end,
    assetId: video.assetId,
    trimStart: video.trimStart,
    trimEnd: video.trimEnd,
    volume: video.volume ?? 1,
    locked: false,
    effects: [],
    keyframes: [],
    ...(video.timeRemap ? { timeRemap: { ...video.timeRemap } } : {}),
    ...(video.useFixedAudio ? { useFixedAudio: true } : {}),
  };

  const muted = { ...video, volume: 0 } as Item;
  let next = replaceItem(p, validateItem(muted));
  const track = next.tracks.find((t) => t.id === trackId)!;
  track.items.push(validateItem(audio as unknown as Item));
  track.items.sort((a, b) => a.start - b.start);
  return finalize(next);
}

/* -------------------------------------------------------------------------- */
/* applyCameraMove                                                            */
/* -------------------------------------------------------------------------- */

export interface ApplyCameraMoveArgs {
  itemId: string;
  /** One of CAMERA_MOVES. */
  move: CameraMove;
  /** 0..2, 1 is the house default. */
  intensity?: number;
  /** Seconds into the item to trigger it (punchIn, pulse, snapZoom). */
  atSeconds?: number;
}

/**
 * Put an eased zoom gesture on a clip.
 *
 * Writes the scale channel wholesale, so re-applying replaces the move rather
 * than stacking a second one on top — two overlapping zooms on one clip is
 * never what anybody meant, and the result is a scale that creeps up every time
 * you press the button.
 *
 * The move is computed against the item's CURRENT scale, so a clip already
 * cover-fitted to the canvas zooms from where it sits instead of snapping back
 * to an absolute 1 and letterboxing itself.
 */
export function applyCameraMove(project: Project, args: ApplyCameraMoveArgs): Project {
  const p = clone(project);
  const { item } = locateItem(p, args.itemId);
  assertNotLocked(item);
  if (item.type === "audio") {
    throw new OpError("UNSUPPORTED_ITEM_TYPE", "audio has nothing to zoom");
  }
  const base =
    (item as { transform?: { scale?: number } }).transform?.scale ?? 1;
  const keyframes = cameraMoveKeyframes(args.move, {
    durationSeconds: itemDuration(item),
    baseScale: base,
    intensity: args.intensity,
    atSeconds: args.atSeconds,
  });
  if (keyframes.length === 0) {
    throw new OpError(
      "INVALID_ARGS",
      `${args.itemId} is too short for a ${args.move} to read`,
    );
  }
  return writeKeyframes(p, { itemId: args.itemId, keyframes, mode: "merge" });
}
