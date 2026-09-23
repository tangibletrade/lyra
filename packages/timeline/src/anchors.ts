/**
 * Keep overlays attached to the footage they annotate.
 *
 * An overlay's position is a timeline second, but its MEANING is a moment in
 * the footage. Move or extend the clip underneath and those two come apart: the
 * price card that belonged on the laksa ends up over people talking, the
 * caption naming a dish plays while a different dish is on screen. Both
 * happened, repeatedly, on a real edit — and each time the repair was the same
 * manual mapping through the old layout and back through the new one.
 *
 * `anchorOf` captures that mapping once, at the moment the overlay is placed.
 * `resyncAnchored` replays it against the current cut. Both are pure: no I/O,
 * no renderer, so the rules can be tested directly.
 */
import type { Item, Project } from "./schema.js";

/**
 * Picture clips, in timeline order — the things overlays sit above.
 *
 * Only clips that carry a real source window qualify. A still placed on a video
 * track (b-roll photo, screenshot) has no `trimStart`, so `trimStart + into`
 * evaluated to NaN, which `JSON.stringify` writes as `null` — an anchor the
 * schema rejects. One of those makes the whole project fail validation on every
 * read AND write, so the timeline becomes unopenable rather than merely
 * mis-anchored. Anchoring to a still is meaningless anyway: there is no source
 * moment to hold on to.
 */
function picture(project: Project): Array<Item & { assetId: string; trimStart: number; trimEnd: number }> {
  const out: Array<Item & { assetId: string; trimStart: number; trimEnd: number }> = [];
  for (const track of project.tracks) {
    if (track.kind !== "video") continue;
    for (const item of track.items) {
      if (item.type !== "video" && item.type !== "image") continue;
      if (!("assetId" in item)) continue;
      const { trimStart, trimEnd } = item as { trimStart?: unknown; trimEnd?: unknown };
      if (!Number.isFinite(trimStart) || !Number.isFinite(trimEnd)) continue;
      out.push(item as Item & { assetId: string; trimStart: number; trimEnd: number });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function speedOf(item: Item): number {
  const r = (item as { timeRemap?: { speed?: number } }).timeRemap;
  return r?.speed && r.speed > 0 ? r.speed : 1;
}

/**
 * The source moment a timeline second lands on, given the current cut.
 *
 * Honours time-remapping: on a clip at 0.5x, one timeline second consumes half
 * a second of source, and an anchor that ignored that would drift by more the
 * further into the clip it sat.
 */
export function sourceAt(
  project: Project,
  timelineSeconds: number,
): { assetId: string; sourceTime: number } | null {
  for (const clip of picture(project)) {
    if (timelineSeconds >= clip.start - 1e-6 && timelineSeconds < clip.end) {
      const into = (timelineSeconds - clip.start) * speedOf(clip);
      const sourceTime = +(clip.trimStart + into).toFixed(4);
      // Belt and braces: never hand back a non-finite anchor. Serialised, it
      // becomes null and the doc stops validating everywhere.
      if (!Number.isFinite(sourceTime)) return null;
      return { assetId: clip.assetId, sourceTime };
    }
  }
  return null;
}

/** Where a source moment sits on the timeline now, or null if it was cut out. */
export function timelineAt(
  project: Project,
  assetId: string,
  sourceTime: number,
): number | null {
  for (const clip of picture(project)) {
    if (clip.assetId !== assetId) continue;
    if (sourceTime >= clip.trimStart - 1e-6 && sourceTime < clip.trimEnd) {
      return +(clip.start + (sourceTime - clip.trimStart) / speedOf(clip)).toFixed(4);
    }
  }
  return null;
}

/** The anchor an item would get if pinned to the footage under its start. */
export function anchorOf(
  project: Project,
  item: Item,
): { assetId: string; sourceTime: number } | null {
  return sourceAt(project, item.start);
}

export interface ResyncResult {
  /** Items whose start should change, and to what. */
  moves: Array<{ itemId: string; from: number; to: number }>;
  /** Anchored items whose footage is no longer in the cut at all. */
  orphaned: Array<{ itemId: string; assetId: string; sourceTime: number }>;
}

/**
 * Work out where every anchored overlay should now sit.
 *
 * Returns a plan rather than a mutated project: moving items is the caller's
 * job (and it may want to apply them last-first, or show them first). An
 * overlay whose footage was trimmed out is reported as ORPHANED rather than
 * guessed at — silently parking it somewhere plausible is how a card ends up
 * over the wrong dish, which is the failure this exists to prevent.
 */
export function resyncAnchored(project: Project, tolerance = 0.02): ResyncResult {
  const moves: ResyncResult["moves"] = [];
  const orphaned: ResyncResult["orphaned"] = [];
  for (const track of project.tracks) {
    if (track.kind === "video") continue; // the picture defines the mapping
    for (const item of track.items) {
      const a = (item as { anchor?: { assetId: string; sourceTime: number } }).anchor;
      if (!a) continue;
      const target = timelineAt(project, a.assetId, a.sourceTime);
      if (target === null) {
        orphaned.push({ itemId: item.id, assetId: a.assetId, sourceTime: a.sourceTime });
        continue;
      }
      if (Math.abs(target - item.start) > tolerance) {
        moves.push({ itemId: item.id, from: item.start, to: target });
      }
    }
  }
  // Last-first, so a move never transiently lands on a neighbour it is about
  // to vacate.
  moves.sort((a, b) => b.to - a.to);
  return { moves, orphaned };
}

/* -------------------------------------------------------------------------- */
/* Automatic maintenance                                                      */
/* -------------------------------------------------------------------------- */

/** Did the picture's timing change between two versions of the doc? */
function pictureMoved(before: Project, after: Project): boolean {
  const key = (p: Project) =>
    picture(p)
      .map((c) => `${c.id}:${c.start}:${c.end}:${c.trimStart}:${c.trimEnd}:${speedOf(c)}`)
      .join("|");
  return key(before) !== key(after);
}

/**
 * Keep anchors true across an edit, without fighting the person editing.
 *
 * Two rules, and the distinction between them is the whole design:
 *
 *   - An overlay the user just MOVED has been re-aimed on purpose. Its anchor
 *     is rewritten to wherever it now sits; dragging it back would make the
 *     feature an obstacle.
 *   - When the PICTURE's timing changes, every other anchored overlay follows
 *     the footage it was pinned to. This is the case that kept breaking by
 *     hand: extend a clip and the cards downstream silently annotate the wrong
 *     thing.
 *
 * Overlays with no anchor are never touched, so existing projects behave
 * exactly as before until something pins them.
 */
export function autoAnchor(before: Project, after: Project, touchedIds: readonly string[] = []): Project {
  const touched = new Set(touchedIds);
  const picturePresent = picture(after).length > 0;
  if (!picturePresent) return after;

  // 1. (Re)pin overlays the caller just added or moved.
  let next: Project = {
    ...after,
    tracks: after.tracks.map((track) => {
      if (track.kind === "video") return track;
      return {
        ...track,
        items: track.items.map((item) => {
          const existing = (item as { anchor?: unknown }).anchor;
          const isNew = !before.tracks.some((t) => t.items.some((i) => i.id === item.id));
          if (!isNew && !(touched.has(item.id) && existing)) return item;
          const a = anchorOf(after, item);
          return a ? ({ ...item, anchor: a } as typeof item) : item;
        }),
      };
    }),
  };

  // 2. Everything else anchored follows the footage.
  if (pictureMoved(before, after)) {
    const { moves } = resyncAnchored(next);
    const byId = new Map(moves.filter((m) => !touched.has(m.itemId)).map((m) => [m.itemId, m.to]));
    if (byId.size > 0) {
      next = {
        ...next,
        tracks: next.tracks.map((track) =>
          track.kind === "video"
            ? track
            : {
                ...track,
                items: track.items.map((item) => {
                  const to = byId.get(item.id);
                  if (to === undefined) return item;
                  return { ...item, start: to, end: to + (item.end - item.start) } as typeof item;
                }),
              },
        ),
      };
    }
  }
  return next;
}
