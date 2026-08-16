import type { Item, Marker, Project, Track } from "./schema.js";

/**
 * Timeline query + serialization. `getContext` powers both the web UI's
 * timeline mirror and the MCP `context` tool: a lightweight overview plus
 * opt-in detail sections, optionally scoped to a time range.
 */

/* -------------------------------------------------------------------------- */
/* Basic helpers                                                              */
/* -------------------------------------------------------------------------- */

export function findItem(
  project: Project,
  itemId: string,
): { track: Track; item: Item } | undefined {
  for (const track of project.tracks) {
    const item = track.items.find((i) => i.id === itemId);
    if (item) return { track, item };
  }
  return undefined;
}

/** All items overlapping [start, end). */
export function getItemsInRange(
  project: Project,
  start: number,
  end: number,
): Item[] {
  const out: Item[] = [];
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (item.start < end && item.end > start) out.push(item);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Project duration = override, else the max item end (0 if empty). */
export function projectDuration(project: Project): number {
  if (project.durationOverride != null) return project.durationOverride;
  let max = 0;
  for (const t of project.tracks) {
    for (const i of t.items) if (i.end > max) max = i.end;
  }
  return max;
}

/* -------------------------------------------------------------------------- */
/* Context serialization                                                      */
/* -------------------------------------------------------------------------- */

export type ContextInclude =
  | "content"
  | "effects"
  | "keyframes"
  | "masks";

export interface GetContextOptions {
  /** Detail sections to include beyond the lightweight overview. */
  include?: ContextInclude[];
  /** Scope to items overlapping this time window. */
  startSeconds?: number;
  endSeconds?: number;
}

/** Short human label for an item, used in the lightweight overview. */
function shortLabel(item: Item): string {
  switch (item.type) {
    case "text":
      return truncate(item.text, 40) || "(empty text)";
    case "caption":
      return truncate(item.words.map((w) => w.text).join(" "), 40) || "(captions)";
    case "shape":
      return `${item.shape}`;
    case "motionGraphic":
      return "motion graphic";
    case "video":
    case "audio":
    case "image":
      return item.assetId;
  }
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function round(n: number, dp = 3): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

export interface LightweightItem {
  id: string;
  type: string;
  start: number;
  end: number;
  label: string;
  locked: boolean;
  hasEffects: boolean;
  hasKeyframes: boolean;
  hasMask: boolean;
}

export interface LightweightTrack {
  id: string;
  index: number;
  kind: string;
  items: LightweightItem[];
}

export interface TimelineContext {
  project: {
    id: string;
    name: string;
    fps: number;
    width: number;
    height: number;
    duration: number;
    version: number;
  };
  tracks: LightweightTrack[];
  /**
   * Ruler pins (Vyra parity). Always surfaced in the lightweight overview —
   * markers are cheap (id/time/label/color) and agents need them to navigate
   * without opting into a detail section. Scoped by startSeconds/endSeconds
   * like items when a range is given.
   */
  markers: Marker[];
  /** Present only when include sections are requested. */
  detail?: Record<string, unknown>;
}

/**
 * Serialize timeline state. Lightweight by default; pass `include` for
 * `content` / `effects` / `keyframes` / `masks` detail. Scope with
 * `startSeconds` / `endSeconds`.
 */
export function getContext(
  project: Project,
  opts: GetContextOptions = {},
): TimelineContext {
  const include = new Set(opts.include ?? []);
  const scoped =
    opts.startSeconds != null || opts.endSeconds != null;
  const rangeStart = opts.startSeconds ?? -Infinity;
  const rangeEnd = opts.endSeconds ?? Infinity;

  const inRange = (i: Item) =>
    !scoped || (i.start < rangeEnd && i.end > rangeStart);

  const tracks: LightweightTrack[] = project.tracks
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((t) => ({
      id: t.id,
      index: t.index,
      kind: t.kind,
      items: t.items
        .filter(inRange)
        .sort((a, b) => a.start - b.start)
        .map(
          (i): LightweightItem => ({
            id: i.id,
            type: i.type,
            start: round(i.start),
            end: round(i.end),
            label: shortLabel(i),
            locked: i.locked,
            hasEffects: i.effects.length > 0,
            hasKeyframes: i.keyframes.length > 0,
            hasMask: i.mask != null,
          }),
        ),
    }));

  const ctx: TimelineContext = {
    project: {
      id: project.id,
      name: project.name,
      fps: project.fps,
      width: project.width,
      height: project.height,
      duration: round(projectDuration(project)),
      version: project.version,
    },
    tracks,
    markers: project.markers
      .filter((m) => !scoped || (m.time >= rangeStart && m.time < rangeEnd))
      .map((m) => ({ ...m, time: round(m.time) })),
  };

  if (include.size === 0) return ctx;

  const detail: Record<string, unknown> = {};
  const allItems = project.tracks
    .flatMap((t) => t.items)
    .filter(inRange);

  if (include.has("content")) {
    detail.content = allItems.map((i) => contentDetail(i));
  }
  if (include.has("effects")) {
    detail.effects = allItems
      .filter((i) => i.effects.length > 0)
      .map((i) => ({ itemId: i.id, effects: i.effects }));
  }
  if (include.has("keyframes")) {
    detail.keyframes = allItems
      .filter((i) => i.keyframes.length > 0)
      .map((i) => ({ itemId: i.id, keyframes: i.keyframes }));
  }
  if (include.has("masks")) {
    detail.masks = allItems
      .filter((i) => i.mask != null)
      .map((i) => ({ itemId: i.id, mask: i.mask }));
  }

  ctx.detail = detail;
  return ctx;
}

/** Full per-item content payload for the `content` detail section. */
function contentDetail(item: Item): Record<string, unknown> {
  const base = {
    id: item.id,
    type: item.type,
    trackId: item.trackId,
    start: round(item.start),
    end: round(item.end),
    locked: item.locked,
  };
  // Spread everything except the heavy arrays already covered elsewhere.
  const { effects: _e, keyframes: _k, mask: _m, ...rest } = item as Record<
    string,
    unknown
  > & { effects: unknown; keyframes: unknown; mask: unknown };
  return { ...base, ...rest };
}
