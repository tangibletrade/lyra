import {
  interpolateKeyframes,
  type Item,
  type Project,
  type Track,
} from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { OpSpec } from "../services/apply-ops.js";
import { applyOp } from "../ops-registry.js";
import { extractFrame } from "../services/thumbnails.js";
import { timelineWords } from "./transcript-map.js";

/**
 * Freeze-frame cast intro.
 *
 * The gesture: the hook plays, the picture STOPS on a real held frame, each
 * person on camera gets a nametag slammed onto screen, then the video resumes
 * exactly where it stopped. It is the "meet the cast" beat that podcast and
 * interview edits open with.
 *
 * ── Why this is not `freezeScratch` ────────────────────────────────────────
 * `meme/moves.ts#freezeScratch` looks superficially similar and is a different
 * mechanism on purpose: it OVERLAYS a still on top of still-running video. The
 * timeline never lengthens and the underlying audio keeps talking behind the
 * frozen picture. That is right for a 0.6s reaction gag and wrong here — a cast
 * intro needs the audio to actually stop, or the host keeps talking over their
 * own nametag. Both moves coexist; neither should be changed into the other.
 *
 * `timeRemap` can't do it either: `schema.ts` types `speed` as
 * `z.number().positive()`, so speed 0 is rejected at parse time.
 *
 * ── The mechanism ──────────────────────────────────────────────────────────
 * A real hold means real time. We open genuine empty time at `at` and drop a
 * full-res still of the exact frame into it:
 *
 *   1. resolve `at` (end of the hook) and the video item covering it
 *   2. `extractFrame` that frame → one ffmpeg call, one persisted image asset
 *   3. `splitItem` EVERY item straddling `at`, on EVERY track
 *   4. `rippleInsertGap(hold)` once per track — exhaustively
 *   5. `addItem` the still into the video track's gap, inheriting the host
 *      item's evaluated transform so it lines up frame-for-frame
 *   6. `addItem` one `nameTag` motion graphic per person, staggered
 *
 * Step 4 is the dangerous one. Ripple in this codebase is per-track BY DESIGN
 * (see the rationale block above `rippleDeleteItems` in `packages/timeline/
 * src/ops.ts`) so a video edit can never silently drag someone's captions out
 * of sync. That safety property inverts here: a track we forget to ripple is a
 * track that desyncs permanently. So we iterate `doc.tracks` exhaustively and
 * the ONLY track we ever skip is a deliberately-skipped music bed.
 *
 * The silence during the hold is free — the ripple leaves genuinely empty time
 * on the audio tracks, so nothing needs muting.
 *
 * ── What this module does NOT do ───────────────────────────────────────────
 * It places no audio. `dingCues` reports the timestamps where a nametag lands
 * and the sound-design layer owns every SFX drop, so there is exactly one
 * writer for SFX and no double-dinged intro.
 *
 * It never calls an LLM to invent a name. Names come from diarization plus the
 * user's own `asset.speakerNames`, or from a deterministic anonymous ladder.
 */

/* -------------------------------------------------------------------------- */
/* Tunables                                                                   */
/* -------------------------------------------------------------------------- */

/** Time comparisons are in seconds; anything under this is "the same instant". */
const EPS = 1e-6;

/** A hook is never shorter than this, so `at` is searched from here forward. */
export const HOOK_MIN_SECONDS = 3;

/**
 * More than this many distinct voices stops being a cast intro and starts being
 * a credits roll — the hold saturates and the tags stop fitting the safe area.
 */
export const MAX_CAST = 5;

/**
 * Anonymous names, in first-speaking order. Deterministic on purpose: the same
 * project always produces the same ladder, so re-planning is stable and a user
 * who renames "THE GUEST" in `speakerNames` gets their name honoured forever.
 */
export const NAME_LADDER = [
  "THE HOST",
  "THE GUEST",
  "THE THIRD VOICE",
  "THE FOURTH VOICE",
  "THE FIFTH VOICE",
] as const;

/**
 * Hold length from cast size.
 *
 * A flat 2s reads as a glitch rather than a beat: split three ways that is 0.6s
 * per person, which is under the time it takes to read a name. Budget ~0.9s per
 * person on top of a fixed 1.2s of "the picture stopped" recognition, then clamp
 * so a solo intro still lands and a five-hander does not stall the video.
 */
export function castHoldSeconds(castSize: number): number {
  return clamp(1.2 + 0.9 * castSize, 2.0, 4.5);
}

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export interface CastIntroArgs {
  /** Freeze point in timeline seconds. Defaults to the resolved end of the hook. */
  at?: number;
  /** Hold length in seconds. Defaults to {@link castHoldSeconds}. */
  hold?: number;
  /**
   * Leave a music bed running under the freeze instead of rippling it. The bed
   * then drifts `hold` later relative to the picture — which is exactly what
   * "keep the bed playing" asks for, and is why it is opt-in.
   */
  keepBedPlaying?: boolean;
  /** Tear out an existing cast intro and rebuild it instead of throwing. */
  replace?: boolean;
}

export interface CastMember {
  /** Diarized speaker label, e.g. "SPEAKER_1". */
  speaker: string;
  /** What the nametag says. */
  label: string;
  /** True when the label came from `asset.speakerNames`, false for the ladder. */
  fromUser: boolean;
}

export interface CastIntroPlan {
  /** One batch, applied through `applyOps` so it is one version bump / one undo. */
  ops: OpSpec[];
  at: number;
  hold: number;
  /** The image asset holding the extracted still. */
  freezeAssetId: string;
  cast: CastMember[];
  /**
   * Timeline seconds at which each nametag lands. The sound-design layer turns
   * these into SFX; this module deliberately places none.
   */
  dingCues: number[];
}

export type CastIntroErrorCode =
  | "NO_VIDEO_AT_POINT"
  | "ALREADY_PRESENT"
  | "NO_SPEAKERS"
  | "LOCKED_ITEMS";

export class CastIntroError extends Error {
  code: CastIntroErrorCode;
  /** Ids the caller can surface — locked items, or the existing intro's items. */
  itemIds: string[];
  constructor(code: CastIntroErrorCode, message: string, itemIds: string[] = []) {
    super(message);
    this.name = "CastIntroError";
    this.code = code;
    this.itemIds = itemIds;
  }
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/**
 * Snap a time to the project's frame grid. Every boundary this module produces
 * (`at`, `hold`, each tag's start) goes through here: a freeze that lands on a
 * fractional frame leaves a sub-frame sliver of the outgoing clip visible for
 * one frame, which reads as a flash on export.
 */
function snap(t: number, fps: number): number {
  return Math.round(t * fps) / fps;
}

function allItems(project: Project): Array<{ track: Track; item: Item }> {
  const out: Array<{ track: Track; item: Item }> = [];
  for (const track of project.tracks) {
    for (const item of track.items) out.push({ track, item });
  }
  return out;
}

/** An item is "straddling" `t` when a cut at `t` would land strictly inside it. */
function straddles(item: Item, t: number): boolean {
  return item.start < t - EPS && item.end > t + EPS;
}

/** Playback speed of a media item (1 unless it carries a timeRemap). */
function speedOf(item: Item): number {
  const tr = (item as { timeRemap?: { speed?: number } }).timeRemap;
  return tr?.speed && tr.speed > 0 ? tr.speed : 1;
}

/** Fold a batch locally so ops that depend on earlier ops see the real doc. */
function fold(project: Project, ops: readonly OpSpec[]): Project {
  let doc = project;
  for (const spec of ops) doc = applyOp(doc, spec.op, spec.args ?? {});
  return doc;
}

/* -------------------------------------------------------------------------- */
/* Where does the hook end?                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The freeze belongs on a beat, not on an arbitrary timestamp. In order of
 * preference:
 *   1. the first caption-group boundary at/after {@link HOOK_MIN_SECONDS} — a
 *      caption group ends where a thought ends, which is where a hook ends
 *   2. the first scene cut after it — a picture change is the next best beat
 *   3. HOOK_MIN_SECONDS itself, so a project with neither still gets an intro
 */
export function resolveHookEnd(
  project: Project,
  assets: readonly AssetMeta[],
): number {
  const min = HOOK_MIN_SECONDS;

  const captionEnds = allItems(project)
    .filter(({ item }) => item.type === "caption")
    .map(({ item }) => item.end)
    .filter((t) => t >= min - EPS)
    .sort((a, b) => a - b);
  if (captionEnds.length > 0) return captionEnds[0]!;

  const byId = new Map(assets.map((a) => [a.id, a]));
  const cuts: number[] = [];
  for (const { item } of allItems(project)) {
    if (item.type !== "video") continue;
    const asset = byId.get(item.assetId);
    if (!asset?.sceneCuts?.length) continue;
    const trimStart = item.trimStart;
    const trimEnd = item.trimEnd;
    const speed = speedOf(item);
    for (const cut of asset.sceneCuts) {
      if (cut < trimStart - EPS || cut > trimEnd + EPS) continue;
      cuts.push(item.start + (cut - trimStart) / speed);
    }
  }
  const after = cuts.filter((t) => t > min + EPS).sort((a, b) => a - b);
  if (after.length > 0) return after[0]!;

  return min;
}

/* -------------------------------------------------------------------------- */
/* Who is in the cast?                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Distinct diarized speakers in first-speaking order, resolved to display
 * names. `asset.speakerNames` (written by the user through the assets PATCH
 * handler) always wins; everyone else gets the deterministic ladder. No model
 * is ever asked to guess a human's name.
 */
export function resolveCast(
  project: Project,
  assets: readonly AssetMeta[],
): CastMember[] {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const order: Array<{ speaker: string; assetId: string }> = [];
  const seen = new Set<string>();

  for (const w of timelineWords(project, assets as AssetMeta[])) {
    if (!w.speaker || seen.has(w.speaker)) continue;
    seen.add(w.speaker);
    order.push({ speaker: w.speaker, assetId: w.assetId });
  }

  return order.slice(0, MAX_CAST).map(({ speaker, assetId }, i) => {
    const given = byId.get(assetId)?.speakerNames?.[speaker];
    if (given && given.trim().length > 0) {
      return { speaker, label: given.trim(), fromUser: true };
    }
    return {
      speaker,
      label: NAME_LADDER[i] ?? `THE ${i + 1}TH VOICE`,
      fromUser: false,
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Detecting an intro that is already there                                   */
/* -------------------------------------------------------------------------- */

/**
 * Marker prop stamped on every nametag this module places. This is what makes
 * the move detectable — and detectability is the whole idempotency story,
 * because the move is NOT naturally idempotent: a second unguarded run opens a
 * second gap and the video grows by another `hold` with nothing to show for it.
 *
 * NOTE: the freeze image asset id is deliberately not used as the marker. The
 * brief assumed it was stable for a given project+asset+time; it is not —
 * `extractFrame` routes through `ingestAssetBytes`, which mints a fresh
 * `image_N` on every call. Only the derived FILENAME is deterministic. A prop
 * marker on the tags is both stable and cheap to check, and — crucially — can
 * be checked BEFORE we spend an ffmpeg call and a persisted asset finding out.
 */
export const CAST_INTRO_MARKER = "castIntro";

export interface ExistingCastIntro {
  at: number;
  hold: number;
  tagItemIds: string[];
  freezeItemId?: string;
  /** Track ids whose content was rippled to open the existing gap. */
  rippledTrackIds: string[];
}

function isCastIntroTag(item: Item): boolean {
  if (item.type !== "motionGraphic") return false;
  const props = item.props as Record<string, unknown>;
  return props?.preset === "nameTag" && props?.[CAST_INTRO_MARKER] === true;
}

/** Locate a cast intro already on the timeline, or null. */
export function findExistingCastIntro(
  project: Project,
): ExistingCastIntro | null {
  const tags = allItems(project).filter(({ item }) => isCastIntroTag(item));
  if (tags.length === 0) return null;

  const at = Math.min(...tags.map(({ item }) => item.start));
  const end = Math.max(...tags.map(({ item }) => item.end));
  const hold = end - at;
  const tagItemIds = tags.map(({ item }) => item.id);
  const tagIds = new Set(tagItemIds);

  // The still is the image item occupying exactly the held window.
  const freeze = allItems(project).find(
    ({ item }) =>
      item.type === "image" &&
      Math.abs(item.start - at) < 1e-3 &&
      Math.abs(item.end - end) < 1e-3,
  );
  const freezeId = freeze?.item.id;

  // A track was rippled iff its gap is still open — nothing of its own plays
  // through the hold. A skipped music bed is exactly the track that fails this,
  // which is how `keepBedPlaying` survives a replace without being recorded.
  const rippledTrackIds = project.tracks
    .filter((t) =>
      t.items.every(
        (i) =>
          tagIds.has(i.id) ||
          i.id === freezeId ||
          i.end <= at + EPS ||
          i.start >= end - EPS,
      ),
    )
    .map((t) => t.id);

  return { at, hold, tagItemIds, freezeItemId: freezeId, rippledTrackIds };
}

/**
 * The inverse of the insert: remove the intro's content and close the gap it
 * opened, leaving a doc the fresh plan can build on from scratch.
 *
 * The brief expected one `rippleDeleteItems` per track. That works for exactly
 * one track — the video track, where the freeze still is `hold` long and starts
 * at `at`, so deleting it closes the gap by exactly `hold`. It cannot work
 * anywhere else: `rippleDeleteItems` shifts by the SUM of the durations it
 * deleted, and the nametags overlap each other (staggered starts, common end),
 * so their sum is a multiple of `hold`, not `hold`. On the audio and caption
 * tracks the gap is genuinely EMPTY, so there is nothing to hand it at all.
 * We therefore use it for the one track it is exact on and move the remaining
 * rippled tracks back explicitly.
 */
function buildRemovalOps(project: Project, existing: ExistingCastIntro): OpSpec[] {
  const ops: OpSpec[] = [];
  const { at, hold, freezeItemId, tagItemIds } = existing;
  const gapEnd = at + hold;
  const rippled = new Set(existing.rippledTrackIds);

  const freeze = freezeItemId
    ? allItems(project).find(({ item }) => item.id === freezeItemId)
    : undefined;

  if (freeze) {
    // Exact inverse on the freeze's own track: one op deletes the still and
    // pulls everything after it back by precisely its duration.
    ops.push({ op: "rippleDeleteItems", args: { itemIds: [freezeItemId] } });
    rippled.delete(freeze.track.id);
  }
  if (tagItemIds.length > 0) {
    ops.push({ op: "deleteItems", args: { itemIds: tagItemIds } });
  }

  const tagIds = new Set(tagItemIds);
  for (const track of project.tracks) {
    if (!rippled.has(track.id)) continue;
    for (const item of track.items) {
      if (tagIds.has(item.id) || item.id === freezeItemId) continue;
      if (item.start < gapEnd - EPS) continue;
      ops.push({
        op: "moveItem",
        args: { itemId: item.id, start: Math.max(0, item.start - hold) },
      });
    }
  }
  return ops;
}

/* -------------------------------------------------------------------------- */
/* Planning                                                                   */
/* -------------------------------------------------------------------------- */

/** The video item covering `at`, or null. */
function hostVideoAt(
  project: Project,
  at: number,
): { track: Track; item: Item } | null {
  const hits = allItems(project).filter(
    ({ track, item }) =>
      item.type === "video" &&
      track.kind === "video" &&
      item.start <= at + EPS &&
      item.end > at + EPS,
  );
  // Lower track index renders on top, so that is the frame the viewer sees.
  hits.sort((a, b) => a.track.index - b.track.index);
  return hits[0] ?? null;
}

/**
 * Read a transform channel as the renderer would AT `at`: the item's keyframe
 * curve if it has one for that property (item-local time), else the static
 * transform value.
 *
 * This is what makes the freeze canvas-agnostic. A 9:16 draft reframes its
 * A-roll with `transform.scale` ~1.8 and an animated `transform.x` pan; a still
 * dropped in at scale 1 would letterbox and jump sideways for the length of the
 * hold. Inheriting the EVALUATED values means the frozen frame is pixel-aligned
 * with the frame that was on screen the instant before it.
 */
function evalTransformAt(item: Item, at: number, channel: string, fallback: number): number {
  const local = at - item.start;
  const kf = interpolateKeyframes(item.keyframes, `transform.${channel}`, local);
  return kf ?? fallback;
}

/**
 * Tracks to leave alone. Only ever a music bed, and only when asked: a bed
 * qualifies when something with no speech and no SFX role is genuinely playing
 * across `at`. Anything else — captions, SFX one-shots, VO — must ripple or it
 * desyncs.
 */
function bedTrackIds(
  project: Project,
  assets: readonly AssetMeta[],
  at: number,
): Set<string> {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const out = new Set<string>();
  for (const track of project.tracks) {
    if (track.kind !== "audio") continue;
    const playing = track.items.find(
      (i) => i.type === "audio" && i.start < at - EPS && i.end > at + EPS,
    );
    if (!playing) continue;
    const asset = byId.get((playing as { assetId: string }).assetId);
    if (!asset) continue;
    if (asset.sfxName) continue; // a one-shot, not a bed
    if (asset.transcript) continue; // speech: must stay in sync
    out.add(track.id);
  }
  return out;
}

/**
 * Plan the whole move as ONE batch of ops.
 *
 * Nothing is persisted here except the extracted still (one ffmpeg call, one
 * image asset). The caller applies `plan.ops` through `applyOps` so the entire
 * intro is a single version bump and a single undo step.
 */
export async function planCastIntro(
  projectId: string,
  project: Project,
  assets: readonly AssetMeta[],
  args: CastIntroArgs = {},
): Promise<CastIntroPlan> {
  const fps = project.fps;

  /* ---- 0. idempotency: is there already an intro here? ------------------- */

  const existing = findExistingCastIntro(project);
  if (existing && !args.replace) {
    throw new CastIntroError(
      "ALREADY_PRESENT",
      `A cast intro is already on the timeline at ${existing.at.toFixed(2)}s ` +
        `(${existing.hold.toFixed(2)}s hold). Pass replace: true to rebuild it — ` +
        `planning again unguarded would open a SECOND gap.`,
      [...existing.tagItemIds, ...(existing.freezeItemId ? [existing.freezeItemId] : [])],
    );
  }

  const ops: OpSpec[] = [];
  let doc = project;

  if (existing) {
    const removal = buildRemovalOps(doc, existing);
    ops.push(...removal);
    doc = fold(doc, removal);
  }

  /* ---- 1. where, who, how long ------------------------------------------ */

  const at = snap(
    args.at !== undefined ? Math.max(0, args.at) : resolveHookEnd(doc, assets),
    fps,
  );

  const cast = resolveCast(doc, assets);
  if (cast.length === 0) {
    throw new CastIntroError(
      "NO_SPEAKERS",
      "No diarized speakers on the timeline — there is no cast to introduce. " +
        "Run diarization first; names are never invented.",
    );
  }

  const hold = snap(
    Math.max(0.5, args.hold ?? castHoldSeconds(cast.length)),
    fps,
  );

  const host = hostVideoAt(doc, at);
  if (!host) {
    throw new CastIntroError(
      "NO_VIDEO_AT_POINT",
      `No video item covers ${at.toFixed(2)}s, so there is no frame to freeze.`,
    );
  }

  /* ---- 2. locked pre-check ---------------------------------------------- */

  // `rippleInsertGap` calls `assertNotLocked` on every item at/after `at` and
  // `splitItem` on the item it cuts. Discovering a locked item mid-fold would
  // throw with half a batch built and an ffmpeg call already spent, so refuse
  // up front with the ids the user has to unlock.
  const skipTracks = args.keepBedPlaying ? bedTrackIds(doc, assets, at) : new Set<string>();
  const locked: string[] = [];
  for (const { track, item } of allItems(doc)) {
    if (skipTracks.has(track.id)) continue;
    if (item.end <= at + EPS) continue; // entirely before the gap: untouched
    if (item.locked) locked.push(item.id);
  }
  if (locked.length > 0) {
    throw new CastIntroError(
      "LOCKED_ITEMS",
      `Cannot open a ${hold.toFixed(2)}s gap at ${at.toFixed(2)}s: ` +
        `${locked.length} locked item(s) would have to move (${locked.join(", ")}). ` +
        "Unlock them and re-run.",
      locked,
    );
  }

  /* ---- 3. the still ------------------------------------------------------ */

  // Source time inside the backing asset, honouring trim and speed.
  const hostItem = host.item as Item & { assetId: string; trimStart: number };
  const sourceT = hostItem.trimStart + (at - hostItem.start) * speedOf(hostItem);
  const freezeAsset = await extractFrame(projectId, hostItem.assetId, sourceT);

  // Evaluate the host's transform at the freeze instant, BEFORE the split
  // rewrites ids/edges, so the still lines up with the frame it replaces.
  const hostTransform = (hostItem as { transform?: Record<string, number> }).transform ?? {};
  const frozenTransform = {
    x: evalTransformAt(hostItem, at, "x", hostTransform.x ?? 0),
    y: evalTransformAt(hostItem, at, "y", hostTransform.y ?? 0),
    scale: evalTransformAt(hostItem, at, "scale", hostTransform.scale ?? 1),
    rotation: evalTransformAt(hostItem, at, "rotation", hostTransform.rotation ?? 0),
    // Never inherit opacity: a mid-fade host would produce an invisible freeze.
    opacity: 1,
  };

  /* ---- 4. split every straddler, on every track -------------------------- */

  const straddlers = allItems(doc)
    .filter(({ track, item }) => !skipTracks.has(track.id) && straddles(item, at))
    .map(({ item }) => item.id);
  for (const itemId of straddlers) {
    const spec: OpSpec = { op: "splitItem", args: { itemId, time: at } };
    ops.push(spec);
    doc = applyOp(doc, spec.op, spec.args);
  }

  /* ---- 5. ripple every track --------------------------------------------- */

  // Exhaustive by construction: iterate the doc's own track list, skip only a
  // deliberately-kept bed. A missed track desyncs captions from audio forever.
  for (const track of [...doc.tracks]) {
    if (skipTracks.has(track.id)) continue;
    const spec: OpSpec = {
      op: "rippleInsertGap",
      args: { trackId: track.id, at, duration: hold },
    };
    ops.push(spec);
    doc = applyOp(doc, spec.op, spec.args);
  }

  /* ---- 6. the freeze --------------------------------------------------- */

  const freezeSpec: OpSpec = {
    op: "addItem",
    args: {
      trackId: host.track.id,
      item: {
        type: "image",
        assetId: freezeAsset.id,
        start: at,
        end: at + hold,
        transform: frozenTransform,
      },
    },
  };
  ops.push(freezeSpec);
  doc = applyOp(doc, freezeSpec.op, freezeSpec.args);

  /* ---- 7. the nametags --------------------------------------------------- */

  // Stagger over the first ~55% of the hold so the last name still gets read
  // time, and let every tag ride out to the resume so the final composition is
  // the whole cast on screen together.
  const lead = snap((hold * 0.55) / cast.length, fps);
  const dingCues: number[] = [];

  cast.forEach((member, i) => {
    const start = snap(at + i * lead, fps);
    dingCues.push(start);
    const spec: OpSpec = {
      op: "addItem",
      args: {
        item: {
          type: "motionGraphic",
          code: "",
          props: {
            preset: "nameTag",
            name: member.label,
            index: i,
            total: cast.length,
            // Marker: this is what `findExistingCastIntro` keys off.
            [CAST_INTRO_MARKER]: true,
          },
          start,
          end: at + hold,
          transform: { scale: 1 },
        },
      },
    };
    ops.push(spec);
    doc = applyOp(doc, spec.op, spec.args);
  });

  return {
    ops,
    at,
    hold,
    freezeAssetId: freezeAsset.id,
    cast,
    dingCues,
  };
}
