/**
 * Project self-check: find the states that look fine and are not.
 *
 * Every check here exists because the failure it catches actually shipped, was
 * invisible in the editor, and was only found by measuring a rendered file
 * afterwards. That is the pattern worth designing against — not crashes, which
 * announce themselves, but documents that render plausibly and are wrong.
 *
 * Pure: takes a Project, returns findings plus the ops that would fix them.
 * Nothing here mutates or performs I/O, so it can run on every edit, in tests,
 * or as a pre-render gate.
 */
import type { Item, Project } from "./schema.js";

export type DiagnosisSeverity = "error" | "warn";

export interface OpSpec {
  op: string;
  args: Record<string, unknown>;
}

export interface Diagnosis {
  code: string;
  severity: DiagnosisSeverity;
  /** Human sentence, specific enough to act on without opening the doc. */
  message: string;
  itemId?: string;
  trackId?: string;
  /** Ops that resolve it. Empty when the fix is a judgement call. */
  fix: OpSpec[];
  /** Safe to apply without asking: provably no visible change. */
  autoFixable: boolean;
}

const EPS = 1e-6;

/** Vertical band an overlay sits in, bucketed so a few px of drift is the same row. */
function bandOf(item: Item): number {
  const y = (item as { transform?: { y?: number } }).transform?.y ?? 0;
  return Math.round(y / 50);
}

/**
 * Would `over` actually hide `under`, or do they merely overlap in time?
 *
 * Overlapping in time is not the same as covering. Two captions on different
 * rows coexist happily — that is how a held stat sits above continuing
 * narration — and an inset cutaway leaves the picture visible around it. Naive
 * time-overlap reports both as defects and buries the one case that is real.
 *
 * Known limit: a full-scale clip whose SOURCE is a different aspect (a
 * landscape phone video in a vertical frame) letterboxes rather than covers,
 * and the document has no source dimensions to tell. Those are over-reported.
 */
function occludes(over: Item, under: Item): boolean {
  if (over.type === "caption" || under.type === "caption") {
    // captions only compete within their own band
    return over.type === under.type && bandOf(over) === bandOf(under);
  }
  const scale = (over as { transform?: { scale?: number } }).transform?.scale ?? 1;
  return scale >= 1; // an inset does not hide what is behind it
}

/** Items in the order they paint: later in the array covers earlier. */
function paintOrder(items: readonly Item[]): Map<string, number> {
  return new Map(items.map((i, k) => [i.id, k]));
}

function hasWords(item: Item): item is Item & { words: Array<{ text: string; start: number; end: number }> } {
  return item.type === "caption" && Array.isArray((item as { words?: unknown }).words);
}

/**
 * Caption words carry ABSOLUTE timeline seconds, so an op that moves the item
 * box without moving them leaves every word outside its own window and the
 * caption renders completely empty — not shifted, not partial, blank. It looks
 * exactly like "the captions disappeared".
 */
function checkCaptionSync(project: Project): Diagnosis[] {
  const out: Diagnosis[] = [];
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (!hasWords(item) || item.words.length === 0) continue;
      const first = item.words[0]!;
      const drift = item.start - first.start;
      if (Math.abs(drift) > 1e-3) {
        out.push({
          code: "CAPTION_WORDS_DESYNCED",
          severity: "error",
          message:
            `Caption ${item.id} starts at ${item.start.toFixed(3)}s but its first word is at ` +
            `${first.start.toFixed(3)}s (${drift > 0 ? "+" : ""}${drift.toFixed(3)}s). It will render empty.`,
          itemId: item.id,
          trackId: track.id,
          autoFixable: true,
          fix: [
            {
              op: "editItemProperties",
              args: {
                itemId: item.id,
                patch: {
                  words: item.words.map((w) => ({
                    ...w,
                    start: +(w.start + drift).toFixed(4),
                    end: +(w.end + drift).toFixed(4),
                  })),
                },
              },
            },
          ],
        });
        continue;
      }
      const last = item.words[item.words.length - 1]!;
      if (last.end > item.end + 1e-3) {
        out.push({
          code: "CAPTION_WORDS_PAST_END",
          severity: "warn",
          message:
            `Caption ${item.id} ends at ${item.end.toFixed(3)}s but its last word runs to ` +
            `${last.end.toFixed(3)}s. The tail of the line will not be shown.`,
          itemId: item.id,
          trackId: track.id,
          autoFixable: true,
          fix: [
            {
              op: "editItemProperties",
              args: {
                itemId: item.id,
                patch: {
                  words: item.words.map((w) =>
                    w.end > item.end ? { ...w, end: +item.end.toFixed(4), start: Math.min(w.start, item.end) } : w,
                  ),
                },
              },
            },
          ],
        });
      }
    }
  }
  return out;
}

/**
 * A clip covered by a later one on the same track is on screen for less time
 * than the timeline says. This is what produces "it says two seconds but plays
 * for barely one" — the editor is not lying, it just shows occupancy rather
 * than visibility.
 */
function checkHiddenTime(project: Project, minVisible: number): Diagnosis[] {
  const out: Diagnosis[] = [];
  for (const track of project.tracks) {
    if (track.kind === "audio") continue; // audio layers rather than occludes
    const order = paintOrder(track.items);
    for (const item of track.items) {
      const len = item.end - item.start;
      let hidden = 0;
      let firstCover: { id: string; start: number } | null = null;
      for (const other of track.items) {
        if (other.id === item.id) continue;
        if ((order.get(other.id) ?? 0) < (order.get(item.id) ?? 0)) continue;
        if (!occludes(other, item)) continue;
        const overlap = Math.min(item.end, other.end) - Math.max(item.start, other.start);
        if (overlap <= 0.01) continue;
        hidden += overlap;
        if (other.start > item.start && (!firstCover || other.start < firstCover.start)) {
          firstCover = { id: other.id, start: other.start };
        }
      }
      if (hidden <= 0.05) continue;
      const visible = len - hidden;
      const canTrim = firstCover !== null && firstCover.start - item.start >= minVisible;
      out.push({
        code: "HIDDEN_BY_LATER_ITEM",
        severity: "warn",
        message:
          `${item.id} is ${len.toFixed(2)}s on the timeline but only ${visible.toFixed(2)}s on screen — ` +
          `${hidden.toFixed(2)}s is covered by a later clip.`,
        itemId: item.id,
        trackId: track.id,
        autoFixable: canTrim,
        fix: canTrim
          ? [{ op: "trimItem", args: { itemId: item.id, end: +firstCover!.start.toFixed(3) } }]
          : [],
      });
    }
  }
  return out;
}

/**
 * A hole in the picture track. Offered as a ripple rather than auto-applied:
 * closing a gap moves everything after it, which is a real edit decision even
 * when it is the obviously right one.
 */
function checkGaps(project: Project, fps: number): Diagnosis[] {
  const out: Diagnosis[] = [];
  const minGap = 1.5 / fps; // below a frame and a half is rounding, not a gap
  for (const track of project.tracks) {
    if (track.kind !== "video") continue;
    const items = [...track.items].sort((a, b) => a.start - b.start);
    if (items.length === 0) continue;
    // only the bottom-most video track is the spine; upper ones are cutaways
    // and are *supposed* to have space between them
    const isSpine = project.tracks
      .filter((t) => t.kind === "video")
      .every((t) => t.index <= track.index);
    if (!isSpine) continue;
    let cursor = items[0]!.start;
    for (const item of items) {
      if (item.start - cursor > minGap) {
        out.push({
          code: "TIMELINE_GAP",
          severity: "warn",
          message:
            `${(item.start - cursor).toFixed(3)}s gap on ${track.id} at ${cursor.toFixed(3)}s — ` +
            `the picture holds or goes black here.`,
          trackId: track.id,
          autoFixable: false,
          fix: [{ op: "rippleGap", args: { start: +cursor.toFixed(3), end: +item.start.toFixed(3) } }],
        });
      }
      cursor = Math.max(cursor, item.end);
    }
  }
  return out;
}

/** Clips too short to read as anything but a flicker. */
function checkSlivers(project: Project, minSeconds: number): Diagnosis[] {
  const out: Diagnosis[] = [];
  for (const track of project.tracks) {
    if (track.kind === "audio") continue;
    for (const item of track.items) {
      const len = item.end - item.start;
      if (len >= minSeconds || len <= 0) continue;
      out.push({
        code: "SLIVER_ITEM",
        severity: "warn",
        message:
          `${item.id} is ${(len * 1000).toFixed(0)}ms (${Math.round(len * 30)} frames at 30fps) — ` +
          `it will read as a flicker rather than a cut.`,
        itemId: item.id,
        trackId: track.id,
        // deleting or lengthening is a taste call, so no automatic fix
        autoFixable: false,
        fix: [],
      });
    }
  }
  return out;
}

export interface DiagnoseOptions {
  fps?: number;
  /** Shortest clip that still reads as deliberate. */
  minSliverSeconds?: number;
  /** Shortest media clip the browser can reliably fetch and decode. */
  minDecodableSeconds?: number;
  /** Shortest remainder worth leaving when trimming hidden time away. */
  minVisibleSeconds?: number;
}

/**
 * Run every check. Errors first, then warnings, each group in timeline order so
 * the list reads the way the video plays.
 */
export function diagnoseProject(project: Project, opts: DiagnoseOptions = {}): Diagnosis[] {
  const fps = opts.fps ?? 30;
  const findings = [
    ...checkCaptionSync(project),
    ...checkHiddenTime(project, opts.minVisibleSeconds ?? 0.08),
    ...checkGaps(project, fps),
    ...checkSlivers(project, opts.minSliverSeconds ?? 0.2),
    ...checkUndecodableMedia(project, opts.minDecodableSeconds ?? 0.4),
  ];
  const rank = (d: Diagnosis) => (d.severity === "error" ? 0 : 1);
  return findings.sort((a, b) => rank(a) - rank(b));
}

/** The ops for every finding that is safe to apply unattended. */
export function autoFixes(findings: readonly Diagnosis[]): OpSpec[] {
  return findings.filter((f) => f.autoFixable).flatMap((f) => f.fix);
}

/**
 * Media clips too short for the browser to fetch and decode before they end.
 *
 * Distinct from SLIVER_ITEM, which is an editorial judgement about a flicker.
 * This one is a playback failure: five 0.235s (7-frame) sound effects made the
 * Remotion Player throw "The browser threw an error while playing the video",
 * and nothing in the editor warned at the moment they were placed. Graphics and
 * captions are exempt — they render locally and have nothing to fetch.
 */
function checkUndecodableMedia(project: Project, minSeconds: number): Diagnosis[] {
  const out: Diagnosis[] = [];
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (item.type !== "audio" && item.type !== "video") continue;
      const len = item.end - item.start;
      if (len <= 0 || len >= minSeconds) continue;
      out.push({
        code: "MEDIA_TOO_SHORT_TO_DECODE",
        severity: "warn",
        message:
          `${item.id} is ${(len * 1000).toFixed(0)}ms of media (${Math.round(len * 30)} frames at 30fps) — ` +
          `too short to fetch and decode reliably, which can break playback in the editor.`,
        itemId: item.id,
        trackId: track.id,
        // Lengthening changes timing and shortening is no help: a person picks.
        autoFixable: false,
        fix: [],
      });
    }
  }
  return out;
}
