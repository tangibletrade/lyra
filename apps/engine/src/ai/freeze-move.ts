import type { Project } from "@lyra/timeline";
import type { OpSpec } from "../services/apply-ops.js";
import { freezeScratch, type OpSpecLite } from "../meme/moves.js";
import { deriveClimax } from "./sound-design.js";
import type { CuePoints } from "./cue-points.js";

/**
 * "Incorporate that Instagram edit's moves" — freezes. `ai/reference-moves.ts`
 * reads how many freeze-frame moments the reference used
 * (`MovesProfile.suggest.freezes`); when it used at least one, the vlog
 * builder places a SINGLE freeze + record-scratch (`meme/moves.ts`'s
 * `freezeScratch`) at the cut's own climax, the same instant sound design's
 * bright ding lands on (`ai/sound-design.ts`'s `deriveClimax`) — so the two
 * agree on the moment by construction, not by coincidence.
 *
 * Deliberately a SINGLE freeze: the reference's count (0-3) says "this edit
 * uses freezes as a move", not "reproduce N of them" — there is exactly one
 * climax to hang it on.
 */

/** Shortest main-track clip worth freezing on — anything shorter has no room
 *  to hold a frame without swallowing the whole shot. */
const MIN_ITEM_SECONDS = 2.0;
/** Keep the freeze clear of the clip's own cut in/out. */
const EDGE_GUARD = 0.5;
/** Where a moment nudged off the tail edge lands instead. */
const TAIL_NUDGE = 0.6;
/** Stay this far from any cue the caller wants left alone (cast-intro cues). */
const AVOID_WINDOW = 1.0;

/** The dedicated overlay track this move owns, mirroring `t_broll`. */
const MOVES_TRACK_ID = "t_moves";
const MOVES_TRACK_NAME = "Moves";

export interface FreezePlan {
  ops: OpSpec[];
  /** Absent when no qualifying moment was found — `ops` is then empty. */
  at?: number;
  itemId?: string;
  holdSeconds: number;
  summary: string;
}

interface PlacedItem {
  id: string;
  trackId: string;
  type: string;
  start: number;
  end: number;
}

function mainTrackItemAt(project: Project, t: number): PlacedItem | null {
  const videoTracks = [...project.tracks]
    .filter((track) => track.kind === "video")
    .sort((a, b) => a.index - b.index);
  for (const track of videoTracks) {
    const item = track.items.find(
      (i) => i.type === "video" && i.start <= t && t < i.end,
    ) as PlacedItem | undefined;
    if (item) return item;
  }
  return null;
}

/**
 * Pick the moment to freeze on: the cut's climax (`deriveClimax`), landed on
 * the main-track video item playing there. Pure — no I/O, so it is trivially
 * testable and safe to call speculatively.
 *
 * Returns null when there is nothing to freeze on: no transcript keywords
 * (`deriveClimax` itself needs some), no main-track picture at that instant,
 * the item is too short to hold a freeze in, or the only candidate moment
 * lands too close to the item's own edges or to a caller-supplied moment to
 * avoid (the cast intro's freeze/ding cues) with no room left to nudge into.
 */
export function pickFreezeMoment(
  doc: Project,
  cues: CuePoints,
  opts?: { avoidSeconds?: number[] },
): { at: number; itemId: string } | null {
  const climax = deriveClimax(cues, doc);
  if (climax == null) return null;

  const item = mainTrackItemAt(doc, climax);
  if (!item) return null;

  const duration = item.end - item.start;
  if (duration < MIN_ITEM_SECONDS) return null;

  let at = climax;
  if (at - item.start < EDGE_GUARD) {
    at = item.start + EDGE_GUARD;
  } else if (item.end - at < EDGE_GUARD) {
    at = item.end - TAIL_NUDGE;
  }
  if (at < item.start || at >= item.end) return null;

  const avoid = opts?.avoidSeconds ?? [];
  if (avoid.some((a) => Math.abs(at - a) < AVOID_WINDOW)) return null;

  return { at, itemId: item.id };
}

type FreezeRunner = (
  doc: Project,
  args: { itemId: string; atSeconds: number; holdSeconds: number },
) => Promise<{ ops: OpSpec[] }>;

let freezeStub: FreezeRunner | null = null;

/** Inject a scripted freeze runner for tests (no ffmpeg frame extraction). */
export function setFreezeStub(fn: FreezeRunner | null): void {
  freezeStub = fn;
}

/**
 * Plan the freeze move: find the moment (`pickFreezeMoment`), extract the
 * frame + place the record-scratch (`freezeScratch`, or the test stub), and
 * make sure the freeze image lands on a dedicated OVERLAY track above the
 * picture rather than wherever `addItem` would otherwise auto-create one
 * (`addItem` defaults an image with no track to a `video`-kind track, which
 * would bury it under the very clip it is supposed to freeze over).
 */
export async function planFreezeMove(
  projectId: string,
  doc: Project,
  cues: CuePoints,
  opts: { holdSeconds?: number; avoidSeconds?: number[] } = {},
): Promise<FreezePlan> {
  const holdSeconds = Math.max(0.15, opts.holdSeconds ?? 0.6);

  const moment = pickFreezeMoment(doc, cues, { avoidSeconds: opts.avoidSeconds });
  if (!moment) {
    return {
      ops: [],
      holdSeconds,
      summary: "No qualifying moment to freeze on — nothing long or clear enough to hold.",
    };
  }

  let rawOps: OpSpecLite[];
  let summary: string;
  if (freezeStub) {
    const result = await freezeStub(doc, {
      itemId: moment.itemId,
      atSeconds: moment.at,
      holdSeconds,
    });
    rawOps = result.ops as unknown as OpSpecLite[];
    summary = `Freeze-frame + record scratch at ${moment.at.toFixed(2)}s.`;
  } else {
    const result = await freezeScratch(
      doc,
      { itemId: moment.itemId, atSeconds: moment.at, holdSeconds },
      { projectId },
    );
    rawOps = result.ops;
    summary = result.summary;
  }

  // Insert AT the frozen clip's own track index (shifting it down), so the
  // new overlay track — lower index — paints on top. Mirrors ai/broll-overlay.ts.
  let trackCreated = doc.tracks.some((t) => t.id === MOVES_TRACK_ID);
  const ops: OpSpec[] = [];
  for (const o of rawOps) {
    if (o.op === "addItem") {
      const args = { ...(o.args as { item: Record<string, unknown>; trackId?: string }) };
      if (!args.trackId) {
        if (!trackCreated) {
          const ownerTrack = doc.tracks.find((t) => t.items.some((i) => i.id === moment.itemId));
          const index = ownerTrack?.index ?? 1;
          ops.push({
            op: "addTrack",
            args: { id: MOVES_TRACK_ID, kind: "overlay", index, name: MOVES_TRACK_NAME },
          });
          trackCreated = true;
        }
        args.trackId = MOVES_TRACK_ID;
      }
      ops.push({ op: "addItem", args });
      continue;
    }
    ops.push(o as OpSpec);
  }

  return { ops, at: moment.at, itemId: moment.itemId, holdSeconds, summary };
}
