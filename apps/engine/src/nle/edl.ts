import type { Project, Item, VideoItem, Track } from "@lyra/timeline";

/**
 * G2 — CMX3600 EDL export.
 *
 * Pure, dependency-free timeline-doc → EDL string. CMX3600 is the oldest,
 * most universal edit-list interchange — every NLE and many hardware decks read
 * it. It is intentionally SIMPLE and single-track: one video track's cuts, with
 * source in/out and record (timeline) in/out timecodes, plus basic DISSOLVEs.
 *
 * ───────────────────── Format (what we emit) ─────────────────────
 *   TITLE:   <project name>
 *   FCM: NON-DROP FRAME
 *
 *   001  AX       V     C        <srcIn> <srcOut> <recIn> <recOut>
 *   * FROM CLIP NAME: <asset filename>
 *   002  AX       V     D    030 <srcIn> <srcOut> <recIn> <recOut>
 *   * EFFECT NAME: CROSS DISSOLVE
 *
 * Each event is a numbered edit. Column layout follows CMX3600:
 *   <EDIT#>  <REEL>  <CHANNEL>  <TRANSITION>[ <DUR>]  <srcIn> <srcOut> <recIn> <recOut>
 * REEL is "AX" (auxiliary/unknown reel — file-based sources have no tape reel).
 * CHANNEL is "V" (video) or "AA"/"A" for audio-only. TRANSITION is "C" (cut) or
 * "D" with a frame duration (dissolve). We derive a DISSOLVE when a clip carries
 * a `transitionIn` (crossfade/fade → D) — otherwise a hard cut "C".
 *
 * ───────────────────── Timecode ─────────────────────
 * HH:MM:SS:FF at the project fps, non-drop. Record timecodes run continuously
 * from 00:00:00:00 along the timeline. Source timecodes come from each clip's
 * trimStart..trimEnd. Frames are floored to whole frames at the project fps.
 *
 * ───────────────────── Honest limitations ─────────────────────
 *  - Single video track only (CMX3600 is single-track). We pick the primary
 *    video track (lowest index among video-kind tracks with items) and list its
 *    clips in timeline order; other tracks/overlays/text/shapes/MG are NOT
 *    represented (documented in the returned `notes`).
 *  - Only cut + cross-dissolve are expressed. Wipes/pushes/blur transitions are
 *    downgraded to a DISSOLVE (the only standard CMX3600 "D" effect).
 *  - Audio-only items may be listed on an "AA" channel event when present on the
 *    chosen track, but overlapping multi-track audio is beyond CMX3600's model.
 */

/* -------------------------------------------------------------------------- */
/* Timecode                                                                   */
/* -------------------------------------------------------------------------- */

/** Integer frames-per-second used for timecode math (rounds NTSC to nearest). */
function tcFps(fps: number): number {
  return Math.max(1, Math.round(fps));
}

/** Seconds → HH:MM:SS:FF timecode (non-drop) at the given fps. */
export function secondsToTimecode(seconds: number, fps: number): string {
  const f = tcFps(fps);
  const totalFrames = Math.max(0, Math.floor(seconds * f + 1e-6));
  const frames = totalFrames % f;
  const totalSeconds = Math.floor(totalFrames / f);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${p2(hh)}:${p2(mm)}:${p2(ss)}:${p2(frames)}`;
}

/* -------------------------------------------------------------------------- */
/* Build                                                                      */
/* -------------------------------------------------------------------------- */

export interface EdlOptions {
  /** assetId → filename, for "* FROM CLIP NAME:" comments. */
  assetNames?: Map<string, string>;
}

export interface EdlResult {
  edl: string;
  /** Human-readable notes about what this EDL does and does not represent. */
  notes: string[];
  /** Number of numbered events emitted. */
  eventCount: number;
}

/** Map a Lyra transition kind onto CMX3600: crossfade/fade → dissolve, else cut. */
function isDissolve(item: Item): boolean {
  const tIn = (item as { transitionIn?: { kind?: string } }).transitionIn;
  return tIn != null; // any inbound transition → dissolve in EDL terms
}

/** Pick the primary video track: lowest index among video tracks with items. */
function primaryVideoTrack(project: Project): Track | undefined {
  const candidates = project.tracks
    .filter((t) => t.kind === "video" && t.items.length > 0)
    .sort((a, b) => a.index - b.index);
  return candidates[0];
}

/**
 * Build a CMX3600 EDL string for a project's primary video track.
 * Pure + deterministic. Events are numbered 001, 002, … Record timecodes run
 * continuously from 00:00:00:00 at each clip's timeline position.
 */
export function projectToEdl(project: Project, opts: EdlOptions = {}): EdlResult {
  const fps = project.fps;
  const notes: string[] = [];
  const track = primaryVideoTrack(project);

  const title = (project.name || "UNTITLED").toUpperCase();
  const lines: string[] = [];
  lines.push(`TITLE: ${title}`);
  lines.push("FCM: NON-DROP FRAME");
  lines.push("");

  if (!track) {
    notes.push("No video track with clips — empty EDL (header only).");
    return { edl: lines.join("\n") + "\n", notes, eventCount: 0 };
  }

  notes.push(
    `EDL represents the primary video track "${track.name ?? track.id}" only (CMX3600 is single-track).`,
  );
  const otherTrackCount = project.tracks.filter(
    (t) => t.id !== track.id && t.items.length > 0,
  ).length;
  if (otherTrackCount > 0) {
    notes.push(
      `${otherTrackCount} other track(s) (audio/overlay/text/shapes/MG) are NOT represented in this EDL.`,
    );
  }

  const items = [...track.items]
    .filter((i) => i.type === "video" || i.type === "image" || i.type === "audio")
    .sort((a, b) => a.start - b.start);

  let hadDissolve = false;
  let eventNum = 0;
  for (const item of items) {
    eventNum++;
    const evStr = String(eventNum).padStart(3, "0");

    // Source in/out. Video/audio use trim; image has no source tc → 0..duration.
    const isTimed = item.type === "video" || item.type === "audio";
    const trimStart = isTimed
      ? (item as VideoItem).trimStart ?? 0
      : 0;
    const trimEnd = isTimed
      ? (item as VideoItem).trimEnd ?? item.end - item.start
      : item.end - item.start;
    const srcIn = secondsToTimecode(trimStart, fps);
    const srcOut = secondsToTimecode(trimEnd, fps);
    const recIn = secondsToTimecode(item.start, fps);
    const recOut = secondsToTimecode(item.end, fps);

    const channel = item.type === "audio" ? "AA " : "V  ";

    let transition = "C  ";
    let dissolveNote: string | null = null;
    if (isDissolve(item)) {
      hadDissolve = true;
      const durFrames = Math.max(
        1,
        Math.round(
          ((item as { transitionIn?: { duration?: number } }).transitionIn?.duration ?? 0.5) *
            tcFps(fps),
        ),
      );
      transition = `D    ${String(durFrames).padStart(3, "0")}`;
      const kind =
        (item as { transitionIn?: { kind?: string } }).transitionIn?.kind ?? "crossfade";
      dissolveNote = kind;
    }

    // CMX3600 event line: EDIT# REEL CHANNEL TRANSITION src-in src-out rec-in rec-out
    lines.push(
      `${evStr}  AX       ${channel}  ${transition}  ${srcIn} ${srcOut} ${recIn} ${recOut}`,
    );

    // Clip name comment.
    if ("assetId" in item) {
      const name = opts.assetNames?.get((item as VideoItem).assetId) ?? (item as VideoItem).assetId;
      lines.push(`* FROM CLIP NAME: ${name}`);
    }
    if (dissolveNote) {
      lines.push(`* EFFECT NAME: CROSS DISSOLVE`);
      if (dissolveNote !== "crossfade" && dissolveNote !== "fade-black") {
        lines.push(
          `* NOTE: LYRA TRANSITION "${dissolveNote.toUpperCase()}" DOWNGRADED TO DISSOLVE`,
        );
      }
    }
  }

  if (hadDissolve) {
    notes.push(
      "Cross-dissolves derived from clip transitions; wipe/push/blur downgraded to DISSOLVE.",
    );
  } else {
    notes.push("All edits are hard cuts (no transitions on the primary track).");
  }

  return { edl: lines.join("\n") + "\n", notes, eventCount: eventNum };
}
