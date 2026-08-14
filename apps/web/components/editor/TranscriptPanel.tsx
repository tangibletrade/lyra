"use client";
import * as React from "react";
import { toast } from "sonner";
import { FileText, Lightbulb, Loader2, Scissors, Sparkles, X } from "lucide-react";
import type { Item, Project } from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import {
  engine,
  type BrollUtteranceResult,
  type EngineAsset,
  type FillerHit,
} from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { Timecode } from "@/components/ui/timecode";
import { Dialog } from "@/components/ui/dialog";
import {
  speakerColor,
  speakerDisplayName,
  transcriptSpeakers,
} from "@/lib/speakers";

/**
 * TranscriptPanel v2 — Descript-style text-based editing (Wave 12T).
 *
 * Shows a word-level transcript for every PLACED video/audio item whose backing
 * asset carries a `transcript: {words, utterances}` (added by the AI pipeline).
 * Each word is mapped to TIMELINE time using the item's placement/trim:
 *     timelineTime = item.start + (assetTime - trimStart) / speed
 * mirroring the engine's `timelineWords`.
 *
 * Interactions per clip:
 *   - click a word          → seek playhead there + select the clip (timeline
 *                             highlight via the existing selection wash)
 *   - shift-click / drag     → select a word range (highlights the clip + seeks)
 *   - Delete / "Cut" button  → removeRanges on that item for the selected span
 *                             (±40ms padding, adjacent ranges merged) with an
 *                             optional "close gap" ripple (moveItem batch reusing
 *                             the rippleDelete logic).
 *
 * Removed spans render as strikethrough: a word is "removed" when its asset-time
 * no longer falls inside ANY placed item window for that asset — derived from
 * the live doc, so undo/redo restores the text automatically (recoverable).
 *
 * "Clean up speech" runs the engine filler/silence sweep (REST detect-fillers)
 * and opens a review modal (checkbox list + play-in-context + batched removal).
 */

/* ------------------------------- transcript ------------------------------- */

interface RawWord {
  text: string;
  start: number;
  end: number;
  /** Wave 14D: diarized speaker label, when present. */
  speaker?: string;
}
interface RawTranscript {
  words: RawWord[];
}

function parseTranscript(t: unknown): RawTranscript | null {
  if (!t || typeof t !== "object") return null;
  const obj = t as Record<string, unknown>;
  if (!Array.isArray(obj.words)) return null;
  const words = obj.words.filter(
    (w): w is RawWord =>
      !!w &&
      typeof w === "object" &&
      typeof (w as RawWord).text === "string" &&
      typeof (w as RawWord).start === "number" &&
      typeof (w as RawWord).end === "number",
  );
  if (words.length === 0) return null;
  return { words };
}

/** A placed video/audio item — the members of Item that carry a transcript. */
type MediaItem = Extract<Item, { type: "video" | "audio" }>;

function isMediaItem(i: Item): i is MediaItem {
  return (
    (i.type === "video" || i.type === "audio") &&
    typeof (i as { assetId?: unknown }).assetId === "string"
  );
}

function speedOf(i: MediaItem): number {
  return i.timeRemap?.speed && i.timeRemap.speed > 0 ? i.timeRemap.speed : 1;
}

/** A transcript word mapped onto one placed item's timeline window. */
interface ClipWord {
  text: string;
  /** Timeline seconds. */
  start: number;
  end: number;
  /** Original asset seconds (for coverage checks). */
  assetStart: number;
  assetEnd: number;
  removed: boolean;
  /** Wave 14D: diarized speaker label, when present. */
  speaker?: string;
}

interface Clip {
  item: MediaItem;
  asset: EngineAsset;
  words: ClipWord[];
  start: number;
  end: number;
}

/** All placed media items for an asset (used to test word coverage). */
function assetWindows(
  project: Project,
  assetId: string,
): Array<{ trimStart: number; trimEnd: number }> {
  const out: Array<{ trimStart: number; trimEnd: number }> = [];
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (isMediaItem(i) && i.assetId === assetId) {
        out.push({
          trimStart: i.trimStart ?? 0,
          trimEnd: i.trimEnd ?? Infinity,
        });
      }
    }
  }
  return out;
}

const EPS = 1e-6;

function buildClips(
  project: Project | null,
  assets: EngineAsset[],
): Clip[] {
  if (!project) return [];
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const clips: Clip[] = [];
  for (const track of project.tracks) {
    for (const raw of track.items) {
      if (!isMediaItem(raw)) continue;
      const asset = assetById.get(raw.assetId);
      if (!asset) continue;
      const transcript = parseTranscript(asset.transcript);
      if (!transcript) continue;
      const trimStart = raw.trimStart ?? 0;
      const trimEnd = raw.trimEnd ?? Infinity;
      const speed = speedOf(raw);
      const windows = assetWindows(project, raw.assetId);

      const words: ClipWord[] = [];
      for (const w of transcript.words) {
        // Only words whose asset-time falls in THIS item's window.
        if (w.start < trimStart - EPS || w.start > trimEnd + EPS) continue;
        const start = raw.start + (w.start - trimStart) / speed;
        const end = raw.start + (Math.min(w.end, trimEnd) - trimStart) / speed;
        // "Removed" = no placed window (of any item for this asset) still
        // covers the word's asset-time. Derived from the live doc so undo
        // restores it. For the currently-open item the word is present, so
        // removed words come from OTHER trims of the same asset that used to
        // include this span — we test the union of all windows.
        const covered = windows.some(
          (win) =>
            w.start >= win.trimStart - EPS && w.start <= win.trimEnd + EPS,
        );
        words.push({
          text: w.text,
          start,
          end,
          assetStart: w.start,
          assetEnd: w.end,
          removed: !covered,
          speaker: w.speaker,
        });
      }
      if (words.length === 0) continue;
      words.sort((a, b) => a.assetStart - b.assetStart);
      clips.push({
        item: raw,
        asset,
        words,
        start: raw.start,
        end: raw.end,
      });
    }
  }
  return clips.sort((a, b) => a.start - b.start);
}

/* ------------------------------ range helpers ----------------------------- */

const PADDING = 0.04; // ±40ms
// Absorb sub-120ms gaps between padded ranges so consecutive words (which sit
// ~80–100ms apart) cut as ONE clean range instead of leaving audible slivers.
const MERGE_GAP = 0.12;

/** Merge padded, sorted timeline-second ranges (bridging tiny inter-word gaps). */
function mergeRanges(
  ranges: Array<{ start: number; end: number }>,
  bounds: { start: number; end: number },
): Array<{ start: number; end: number }> {
  const padded = ranges
    .map((r) => ({
      start: Math.max(bounds.start, r.start - PADDING),
      end: Math.min(bounds.end, r.end + PADDING),
    }))
    .filter((r) => r.end - r.start > EPS)
    .sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const r of padded) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + MERGE_GAP) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/** Total removed span (for the close-gap ripple + duration reporting). */
function spanOf(ranges: Array<{ start: number; end: number }>): number {
  return ranges.reduce((s, r) => s + (r.end - r.start), 0);
}

/**
 * Compose the close-gap ripple moveItem batch from the POST-cut project. Every
 * survivor on each affected track starting at/after `from` shifts left by that
 * track's total removed span — mirroring `rippleDeleteSelected`. Because
 * `removeRanges` mints NEW ids for trailing segments, this MUST run against the
 * project returned by the removeRanges op (not the pre-cut doc), so the freshly
 * split tail segments are included and the gap actually closes.
 */
function composeCloseGap(
  postProject: Project,
  trackSpans: Map<string, number>,
  from: number,
): Array<{ op: string; args: Record<string, unknown> }> {
  const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
  for (const [trackId, span] of trackSpans) {
    if (span <= EPS) continue;
    const track = postProject.tracks.find((t) => t.id === trackId);
    if (!track) continue;
    const downstream = track.items
      .filter((i) => i.start >= from - EPS)
      .sort((a, b) => a.start - b.start);
    for (const i of downstream) {
      ops.push({
        op: "moveItem",
        args: {
          itemId: i.id,
          start: Math.max(0, i.start - span),
          trackId,
        },
      });
    }
  }
  return ops;
}

/* -------------------------------- component ------------------------------- */

export function TranscriptPanel() {
  const assets = useEditorStore((s) => s.assets);
  const project = useEditorStore((s) => s.project);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const select = useEditorStore((s) => s.select);
  const runOps = useEditorStore((s) => s.runOps);
  const fps = project?.fps ?? 30;

  const clips = React.useMemo(
    () => buildClips(project, assets),
    [project, assets],
  );

  // Word-range selection scoped to a single clip: {itemId, anchor, focus} word
  // indices (into that clip's words[]).
  const [sel, setSel] = React.useState<{
    itemId: string;
    anchor: number;
    focus: number;
  } | null>(null);
  const [closeGap, setCloseGap] = React.useState(true);
  const [fillerOpen, setFillerOpen] = React.useState(false);
  const dragging = React.useRef(false);

  // Clear a stale selection if its clip vanished (e.g. after a cut/undo).
  React.useEffect(() => {
    if (sel && !clips.some((c) => c.item.id === sel.itemId)) setSel(null);
  }, [clips, sel]);

  const selRange = (c: Clip) => {
    if (!sel || sel.itemId !== c.item.id) return null;
    const lo = Math.min(sel.anchor, sel.focus);
    const hi = Math.max(sel.anchor, sel.focus);
    return { lo, hi };
  };

  const seekWord = (c: Clip, w: ClipWord) => {
    setPlayhead(Math.max(0, w.start));
    select([c.item.id]); // timeline highlight via existing selection wash
  };

  const beginSelect = (c: Clip, idx: number, additive: boolean) => {
    dragging.current = true;
    if (additive && sel && sel.itemId === c.item.id) {
      setSel({ ...sel, focus: idx });
    } else {
      setSel({ itemId: c.item.id, anchor: idx, focus: idx });
    }
    const w = c.words[idx]!;
    seekWord(c, w);
  };

  const extendSelect = (c: Clip, idx: number) => {
    if (!dragging.current || !sel || sel.itemId !== c.item.id) return;
    setSel({ ...sel, focus: idx });
  };

  React.useEffect(() => {
    const up = () => {
      dragging.current = false;
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, []);

  /** Cut the current word-range selection out of its clip. */
  const cutSelection = React.useCallback(async () => {
    if (!sel || !project) return;
    const clip = clips.find((c) => c.item.id === sel.itemId);
    if (!clip) return;
    const r = selRange(clip);
    if (!r) return;
    const chosen = clip.words
      .slice(r.lo, r.hi + 1)
      .filter((w) => !w.removed);
    if (chosen.length === 0) return;
    const merged = mergeRanges(
      chosen.map((w) => ({ start: w.start, end: w.end })),
      { start: clip.item.start, end: clip.item.end },
    );
    if (merged.length === 0) return;
    // Guard: removeRanges refuses to delete the whole item.
    const total = spanOf(merged);
    if (total >= clip.item.end - clip.item.start - EPS) {
      toast.error("That would remove the entire clip — use delete instead");
      return;
    }
    const track = project.tracks.find((t) =>
      t.items.some((i) => i.id === clip.item.id),
    );
    try {
      // Phase 1: split around + delete the ranges (gaps left in place).
      await runOps([
        { op: "removeRanges", args: { itemId: clip.item.id, ranges: merged } },
      ]);
      // Phase 2: close the gap from the POST-cut doc so the new tail segments
      // (fresh ids) are included in the ripple.
      if (closeGap && track) {
        const post = useEditorStore.getState().project;
        if (post) {
          const from = merged[0]!.start;
          const rippleOps = composeCloseGap(
            post,
            new Map([[track.id, total]]),
            from,
          );
          if (rippleOps.length) await runOps(rippleOps);
        }
      }
      toast.success(
        `Cut ${chosen.length} word${chosen.length === 1 ? "" : "s"} — ${fmtSaved(total)}`,
      );
      setSel(null);
    } catch (e) {
      toast.error(
        `Cut failed: ${e instanceof Error ? e.message : "unknown error"}`,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, project, clips, closeGap, runOps]);

  // Delete/Backspace cuts the active word-range selection.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!sel) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      )
        return;
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        void cutSelection();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sel, cutSelection]);

  if (clips.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
        <FileText className="h-6 w-6 text-ink-2" />
        <p className="text-xs text-ink-1">No transcript on the timeline yet</p>
        <p className="text-[11px] text-ink-2">
          Place a video or audio clip with speech — its transcript appears here
          once the AI pipeline has processed it. Then edit the video by editing
          the text.
        </p>
      </div>
    );
  }

  const hasSelection = !!sel;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Toolbar */}
      <div className="flex shrink-0 items-center gap-2 border-b border-line-0 px-2 py-1.5">
        <button
          onClick={() => setFillerOpen(true)}
          className="flex h-7 items-center gap-1.5 rounded-control border border-line-1 bg-bg-2 px-2 text-[11px] font-medium text-ink-0 transition-colors hover:bg-bg-3"
          title="Detect filler words and dead-air silences to remove"
        >
          <Sparkles className="h-3.5 w-3.5 text-accent" />
          Clean up speech
        </button>
        <div className="ml-auto flex items-center gap-2">
          <label
            className="flex cursor-pointer items-center gap-1 text-[11px] text-ink-1"
            title="Shift downstream clips left to close the gap left by a cut"
          >
            <input
              type="checkbox"
              checked={closeGap}
              onChange={(e) => setCloseGap(e.target.checked)}
              className="accent-accent"
            />
            Close gap
          </label>
          <button
            disabled={!hasSelection}
            onClick={() => void cutSelection()}
            className="flex h-7 items-center gap-1.5 rounded-control border border-line-1 bg-bg-2 px-2 text-[11px] font-medium text-ink-0 transition-colors enabled:hover:bg-bg-3 disabled:opacity-40"
            title="Cut the selected words (Delete)"
          >
            <Scissors className="h-3.5 w-3.5" />
            Cut
          </button>
        </div>
      </div>

      {/* Clips */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {clips.map((c) => {
          const r = selRange(c);
          const speakers = transcriptSpeakers(c.asset.transcript);
          const names = c.asset.speakerNames;
          return (
            <div key={c.item.id} className="border-b border-line-0">
              <div className="sticky top-0 z-10 flex items-center gap-2 bg-bg-1/95 px-2 py-1.5 backdrop-blur">
                <span className="truncate text-[11px] font-medium text-ink-1">
                  {c.asset.filename}
                </span>
                {c.item.type === "video" && (
                  <BrollButton itemId={c.item.id} fps={fps} />
                )}
                <Timecode
                  seconds={c.start}
                  fps={fps}
                  className="ml-auto shrink-0 text-[10px] text-ink-2"
                />
                <span className="shrink-0 text-[10px] text-ink-2">–</span>
                <Timecode
                  seconds={c.end}
                  fps={fps}
                  className="shrink-0 text-[10px] text-ink-2"
                />
              </div>
              {speakers.length > 0 && (
                <SpeakerRail
                  projectId={c.asset.projectId}
                  assetId={c.asset.id}
                  speakers={speakers}
                  names={names}
                />
              )}
              <div
                className="flex flex-wrap gap-x-1 gap-y-0.5 px-2 py-2 leading-relaxed"
                // Touch drag-select: hit-test the word under the finger, since
                // pointerenter is suppressed by implicit capture on touch.
                onPointerMove={(e) => {
                  if (e.pointerType === "mouse" || !dragging.current) return;
                  const el = document
                    .elementFromPoint(e.clientX, e.clientY)
                    ?.closest<HTMLElement>("[data-word-idx]");
                  if (!el) return;
                  const idx = Number(el.dataset.wordIdx);
                  if (Number.isInteger(idx) && !c.words[idx]?.removed) {
                    extendSelect(c, idx);
                  }
                }}
              >
                {c.words.map((w, i) => {
                  const inSel = r != null && i >= r.lo && i <= r.hi;
                  const sc =
                    w.speaker && !w.removed && !inSel
                      ? speakerColor(w.speaker)
                      : null;
                  return (
                    <span
                      key={i}
                      data-word-idx={i}
                      onPointerDown={(e) =>
                        !w.removed && beginSelect(c, i, e.shiftKey)
                      }
                      // Mouse extends via enter; touch never fires enter mid-drag
                      // (the pointer is implicitly captured), so the container's
                      // pointermove hit-tests instead.
                      onPointerEnter={(e) =>
                        e.pointerType === "mouse" &&
                        !w.removed &&
                        extendSelect(c, i)
                      }
                      style={sc ? { color: sc.fg } : undefined}
                      className={[
                        "cursor-pointer select-none rounded-sm px-0.5 text-xs transition-colors",
                        w.removed
                          ? "text-ink-2 line-through decoration-danger/70"
                          : inSel
                            ? "bg-accent/25 text-ink-0"
                            : sc
                              ? "hover:bg-bg-3"
                              : "text-ink-1 hover:bg-bg-3 hover:text-ink-0",
                      ].join(" ")}
                      title={
                        w.removed
                          ? "Removed (undo to restore)"
                          : w.speaker
                            ? speakerDisplayName(w.speaker, names)
                            : undefined
                      }
                    >
                      {w.text}
                    </span>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {fillerOpen && (
        <FillerSweepModal
          onClose={() => setFillerOpen(false)}
          clips={clips}
        />
      )}
    </div>
  );
}

function fmtSaved(seconds: number): string {
  return `−${seconds.toFixed(1)}s`;
}

/* -------------------------------- b-roll --------------------------------- */

/**
 * Wave 16-Q1 b-roll lightbulb. For a video item, fetches per-utterance b-roll
 * suggestions (POST /suggest-broll) and shows a popover of thumbs grouped by
 * utterance. Clicking a thumb places that asset on an overlay track at the
 * utterance time (2–4s), via addMedia.
 */
function BrollButton({ itemId, fps }: { itemId: string; fps: number }) {
  const projectId = useEditorStore((s) => s.projectId);
  const [open, setOpen] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [results, setResults] = React.useState<BrollUtteranceResult[] | null>(
    null,
  );

  const load = async () => {
    if (!projectId) return;
    setOpen(true);
    if (results || loading) return;
    setLoading(true);
    setError(null);
    try {
      const res = await engine.suggestBroll(projectId, itemId, 4);
      setResults(res.results);
      if (res.results.every((r) => r.suggestions.length === 0)) {
        setError(
          res.semantic
            ? "No matching b-roll in your library yet."
            : "Upload more footage (analyzed for tags/frames) to get suggestions.",
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Suggestion failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative shrink-0">
      <button
        onClick={() => (open ? setOpen(false) : void load())}
        title="Suggest b-roll for this clip's speech"
        className={[
          "flex h-5 items-center gap-1 rounded-control border px-1.5 text-[10px] font-medium transition-colors",
          open
            ? "border-accent bg-accent/15 text-accent"
            : "border-line-1 bg-bg-2 text-ink-1 hover:bg-bg-3",
        ].join(" ")}
      >
        <Lightbulb className="h-3 w-3" />
        B-roll
      </button>
      {open && (
        <BrollPopover
          fps={fps}
          loading={loading}
          error={error}
          results={results}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function BrollPopover({
  fps,
  loading,
  error,
  results,
  onClose,
}: {
  fps: number;
  loading: boolean;
  error: string | null;
  results: BrollUtteranceResult[] | null;
  onClose: () => void;
}) {
  const withHits = (results ?? []).filter((r) => r.suggestions.length > 0);
  return (
    <div className="absolute left-0 top-6 z-30 w-72 rounded-card border border-line-1 bg-bg-1 p-2 shadow-lg">
      <div className="mb-1.5 flex items-center gap-1.5">
        <Lightbulb className="h-3.5 w-3.5 text-accent" />
        <span className="text-[11px] font-medium text-ink-0">
          B-roll suggestions
        </span>
        <button
          onClick={onClose}
          className="ml-auto rounded-control p-0.5 text-ink-2 hover:bg-bg-3"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
      {loading ? (
        <div className="flex items-center justify-center gap-2 py-6 text-[11px] text-ink-1">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Matching your footage…
        </div>
      ) : error ? (
        <p className="py-4 text-center text-[11px] text-ink-2">{error}</p>
      ) : withHits.length === 0 ? (
        <p className="py-4 text-center text-[11px] text-ink-2">
          No suggestions.
        </p>
      ) : (
        <div className="max-h-80 space-y-2 overflow-y-auto">
          {withHits.map((u, i) => (
            <BrollUtteranceRow key={i} u={u} fps={fps} onPlaced={onClose} />
          ))}
        </div>
      )}
    </div>
  );
}

function BrollUtteranceRow({
  u,
  fps,
  onPlaced,
}: {
  u: BrollUtteranceResult;
  fps: number;
  onPlaced: () => void;
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const project = useEditorStore((s) => s.project);
  const runOps = useEditorStore((s) => s.runOps);
  const [placing, setPlacing] = React.useState<string | null>(null);

  /** Place a suggested asset on an overlay track at the utterance time. */
  const place = async (assetId: string) => {
    if (!projectId || !project) return;
    setPlacing(assetId);
    try {
      // Clip length: cover the utterance, clamped to 2–4s.
      const uttLen = Math.max(0, u.timelineEnd - u.timelineTime);
      const len = Math.min(4, Math.max(2, uttLen || 2.5));
      const start = Math.max(0, u.timelineTime);
      // Prefer an existing overlay track; else let addItem auto-create one.
      const overlay = project.tracks
        .filter((t) => t.kind === "overlay")
        .sort((a, b) => a.index - b.index)[0];
      const item: Record<string, unknown> = {
        type: "image", // suggestions are placed as an overlay still by default
        assetId,
        start,
        end: start + len,
      };
      // If the suggested asset is a video, place it as a trimmed video clip.
      const asset = useEditorStore
        .getState()
        .assets.find((a) => a.id === assetId);
      if (asset?.kind === "video") {
        item.type = "video";
        item.trimStart = 0;
        item.trimEnd = len;
      }
      await runOps([
        {
          op: "addItem",
          args: { item, trackId: overlay?.id },
        },
      ]);
      toast.success(`Placed b-roll at ${u.timelineTime.toFixed(1)}s`);
      onPlaced();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Placement failed");
    } finally {
      setPlacing(null);
    }
  };

  return (
    <div className="rounded-card bg-bg-2 p-1.5">
      <div className="mb-1 flex items-center gap-1">
        <Timecode
          seconds={u.timelineTime}
          fps={fps}
          className="shrink-0 text-[9px] text-ink-2"
        />
        <span className="truncate text-[10px] italic text-ink-1">
          “{u.utterance}”
        </span>
      </div>
      <div className="flex gap-1.5 overflow-x-auto">
        {u.suggestions.map((s) => {
          const thumb = absoluteUrl(s.thumbUrl);
          const busy = placing === s.assetId;
          return (
            <button
              key={s.assetId}
              onClick={() => void place(s.assetId)}
              disabled={busy}
              title={`${s.filename} · ${(s.score * 100).toFixed(0)}% (${s.via}) — click to place`}
              className="group relative h-14 w-20 shrink-0 overflow-hidden rounded-control border border-line-1 bg-bg-3 transition-colors hover:border-accent disabled:opacity-50"
            >
              {thumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={thumb}
                  alt={s.filename}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-[9px] text-ink-2">
                  {s.kind}
                </div>
              )}
              <span className="absolute bottom-0 left-0 right-0 bg-black/60 px-1 text-[8px] font-medium text-white">
                {(s.score * 100).toFixed(0)}%
              </span>
              {busy && (
                <span className="absolute inset-0 flex items-center justify-center bg-black/40">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-white" />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ------------------------------ speaker rail ------------------------------ */

/**
 * Colored chips for each diarized speaker on a clip. Clicking a chip reveals an
 * inline rename input; on blur/Enter it PATCHes the asset's speakerNames (the
 * new name then shows everywhere via the asset:update broadcast).
 */
function SpeakerRail({
  projectId,
  assetId,
  speakers,
  names,
}: {
  projectId?: string;
  assetId: string;
  speakers: string[];
  names?: Record<string, string>;
}) {
  const applyAssetUpdate = useEditorStore((s) => s.applyAssetUpdate);
  const [editing, setEditing] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState("");

  const begin = (label: string) => {
    setEditing(label);
    setDraft(names?.[label] ?? "");
  };

  const commit = async (label: string) => {
    setEditing(null);
    const value = draft.trim();
    // No-op if unchanged.
    if ((names?.[label] ?? "") === value) return;
    if (!projectId) return;
    try {
      const { asset } = await engine.setSpeakerNames(projectId, assetId, {
        [label]: value,
      });
      applyAssetUpdate(asset);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Rename failed");
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5 px-2 pb-1.5 pt-0.5">
      <span className="text-[10px] uppercase tracking-wide text-ink-2">
        Speakers
      </span>
      {speakers.map((label) => {
        const sc = speakerColor(label);
        if (editing === label) {
          return (
            <input
              key={label}
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => void commit(label)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void commit(label);
                if (e.key === "Escape") setEditing(null);
              }}
              placeholder={speakerDisplayName(label)}
              className="h-5 w-24 rounded-sm border border-line-1 bg-bg-2 px-1 text-[11px] text-ink-0 outline-none focus-visible:border-accent"
            />
          );
        }
        return (
          <button
            key={label}
            onClick={() => begin(label)}
            title={`${label} — click to rename`}
            style={{ color: sc.fg, backgroundColor: sc.bg, borderColor: sc.border }}
            className="flex h-5 items-center gap-1 rounded-full border px-1.5 text-[11px] font-medium transition-opacity hover:opacity-80"
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: sc.fg }}
            />
            {speakerDisplayName(label, names)}
          </button>
        );
      })}
    </div>
  );
}

/* ---------------------------- filler sweep modal -------------------------- */

interface FillerRow extends FillerHit {
  id: string;
  checked: boolean;
}

function FillerSweepModal({
  onClose,
  clips,
}: {
  onClose: () => void;
  clips: Clip[];
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const project = useEditorStore((s) => s.project);
  const runOps = useEditorStore((s) => s.runOps);
  const fps = project?.fps ?? 30;

  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [rows, setRows] = React.useState<FillerRow[]>([]);
  const [closeGap, setCloseGap] = React.useState(true);
  const [applying, setApplying] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    if (!projectId) return;
    setLoading(true);
    engine
      .detectFillers(projectId)
      .then((res) => {
        if (cancelled) return;
        setRows(
          res.hits.map((h, i) => ({
            ...h,
            id: `${h.itemId}-${h.start.toFixed(3)}-${i}`,
            checked: true,
          })),
        );
        setError(null);
      })
      .catch((e) => {
        if (!cancelled)
          setError(e instanceof Error ? e.message : "Detection failed");
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const toggle = (id: string) =>
    setRows((rs) =>
      rs.map((r) => (r.id === id ? { ...r, checked: !r.checked } : r)),
    );
  const setAll = (checked: boolean) =>
    setRows((rs) => rs.map((r) => ({ ...r, checked })));

  const selected = rows.filter((r) => r.checked);
  const savedSeconds = selected.reduce((s, r) => s + (r.end - r.start), 0);

  // Play ~1s of context before the hit, through to its end.
  const playInContext = (r: FillerRow) => {
    window.dispatchEvent(
      new CustomEvent("lyra:play-range", {
        detail: { start: Math.max(0, r.start - 1), end: r.end },
      }),
    );
  };

  const applyRemoval = async () => {
    if (!project || selected.length === 0) return;
    setApplying(true);
    // Group ranges by item, pad + merge, then compose one batch: all
    // removeRanges first, then (optional) a single global close-gap ripple.
    const byItem = new Map<string, Array<{ start: number; end: number }>>();
    for (const r of selected) {
      const arr = byItem.get(r.itemId) ?? [];
      arr.push({ start: r.start, end: r.end });
      byItem.set(r.itemId, arr);
    }
    const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
    let totalRemoved = 0;
    let earliest = Infinity;
    const trackSpans = new Map<string, number>(); // trackId → removed span

    for (const [itemId, ranges] of byItem) {
      const item = findItemById(project, itemId);
      if (!item) continue;
      const merged = mergeRanges(ranges, {
        start: item.start,
        end: item.end,
      });
      if (merged.length === 0) continue;
      const span = spanOf(merged);
      // Never delete an entire item via the sweep — trim ranges if needed.
      if (span >= item.end - item.start - EPS) continue;
      ops.push({ op: "removeRanges", args: { itemId, ranges: merged } });
      totalRemoved += span;
      earliest = Math.min(earliest, merged[0]!.start);
      const track = project.tracks.find((t) =>
        t.items.some((i) => i.id === itemId),
      );
      if (track)
        trackSpans.set(track.id, (trackSpans.get(track.id) ?? 0) + span);
    }

    if (ops.length === 0) {
      toast.message("Nothing to remove");
      setApplying(false);
      return;
    }

    try {
      // Phase 1: all removeRanges (one undo-able batch).
      await runOps(ops);
      // Phase 2: close gaps from the POST-cut doc (new tail-segment ids).
      if (closeGap && Number.isFinite(earliest)) {
        const post = useEditorStore.getState().project;
        if (post) {
          const rippleOps = composeCloseGap(post, trackSpans, earliest);
          if (rippleOps.length) await runOps(rippleOps);
        }
      }
      toast.success(
        `Removed ${selected.length} clip${selected.length === 1 ? "" : "s"} of speech — ${fmtSaved(totalRemoved)}`,
      );
      onClose();
    } catch (e) {
      toast.error(
        `Removal failed: ${e instanceof Error ? e.message : "unknown error"}`,
      );
      setApplying(false);
    }
  };

  // Human label for a hit: the filler text, or "silence (2.1s)".
  const labelOf = (r: FillerRow) =>
    r.kind === "silence"
      ? `Silence (${(r.end - r.start).toFixed(1)}s)`
      : `"${r.text ?? "…"}"`;

  return (
    <Dialog open onClose={onClose} title="Clean up speech" className="max-w-lg">
      {loading ? (
        <p className="py-6 text-center text-xs text-ink-1">
          Scanning transcript…
        </p>
      ) : error ? (
        <p className="py-6 text-center text-xs text-danger">{error}</p>
      ) : rows.length === 0 ? (
        <p className="py-6 text-center text-xs text-ink-1">
          No filler words or long silences found.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 text-[11px] text-ink-2">
            <span>
              {rows.filter((r) => r.kind === "filler").length} filler
              {" · "}
              {rows.filter((r) => r.kind === "silence").length} silence
            </span>
            <div className="ml-auto flex gap-2">
              <button
                onClick={() => setAll(true)}
                className="text-accent hover:underline"
              >
                Select all
              </button>
              <button
                onClick={() => setAll(false)}
                className="text-ink-1 hover:underline"
              >
                None
              </button>
            </div>
          </div>

          <div className="max-h-72 overflow-y-auto rounded-card border border-line-0">
            {rows.map((r) => (
              <label
                key={r.id}
                className="flex cursor-pointer items-center gap-2 border-b border-line-0 px-2 py-1.5 last:border-b-0 hover:bg-bg-2"
              >
                <input
                  type="checkbox"
                  checked={r.checked}
                  onChange={() => toggle(r.id)}
                  className="accent-accent"
                />
                <span
                  className={[
                    "flex h-4 w-[52px] shrink-0 items-center justify-center rounded-full text-[9px] font-medium uppercase tracking-wide",
                    r.kind === "silence"
                      ? "bg-info/15 text-info"
                      : "bg-warn/15 text-warn",
                  ].join(" ")}
                >
                  {r.kind}
                </span>
                <span className="min-w-0 flex-1 truncate text-xs text-ink-0">
                  {labelOf(r)}
                </span>
                <Timecode
                  seconds={r.start}
                  fps={fps}
                  className="shrink-0 text-[10px] text-ink-2"
                />
                <button
                  onClick={(e) => {
                    e.preventDefault();
                    playInContext(r);
                  }}
                  className="shrink-0 rounded-control px-1.5 py-0.5 text-[10px] text-accent hover:bg-bg-3"
                  title="Play in context (1s pre-roll)"
                >
                  ▶ Play
                </button>
              </label>
            ))}
          </div>

          <div className="flex items-center gap-3">
            <label className="flex cursor-pointer items-center gap-1 text-[11px] text-ink-1">
              <input
                type="checkbox"
                checked={closeGap}
                onChange={(e) => setCloseGap(e.target.checked)}
                className="accent-accent"
              />
              Close gaps
            </label>
            <span className="ml-auto text-xs font-medium text-accent">
              {selected.length > 0 ? fmtSaved(savedSeconds) : "—"}
            </span>
          </div>

          <div className="flex justify-end gap-2">
            <button
              onClick={onClose}
              className="flex h-8 items-center gap-1 rounded-control border border-line-1 bg-bg-2 px-3 text-xs text-ink-1 hover:bg-bg-3"
            >
              <X className="h-3.5 w-3.5" />
              Cancel
            </button>
            <button
              disabled={selected.length === 0 || applying}
              onClick={() => void applyRemoval()}
              className="flex h-8 items-center gap-1.5 rounded-control bg-accent px-3 text-xs font-medium text-accent-ink transition-opacity disabled:opacity-40"
            >
              <Scissors className="h-3.5 w-3.5" />
              Remove {selected.length} selected
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/** Local copy of the timeline-actions helper (avoid importing a hook here). */
function findItemById(project: Project, id: string): Item | undefined {
  for (const t of project.tracks) {
    for (const i of t.items) if (i.id === id) return i;
  }
  return undefined;
}
