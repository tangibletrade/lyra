import type { Item, Project, Track } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { applyOp } from "../ops-registry.js";
import type { OpSpec } from "../services/apply-ops.js";

/**
 * A pure, cheap lint of the assembled timeline — the last thing a build does
 * before handing back "done". Every earlier stage (place, pacing, captions,
 * cast intro, grade, punch-ins, sound design, broll, music, audio, duration)
 * is free to leave behind exactly the kind of mechanical debris a finished
 * cut must not ship with: a hairline gap the duration trim opened up, a
 * one-frame sliver, a caption that now overlaps its neighbour, an overlay
 * that outlives the picture it decorates. None of that is a creative call —
 * it is arithmetic — so this stage repairs it outright instead of reporting
 * it and hoping a human notices.
 *
 * What it does NOT repair (missing/not-ready footage, a loud music bed, a
 * silent cut) is a judgement call for the user, so those are reported only.
 *
 * Pure: takes a `Project`, returns ops + findings. Never touches storage.
 * Rules run in a fixed order and fold into an in-memory `working` document
 * via `applyOp`, so a later rule always sees the repairs an earlier one
 * made (e.g. OVERHANG trims against the picture length GAP already closed).
 */

export interface CheckFinding {
  code: string;
  severity: "fixed" | "warn";
  message: string;
  itemIds: string[];
}

export interface DraftCheckResult {
  ops: OpSpec[];
  findings: CheckFinding[];
  fixed: number;
  warnings: number;
}

export interface CheckOptions {
  /** Picture clips shorter than this on the main track are dropped as slivers. */
  minClipSeconds?: number;
}

/** Below this, a gap/overhang/leading offset is timing noise, not a real hole. */
const EPS = 0.04;
/** Below this, two overlapping captions can't both survive a trim. */
const MIN_CAPTION_SECONDS = 0.2;
/** Concurrent volume above this, with dialogue playing, risks clipping. */
const LOUD_MIX_CEILING = 1.5;

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function isPicture(item: Item): boolean {
  return item.type === "video" || item.type === "image";
}

function hasAssetId(item: Item): item is Item & { assetId: string } {
  return item.type === "video" || item.type === "audio" || item.type === "image";
}

/** Every non-locked item on every non-hidden track. "Skip locked/hidden entirely" applies everywhere. */
function liveItems(p: Project): Item[] {
  const out: Item[] = [];
  for (const t of p.tracks) {
    if (t.hidden) continue;
    for (const i of t.items) {
      if (i.locked) continue;
      out.push(i);
    }
  }
  return out;
}

/** The video-kind track of lowest index that has (non-locked) picture on it. */
function mainTrack(p: Project): Track | undefined {
  return p.tracks
    .filter((t) => !t.hidden && t.kind === "video")
    .filter((t) => t.items.some((i) => !i.locked && isPicture(i)))
    .sort((a, b) => a.index - b.index)[0];
}

/** Non-locked picture items on the main track, in timeline order. */
function mainPicture(p: Project): Item[] {
  const track = mainTrack(p);
  if (!track) return [];
  return track.items.filter((i) => !i.locked && isPicture(i)).sort((a, b) => a.start - b.start);
}

export function checkDraft(
  doc: Project,
  assets: Array<Pick<AssetMeta, "id" | "status">>,
  opts: CheckOptions = {},
): DraftCheckResult {
  const minClip = opts.minClipSeconds ?? 0.4;
  const findings: CheckFinding[] = [];
  const ops: OpSpec[] = [];
  let working = doc;

  const apply = (op: OpSpec): void => {
    working = applyOp(working, op.op, op.args);
    ops.push(op);
  };

  const finalize = (): DraftCheckResult => ({
    ops,
    findings,
    fixed: findings.filter((f) => f.severity === "fixed").length,
    warnings: findings.filter((f) => f.severity === "warn").length,
  });

  /* ---------------------------------------------------------------------- */
  /* EMPTY — nothing to lint. Checked first because every other rule below   */
  /* assumes a main track with picture on it exists.                        */
  /* ---------------------------------------------------------------------- */
  if (mainPicture(working).length === 0) {
    findings.push({
      code: "EMPTY",
      severity: "warn",
      message: "The cut has no picture on the main track, so there is nothing to check.",
      itemIds: [],
    });
    return finalize();
  }

  /* ---------------------------------------------------------------------- */
  /* MISSING_ASSET / ASSET_NOT_READY — footage the timeline points to that   */
  /* isn't there, or isn't finished. Never auto-fixed: dropping footage is   */
  /* the user's call, not this stage's.                                    */
  /* ---------------------------------------------------------------------- */
  {
    const byId = new Map(assets.map((a) => [a.id, a.status]));
    const missing: string[] = [];
    const notReady: string[] = [];
    for (const item of liveItems(working)) {
      if (!hasAssetId(item)) continue;
      const status = byId.get(item.assetId);
      if (status === undefined) missing.push(item.id);
      else if (status !== "ready") notReady.push(item.id);
    }
    if (missing.length > 0) {
      findings.push({
        code: "MISSING_ASSET",
        severity: "warn",
        message: `${missing.length} item(s) reference footage that no longer exists in this project.`,
        itemIds: missing,
      });
    }
    if (notReady.length > 0) {
      findings.push({
        code: "ASSET_NOT_READY",
        severity: "warn",
        message: `${notReady.length} item(s) use footage that has not finished processing yet.`,
        itemIds: notReady,
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* SLIVER — picture leftovers (from an upstream trim) too short to read as */
  /* a shot. Dropping them is unambiguous, unlike dropping a normal clip.    */
  /* ---------------------------------------------------------------------- */
  {
    const slivers = mainPicture(working)
      .filter((i) => i.end - i.start < minClip)
      .map((i) => i.id);
    if (slivers.length > 0) {
      const op: OpSpec = { op: "deleteItems", args: { itemIds: slivers } };
      apply(op);
      findings.push({
        code: "SLIVER",
        severity: "fixed",
        message: `Removed ${slivers.length} clip(s) shorter than ${minClip}s.`,
        itemIds: slivers,
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* LEADING_GAP — the cut should start at 0, not float in from black.      */
  /* Shifts the WHOLE timeline (every track) earlier so nothing left behind  */
  /* ends up out of sync with the picture it was cut against.               */
  /* ---------------------------------------------------------------------- */
  {
    const pics = mainPicture(working);
    // The EMPTY guard above ran BEFORE the sliver pass, and that pass can
    // delete the last clip — a single 0.2s cut leaves nothing behind. Every
    // rule from here down assumes picture exists, so re-check rather than
    // dereference pics[0] on an empty array.
    if (pics.length === 0) {
      findings.push({
        code: "EMPTY",
        severity: "warn",
        message:
          "Every clip on the main track was too short to keep, so the cut is now empty.",
        itemIds: [],
      });
      return finalize();
    }
    const offset = pics[0]!.start;
    if (offset > EPS) {
      const moved = liveItems(working)
        .slice()
        .sort((a, b) => a.start - b.start);
      const movedIds: string[] = [];
      for (const item of moved) {
        const newStart = round(Math.max(0, item.start - offset));
        if (Math.abs(newStart - item.start) < 1e-9) continue;
        apply({ op: "moveItem", args: { itemId: item.id, start: newStart } });
        movedIds.push(item.id);
      }
      findings.push({
        code: "LEADING_GAP",
        severity: "fixed",
        message: `Shifted the cut ${round(offset)}s earlier to close a leading gap before the first clip.`,
        itemIds: movedIds,
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* GAP — a hole between two picture clips on the main track. Closes it by  */
  /* pulling everything from that point on (every track) earlier, so         */
  /* captions/overlays/audio timed against the picture stay in sync.        */
  /* ---------------------------------------------------------------------- */
  {
    let gapCount = 0;
    let gapTotal = 0;
    const touched = new Set<string>();
    for (;;) {
      const pics = mainPicture(working);
      let closedOne = false;
      for (let i = 1; i < pics.length; i++) {
        const gap = pics[i]!.start - pics[i - 1]!.end;
        if (gap > EPS) {
          const cutoff = pics[i]!.start;
          const toShift = liveItems(working)
            .filter((it) => it.start >= cutoff - 1e-9)
            .sort((a, b) => a.start - b.start);
          for (const item of toShift) {
            const newStart = round(Math.max(0, item.start - gap));
            apply({ op: "moveItem", args: { itemId: item.id, start: newStart } });
            touched.add(item.id);
          }
          gapCount++;
          gapTotal += gap;
          closedOne = true;
          break; // positions shifted; re-scan from the top
        }
      }
      if (!closedOne) break;
    }
    if (gapCount > 0) {
      findings.push({
        code: "GAP",
        severity: "fixed",
        message: `Closed ${gapCount} gap(s) totalling ${gapTotal.toFixed(1)}s between clips.`,
        itemIds: [...touched],
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* OVERHANG — a caption/audio/text/shape/motionGraphic, or picture on a    */
  /* non-main track, that outlives the picture it decorates. Trimmed back to */
  /* the picture's end, or dropped outright if it starts after the picture  */
  /* is already over.                                                        */
  /* ---------------------------------------------------------------------- */
  {
    const pics = mainPicture(working);
    const main = mainTrack(working);
    const NON_PICTURE_TYPES = new Set(["caption", "audio", "text", "shape", "motionGraphic"]);

    const deleteIds: string[] = [];
    const trimOps: OpSpec[] = [];
    if (pics.length > 0) {
      const pictureEnd = Math.max(...pics.map((i) => i.end));
      for (const t of working.tracks) {
        if (t.hidden) continue;
        for (const i of t.items) {
          if (i.locked) continue;
          const isOverhangCandidate = NON_PICTURE_TYPES.has(i.type) || (isPicture(i) && t.id !== main?.id);
          if (!isOverhangCandidate) continue;
          if (i.end > pictureEnd + EPS) {
            if (i.start >= pictureEnd - EPS) deleteIds.push(i.id);
            else trimOps.push({ op: "trimItem", args: { itemId: i.id, end: round(pictureEnd) } });
          }
        }
      }
    }
    if (deleteIds.length > 0 || trimOps.length > 0) {
      if (deleteIds.length > 0) apply({ op: "deleteItems", args: { itemIds: deleteIds } });
      for (const op of trimOps) apply(op);
      findings.push({
        code: "OVERHANG",
        severity: "fixed",
        message: `Trimmed ${trimOps.length} item(s) and removed ${deleteIds.length} that ran past the end of the picture.`,
        itemIds: [...deleteIds, ...trimOps.map((o) => (o.args as { itemId: string }).itemId)],
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* CAPTION_OVERLAP — two captions on the same track fighting over the same */
  /* instant. The earlier one is trimmed to make room, or dropped if that    */
  /* would leave it too short to read.                                      */
  /* ---------------------------------------------------------------------- */
  {
    let fixedCount = 0;
    const touched: string[] = [];
    for (const track of working.tracks) {
      if (track.hidden) continue;
      const trackId = track.id;
      for (;;) {
        const live = working.tracks.find((t) => t.id === trackId);
        if (!live) break;
        const caps = live.items
          .filter((i) => !i.locked && i.type === "caption")
          .sort((a, b) => a.start - b.start);
        let didFix = false;
        for (let i = 0; i < caps.length - 1; i++) {
          const a = caps[i]!;
          const b = caps[i + 1]!;
          if (a.end > b.start + 0.01) {
            if (b.start - a.start < MIN_CAPTION_SECONDS) {
              apply({ op: "deleteItems", args: { itemIds: [a.id] } });
            } else {
              apply({ op: "trimItem", args: { itemId: a.id, end: round(b.start) } });
            }
            touched.push(a.id);
            fixedCount++;
            didFix = true;
            break;
          }
        }
        if (!didFix) break;
      }
    }
    if (fixedCount > 0) {
      findings.push({
        code: "CAPTION_OVERLAP",
        severity: "fixed",
        message: `Trimmed ${fixedCount} overlapping caption(s) so they no longer fight for the same instant.`,
        itemIds: touched,
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* LOUD_MIX — dialogue plus a bed/SFX stacked loud enough to clip. Sampled */
  /* at item boundaries (starts and ends), not a time grid, because the set  */
  /* of concurrent items can only change at one of those instants.          */
  /* ---------------------------------------------------------------------- */
  {
    type Sounding = { id: string; type: "video" | "audio"; start: number; end: number; volume: number };
    const sounding: Sounding[] = [];
    for (const t of working.tracks) {
      if (t.hidden || t.muted) continue;
      for (const i of t.items) {
        if (i.locked) continue;
        if (i.type === "video" || i.type === "audio") {
          sounding.push({ id: i.id, type: i.type, start: i.start, end: i.end, volume: i.volume });
        }
      }
    }
    const boundaries = new Set<number>();
    for (const s of sounding) {
      boundaries.add(s.start);
      boundaries.add(s.end);
    }
    const offenders = new Set<string>();
    for (const t of boundaries) {
      const active = sounding.filter((s) => s.start <= t && s.end > t);
      const hasVoicedVideo = active.some((s) => s.type === "video" && s.volume > 0);
      if (!hasVoicedVideo) continue;
      const total = active.reduce((sum, s) => sum + s.volume, 0);
      if (total > LOUD_MIX_CEILING) {
        for (const s of active) if (s.type === "audio") offenders.add(s.id);
      }
    }
    if (offenders.size > 0) {
      findings.push({
        code: "LOUD_MIX",
        severity: "warn",
        message: `${offenders.size} audio track(s) stack loud enough over dialogue to risk clipping. Consider lowering them.`,
        itemIds: [...offenders],
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* SILENT_PICTURE — nothing on the timeline makes any sound at all.       */
  /* ---------------------------------------------------------------------- */
  {
    const videoPics = mainPicture(working).filter((i) => i.type === "video");
    const allSilent = videoPics.every((i) => (i as { volume: number }).volume === 0);
    const hasAudioAnywhere = working.tracks.some(
      (t) => !t.hidden && t.items.some((i) => !i.locked && i.type === "audio"),
    );
    if (allSilent && !hasAudioAnywhere) {
      findings.push({
        code: "SILENT_PICTURE",
        severity: "warn",
        message: "The cut has no sound: every clip is muted and there is no audio track under it.",
        itemIds: [],
      });
    }
  }

  return finalize();
}
