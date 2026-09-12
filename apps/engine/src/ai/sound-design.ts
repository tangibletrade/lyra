import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { OpSpec } from "../services/apply-ops.js";
import { collectCuePoints, type CuePoints } from "./cue-points.js";
import { listSfx, prepareSfxBatch } from "../meme/sfx.js";
import type { PunchInSnap } from "../meme/punch-ins.js";

/**
 * The sound design layer: soft clicks on caption cuts, harder clicks on
 * punch-ins, dings on stat cards, a double ding on the freeze reveal, and a
 * bright ding on the climax.
 *
 * DESIGN NOTE — one writer. The cast-intro planner deliberately places no audio
 * and returns `dingCues` instead; punch-ins return `snaps`. Everything that
 * makes a sound is placed here, on one dedicated `SFX` track, so levels,
 * de-collision and re-run behaviour have a single owner. Two writers would each
 * be individually correct and collectively produce a mess.
 *
 * LEVELS are not this module's job either: `prepareSfxBatch` derives each drop's
 * gain from the file's measured peak (meme/sfx.ts), so the `volume` values here
 * are RELATIVE emphasis between cue classes, not absolute loudness. A click at
 * 0.5 is half as loud as a ding at 1.0 — both already normalised to the same
 * reference peak.
 *
 * The programme limiter that keeps the sum under the voice lives after the
 * render (render/master-bus.ts), because Remotion mixes audio server-side and
 * a compressor inside the composition would only ever affect the preview.
 */

/** Cues closer together than this collapse to one sound. */
const COLLAPSE_WINDOW = 0.08;

/**
 * The track this layer owns outright. Re-runs clear it and rebuild.
 *
 * The id is fixed rather than generated so the plan can reference the track
 * in the same batch that creates it — addTrack accepts an explicit id, and
 * the caller folds ops in order, so the addItem ops below resolve against a
 * track that does not exist yet when the plan is built.
 */
export const SFX_TRACK_ID = "sfx";
export const SFX_TRACK_NAME = "SFX";

/**
 * Relative emphasis per cue class. Ordered by priority: when two cues collapse,
 * the one earlier in this list wins, so a stat-card ding is never swallowed by
 * an incidental caption click.
 */
const CUE_SOUNDS = [
  { reason: "castIntro", sfx: "ding_double", volume: 1.0 },
  { reason: "climax", sfx: "ding_bright", volume: 1.0 },
  { reason: "statCard", sfx: "ding", volume: 0.85 },
  { reason: "punchIn", sfx: "click", volume: 0.6 },
  { reason: "captionCut", sfx: "click_soft", volume: 0.4 },
] as const;

type CueReason = (typeof CUE_SOUNDS)[number]["reason"];

const PRIORITY = new Map<CueReason, number>(CUE_SOUNDS.map((c, i) => [c.reason, i]));
const SOUND_FOR = new Map<CueReason, { sfx: string; volume: number }>(
  CUE_SOUNDS.map((c) => [c.reason, { sfx: c.sfx, volume: c.volume }]),
);

export interface SoundPlacement {
  name: string;
  at: number;
  volume: number;
  reason: CueReason;
}

export interface SoundDesignArgs {
  /** Punch-in snap times, from planRetentionPunchIns. */
  snaps?: PunchInSnap[];
  /** Freeze-reveal cues, from planCastIntro. */
  dingCues?: number[];
  /** Overrides the derived climax. */
  climaxAt?: number;
  /**
   * Scales both loudness and density. The per-class emphasis above is
   * preserved at every level: this multiplies volume, and it also widens (for
   * level < 1) or tightens (for level > 1) the minimum spacing between cues
   * and the overall cues-per-minute cap, via `thinPlacements`. Level 1 is the
   * tasteful default; below that, fewer, better-spaced sounds survive rather
   * than the same count at lower volume.
   */
  level?: number;
  /** Pre-collected cue points, if the caller already has them. */
  cuePoints?: CuePoints;
}

export interface SoundDesignPlan {
  ops: OpSpec[];
  placements: SoundPlacement[];
  /** Asset ids of the placed SFX — pass to the duck so it excludes them. */
  sfxAssetIds: string[];
  /** Track the sounds landed on. */
  trackId: string;
  trackName: string;
  /** How many placements the density pass (`thinPlacements`) removed. */
  dropped: number;
}

export class SoundDesignError extends Error {
  constructor(
    readonly code: "NO_CUE_POINTS" | "NO_SFX_LIBRARY",
    message: string,
  ) {
    super(message);
    this.name = "SoundDesignError";
  }
}

/** Start times of motion graphics that are stat cards. */
function statCardStarts(project: Project): number[] {
  const out: number[] = [];
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (item.type !== "motionGraphic") continue;
      const preset = (item.props as { preset?: unknown } | undefined)?.preset;
      if (preset === "statCounter" || preset === "statRow") out.push(item.start);
    }
  }
  return out;
}

/** The project's overall length: the furthest any item on any track reaches. */
function projectEnd(project: Project): number {
  return Math.max(0, ...project.tracks.flatMap((t) => t.items.map((i) => i.end)));
}

/**
 * The climax: the loudest stressed word in the last third of the piece. The
 * source doc asks for "a bright ding on the climax" without defining one, and
 * this is the reading that needs no extra analysis — the emphatic moment late
 * in the edit.
 */
export function deriveClimax(cues: CuePoints, project: Project): number | undefined {
  const end = projectEnd(project);
  if (end <= 0 || cues.keywords.length === 0) return undefined;
  const lastThird = cues.keywords.filter((k) => k.t >= end * (2 / 3));
  const pool = lastThird.length > 0 ? lastThird : cues.keywords;
  return pool.reduce((best, k) => (k.rms > best.rms ? k : best), pool[0]!).t;
}

/**
 * Collapse near-simultaneous cues, keeping the highest-priority one. Two sounds
 * 30ms apart read as one slightly-wrong sound, not as two.
 */
function collapse(placements: SoundPlacement[]): SoundPlacement[] {
  const sorted = [...placements].sort(
    (a, b) => a.at - b.at || PRIORITY.get(a.reason)! - PRIORITY.get(b.reason)!,
  );
  const kept: SoundPlacement[] = [];
  for (const p of sorted) {
    const prev = kept[kept.length - 1];
    if (prev && p.at - prev.at < COLLAPSE_WINDOW) {
      // Same moment. Keep whichever matters more, at the earlier time.
      if (PRIORITY.get(p.reason)! < PRIORITY.get(prev.reason)!) {
        kept[kept.length - 1] = { ...p, at: prev.at };
      }
      continue;
    }
    kept.push(p);
  }
  return kept;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Reasons that mark a genuinely singular moment in the edit (the reveal, the
 * emotional peak). These never get dropped for being too close to a
 * neighbour — spacing rules exist to thin out the mechanical stuff
 * (caption clicks, punch-ins), not to risk silencing the one beat the whole
 * sound design is supposed to sell.
 */
const NEVER_DROP_FOR_SPACING = new Set<CueReason>(["climax", "castIntro"]);

/** Caption-cut clicks specifically never fire closer than this, at any level. */
const CAPTION_CUT_MIN_GAP = 2.5;

/**
 * Reasons considered for removal when the piece is still too dense after
 * spacing, in the order they get cut — the mechanical, high-volume classes
 * first. `climax` and `castIntro` are deliberately absent: they are singular
 * beats, never cut for density.
 */
const CAP_DROP_ORDER: CueReason[] = ["captionCut", "punchIn", "statCard"];

/**
 * Thin a collapsed placement list so `level` governs density, not just
 * loudness. A low level should read as "fewer, better-spaced sounds", not
 * "the same 21 sounds, just quieter" — at low volume the mechanical clicks are
 * still mechanical, they're just quiet about it.
 *
 * Two passes:
 *  1. A generic min-gap sweep across ALL placements in time order: a
 *     placement too close to the last kept one is dropped, unless it strictly
 *     outranks (lower PRIORITY number than) the kept one — in which case the
 *     kept one is evicted and the new one takes its place. Singular beats
 *     (`climax`, `castIntro`) are exempt from being evicted or dropped this
 *     way.
 *  2. A caption-cut-specific sweep enforcing a flat 2.5s floor between clicks,
 *     regardless of level — these are the cues that most read as mechanical
 *     when they fire on every cut, so they get a floor level can't erode.
 *
 * Finally, if the piece is still denser than `maxPerMinute` implies, the
 * lowest-priority classes are cut first until it fits.
 *
 * Exported and pure (no I/O, no project/library lookups) so density behaviour
 * is unit-testable without the DB or SFX library that `planSoundDesign` needs.
 */
export function thinPlacements(
  placements: SoundPlacement[],
  level: number | undefined,
  pieceLengthSeconds: number,
): { kept: SoundPlacement[]; dropped: number } {
  if (placements.length === 0) return { kept: [], dropped: 0 };

  const lvl = clamp(level ?? 1, 0.25, 1.5);
  const minGap = 0.9 / lvl;
  const maxPerMinute = Math.round(28 * lvl);

  const sorted = [...placements].sort((a, b) => a.at - b.at);

  // Pass 1: generic spacing, priority-aware eviction.
  const spaced: SoundPlacement[] = [];
  for (const p of sorted) {
    const last = spaced[spaced.length - 1];
    if (!last || p.at - last.at >= minGap) {
      spaced.push(p);
      continue;
    }
    // Too close to the last kept cue.
    const pProtected = NEVER_DROP_FOR_SPACING.has(p.reason);
    const lastProtected = NEVER_DROP_FOR_SPACING.has(last.reason);
    if (pProtected && lastProtected) {
      // Both singular beats — closeness is unfortunate but neither yields.
      spaced.push(p);
    } else if (pProtected) {
      // p is singular and last is not: evict last, keep p.
      spaced[spaced.length - 1] = p;
    } else if (lastProtected) {
      // last is singular and p is not: drop p.
      continue;
    } else if (PRIORITY.get(p.reason)! < PRIORITY.get(last.reason)!) {
      // Neither is singular; the higher-priority cue wins the slot.
      spaced[spaced.length - 1] = p;
    }
    // Otherwise p is the lower-priority cue and is simply dropped.
  }

  // Pass 2: caption-cut clicks get their own flat floor, independent of level.
  const captionFloored: SoundPlacement[] = [];
  let lastCaptionCutAt: number | undefined;
  for (const p of spaced) {
    if (p.reason !== "captionCut") {
      captionFloored.push(p);
      continue;
    }
    if (lastCaptionCutAt != null && p.at - lastCaptionCutAt < CAPTION_CUT_MIN_GAP) {
      continue;
    }
    lastCaptionCutAt = p.at;
    captionFloored.push(p);
  }

  // Pass 3: overall density cap, dropping the least-important classes first.
  const cap = maxPerMinute * (pieceLengthSeconds / 60);
  const result = [...captionFloored];
  for (const reason of CAP_DROP_ORDER) {
    if (result.length <= cap) break;
    for (let i = result.length - 1; i >= 0 && result.length > cap; i--) {
      if (result[i]!.reason === reason) result.splice(i, 1);
    }
  }

  return { kept: result, dropped: placements.length - result.length };
}

/**
 * Plan the sound design for a project. Returns ops; applies nothing.
 *
 * Idempotent by construction: the first ops delete everything currently on the
 * SFX track, so a re-run replaces its own previous output rather than layering
 * onto it. Assets are reused, not re-ingested (meme/sfx.ts's ensureSfxAsset).
 */
export async function planSoundDesign(
  projectId: string,
  project: Project,
  assets: AssetMeta[],
  args: SoundDesignArgs = {},
): Promise<SoundDesignPlan> {
  const library = new Set((await listSfx()).map((e) => e.name));
  if (library.size === 0) {
    throw new SoundDesignError(
      "NO_SFX_LIBRARY",
      "data/sfx/ is empty — run `node scripts/fetch-sfx.mjs` to populate it.",
    );
  }

  const cues = args.cuePoints ?? (await collectCuePoints(projectId, project, assets));

  const raw: SoundPlacement[] = [];
  const push = (reason: CueReason, at: number) => {
    const sound = SOUND_FOR.get(reason)!;
    // A cue whose sound is missing from the library is dropped rather than
    // substituted — a wrong sound is worse than no sound.
    if (!library.has(sound.sfx) || at < 0) return;
    raw.push({
      name: sound.sfx,
      at,
      volume: sound.volume * (args.level ?? 1),
      reason,
    });
  };

  for (const t of args.dingCues ?? []) push("castIntro", t);
  for (const t of statCardStarts(project)) push("statCard", t);
  for (const s of args.snaps ?? []) push("punchIn", s.t);
  for (const t of cues.captionCuts) push("captionCut", t);

  const climax = args.climaxAt ?? deriveClimax(cues, project);
  if (climax != null) push("climax", climax);

  if (raw.length === 0) {
    throw new SoundDesignError(
      "NO_CUE_POINTS",
      "Nothing to sound: no caption cuts, punch-ins, stat cards or intro cues.",
    );
  }

  const { kept: placements, dropped } = thinPlacements(
    collapse(raw),
    args.level,
    projectEnd(project),
  );

  // Clear our own track first. Anything currently on it was placed by a previous
  // run of this planner, so replacing wholesale is right; items the user placed
  // elsewhere are untouched.
  const ops: OpSpec[] = [];
  const sfxTrack =
    project.tracks.find((t) => t.id === SFX_TRACK_ID) ??
    project.tracks.find((t) => t.kind === "audio" && t.name === SFX_TRACK_NAME);
  if (sfxTrack && sfxTrack.items.length > 0) {
    ops.push({
      op: "deleteItems",
      args: { itemIds: sfxTrack.items.map((i) => i.id) },
    });
  }
  const trackId = sfxTrack?.id ?? SFX_TRACK_ID;
  if (!sfxTrack) {
    // addTrack carries no name; setTrackProps is what labels the rail.
    ops.push({ op: "addTrack", args: { kind: "audio", id: SFX_TRACK_ID } });
    ops.push({ op: "setTrackProps", args: { trackId: SFX_TRACK_ID, name: SFX_TRACK_NAME } });
  }

  const batch = await prepareSfxBatch(
    projectId,
    placements.map((p) => ({ name: p.name, at: p.at, volume: p.volume })),
    trackId,
  );
  ops.push(...batch.ops);

  return {
    ops,
    placements,
    sfxAssetIds: Object.values(batch.assetIds),
    trackId,
    trackName: SFX_TRACK_NAME,
    dropped,
  };
}
