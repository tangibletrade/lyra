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

/** Picture clips, in timeline order — the things overlays sit above. */
function picture(project: Project): Array<Item & { assetId: string; trimStart: number; trimEnd: number }> {
  const out: Array<Item & { assetId: string; trimStart: number; trimEnd: number }> = [];
  for (const track of project.tracks) {
    if (track.kind !== "video") continue;
    for (const item of track.items) {
      if ((item.type === "video" || item.type === "image") && "assetId" in item) {
        out.push(item as Item & { assetId: string; trimStart: number; trimEnd: number });
      }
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
      return { assetId: clip.assetId, sourceTime: +(clip.trimStart + into).toFixed(4) };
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
