"use client";
import * as React from "react";
import type { Item, Track } from "@lyra/timeline";
import { projectDuration } from "@lyra/timeline";
import {
  Scissors,
  Trash2,
  Copy,
  Undo2,
  Redo2,
  Film,
  Music,
  Layers,
  ZoomIn,
  ZoomOut,
  Captions,
} from "lucide-react";
import { toast } from "sonner";
import { useEditorStore, MIN_ZOOM, MAX_ZOOM } from "@/state/editor-store";
import { absoluteUrl } from "@/lib/config";
import { findAsset } from "@/lib/assets";
import { useTimelineActions, findItemById } from "./timeline-actions";
import { filmstripStyle, WaveformCanvas } from "./clip-visuals";
import { Button } from "@/components/ui/button";
import { Timecode } from "@/components/ui/timecode";

const TRACK_HEIGHT = 56;
const RULER_HEIGHT = 28;
const SNAP_PX = 8;
const MIN_DURATION = 0.1;

const KIND_ICON: Record<string, React.ReactNode> = {
  video: <Film className="h-3.5 w-3.5" />,
  audio: <Music className="h-3.5 w-3.5" />,
  overlay: <Layers className="h-3.5 w-3.5" />,
};

export function Timeline() {
  const project = useEditorStore((s) => s.project);
  const zoom = useEditorStore((s) => s.zoom);
  const setZoom = useEditorStore((s) => s.setZoom);
  // NOTE: Timeline does NOT subscribe to `playhead` — the moving line lives in
  // the isolated <PlayheadLine>, and code paths that need the current playhead
  // read it lazily via getState(). This keeps 10Hz playhead ticks from
  // re-rendering the whole track/clip tree (and, transitively, nothing here).
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const selection = useEditorStore((s) => s.selection);
  const toggleSelect = useEditorStore((s) => s.toggleSelect);
  const clearSelection = useEditorStore((s) => s.clearSelection);
  const runOp = useEditorStore((s) => s.runOp);
  const patchLocal = useEditorStore((s) => s.patchLocal);
  const followClaude = useEditorStore((s) => s.followClaude);
  const lastAgentAt = useEditorStore((s) => s.lastAgentAt);
  const agentItemIds = useEditorStore((s) => s.agentItemIds);
  const agentFeed = useEditorStore((s) => s.agentFeed);
  const focusAgentFeedRow = useEditorStore((s) => s.focusAgentFeedRow);
  const actions = useTimelineActions();

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const lanesRef = React.useRef<HTMLDivElement>(null);
  const draggingRef = React.useRef(false);
  const snapGuideRef = React.useRef<HTMLDivElement>(null);
  const [now, setNow] = React.useState(0);

  // Imperatively flash a vertical snap-guide at `timeSec` (or hide if null).
  // Imperative so it never re-renders the timeline during a drag.
  const showSnapGuide = React.useCallback(
    (timeSec: number | null) => {
      const el = snapGuideRef.current;
      if (!el) return;
      if (timeSec == null) {
        el.style.opacity = "0";
        return;
      }
      el.style.transform = `translateX(${timeSec * zoom}px)`;
      el.style.opacity = "1";
      el.classList.remove("lyra-snap-guide");
      // reflow to restart the fade animation
      void el.offsetWidth;
      el.classList.add("lyra-snap-guide");
    },
    [zoom],
  );

  const tracks = React.useMemo(
    () => (project ? [...project.tracks].sort((a, b) => a.index - b.index) : []),
    [project],
  );
  const duration = project ? projectDuration(project) : 0;
  const contentWidth = Math.max(600, (duration + 4) * zoom);
  const highlightActive = followClaude && lastAgentAt > 0 && now - lastAgentAt < 600;
  const cursorActive = followClaude && lastAgentAt > 0 && now - lastAgentAt < 4000;
  const highlightedIds = React.useMemo(
    () => new Set(highlightActive ? agentItemIds : []),
    [agentItemIds, highlightActive],
  );
  const cursorTarget = React.useMemo(
    () => agentCentroid(project, tracks, agentItemIds, zoom),
    [project, tracks, agentItemIds, zoom],
  );

  React.useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, []);

  React.useEffect(() => {
    if (!followClaude || agentItemIds.length === 0 || draggingRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const items = agentItemIds
      .map((id) => (project ? findItemById(project, id) : undefined))
      .filter((item): item is Item => Boolean(item));
    if (items.length === 0) return;
    const left = Math.min(...items.map((item) => item.start * zoom));
    const right = Math.max(...items.map((item) => item.end * zoom));
    const pad = 80;
    const viewLeft = el.scrollLeft;
    const viewRight = viewLeft + el.clientWidth;
    if (left < viewLeft + pad || right > viewRight - pad) {
      el.scrollTo({
        left: Math.max(0, left - pad),
        behavior: "smooth",
      });
    }
  }, [agentItemIds, followClaude, lastAgentAt, project, zoom]);

  // All snap targets (clip edges + playhead) for the currently-dragged item.
  // Playhead is read lazily so Timeline doesn't subscribe to playhead ticks.
  const snapTargets = React.useCallback(
    (excludeId?: string): number[] => {
      const pts: number[] = [0, useEditorStore.getState().playhead];
      if (!project) return pts;
      for (const t of project.tracks) {
        for (const i of t.items) {
          if (i.id === excludeId) continue;
          pts.push(i.start, i.end);
        }
      }
      return pts;
    },
    [project],
  );

  const snap = React.useCallback(
    (timeSec: number, excludeId?: string): number => {
      const px = timeSec * zoom;
      let best = timeSec;
      let bestDist = SNAP_PX;
      for (const target of snapTargets(excludeId)) {
        const d = Math.abs(target * zoom - px);
        if (d < bestDist) {
          bestDist = d;
          best = target;
        }
      }
      return best;
    },
    [snapTargets, zoom],
  );

  // Ctrl+wheel zoom, keeping the cursor time anchored.
  const onWheel = (e: React.WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom * factor));
    setZoom(next);
  };

  // Ruler / empty-lane seek. Snaps the playhead to frame boundaries.
  const seekFromClientX = (clientX: number) => {
    const el = lanesRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const scroll = scrollRef.current?.scrollLeft ?? 0;
    let t = Math.max(0, (clientX - rect.left + scroll) / zoom);
    const fps = project?.fps ?? 30;
    t = Math.round(t * fps) / fps;
    setPlayhead(t);
  };

  if (!project) return null;

  return (
    <div className="relative flex h-[320px] shrink-0 flex-col border-t border-line-0 bg-bg-1">
      {followClaude && agentFeed.length > 0 && (
        <AgentActivityFeed rows={agentFeed} onSelect={focusAgentFeedRow} />
      )}
      {/* Toolbar */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line-0 px-2">
        <Button size="sm" variant="ghost" onClick={() => void actions.splitAtPlayhead()} title="Split (S)">
          <Scissors className="h-3.5 w-3.5" /> Split
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void actions.deleteSelected()}
          disabled={selection.length === 0}
          title="Delete (Del)"
        >
          <Trash2 className="h-3.5 w-3.5" /> Delete
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void actions.duplicateSelected()}
          disabled={selection.length === 0}
          title="Duplicate (Ctrl+D)"
        >
          <Copy className="h-3.5 w-3.5" /> Duplicate
        </Button>
        <div className="mx-1 h-4 w-px bg-line-0" />
        <Button size="sm" variant="ghost" onClick={() => void actions.undo()} title="Undo (Ctrl+Z)">
          <Undo2 className="h-3.5 w-3.5" />
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void actions.redo()} title="Redo (Ctrl+Shift+Z)">
          <Redo2 className="h-3.5 w-3.5" />
        </Button>
        <div className="ml-auto flex items-center gap-1">
          <Button size="icon" variant="ghost" onClick={() => setZoom(zoom * 0.85)} title="Zoom out">
            <ZoomOut className="h-3.5 w-3.5" />
          </Button>
          <span className="w-14 text-center font-mono tabular-nums text-[11px] text-ink-2">
            {Math.round(zoom)}px/s
          </span>
          <Button size="icon" variant="ghost" onClick={() => setZoom(zoom * 1.15)} title="Zoom in">
            <ZoomIn className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* Scroll area: fixed left gutter + scrollable lanes */}
      <div className="flex min-h-0 flex-1">
        {/* Track gutter */}
        <div
          className="w-28 shrink-0 border-r border-line-1 bg-bg-1"
          style={{ paddingTop: RULER_HEIGHT }}
        >
          {tracks.map((t) => (
            <div
              key={t.id}
              className="flex items-center gap-1.5 border-b border-line-0 px-2 text-[11px] text-ink-1"
              style={{ height: TRACK_HEIGHT }}
            >
              {KIND_ICON[t.kind]}
              <span className="capitalize">{t.kind}</span>
              <span className="ml-auto font-mono tabular-nums text-ink-2">{t.index}</span>
            </div>
          ))}
        </div>

        {/* Scrollable timeline body */}
        <div
          ref={scrollRef}
          className="relative min-w-0 flex-1 overflow-x-auto overflow-y-hidden"
          onWheel={onWheel}
        >
          <div style={{ width: contentWidth, position: "relative" }}>
            {/* Ruler */}
            <Ruler
              duration={duration}
              zoom={zoom}
              fps={project.fps}
              height={RULER_HEIGHT}
              onSeek={seekFromClientX}
            />

            {/* Lanes */}
            <div
              ref={lanesRef}
              className="relative"
              onMouseDown={(e) => {
                // Click empty lane area → seek + clear selection.
                if (e.target === e.currentTarget) {
                  clearSelection();
                  seekFromClientX(e.clientX);
                }
              }}
            >
              {tracks.map((track) => (
                <TrackLane
                  key={track.id}
                  track={track}
                  zoom={zoom}
                  height={TRACK_HEIGHT}
                  selection={selection}
                  onSelect={(id, additive) => toggleSelect(id, additive)}
                  snap={snap}
                  tracks={tracks}
                  onSeekEmpty={seekFromClientX}
                  clearSelection={clearSelection}
                  highlightedIds={highlightedIds}
                  showSnapGuide={showSnapGuide}
                  onDragState={(active) => {
                    draggingRef.current = active;
                    if (!active) showSnapGuide(null);
                  }}
                  onMove={(itemId, start, trackId) => {
                    const cur = findItemById(project, itemId);
                    if (!cur) return;
                    // optimistic local
                    const dur = cur.end - cur.start;
                    patchLocal(moveLocal(project, itemId, start, dur, trackId));
                    void runOp("moveItem", { itemId, start, trackId }).catch(
                      (err) =>
                        toast.error(err instanceof Error ? err.message : "move failed"),
                    );
                  }}
                  onTrim={(itemId, edge, timeSec) => {
                    const cur = findItemById(project, itemId);
                    if (!cur) return;
                    const args =
                      edge === "start"
                        ? { itemId, start: timeSec }
                        : { itemId, end: timeSec };
                    patchLocal(trimLocal(project, itemId, edge, timeSec));
                    void runOp("trimItem", args).catch((err) =>
                      toast.error(err instanceof Error ? err.message : "trim failed"),
                    );
                  }}
                />
              ))}
              {tracks.length === 0 && (
                <div className="flex h-40 items-center justify-center text-sm text-ink-2">
                  Drop media here or ask Claude
                </div>
              )}
            </div>

            {/* Snap guide (imperative — flashes on snap during a drag) */}
            <div
              ref={snapGuideRef}
              className="pointer-events-none absolute top-0 left-0 z-30 w-px bg-accent opacity-0"
              style={{
                height: RULER_HEIGHT + tracks.length * TRACK_HEIGHT,
                transform: "translateX(0px)",
              }}
            />

            {/* Playhead (isolated — re-renders on playhead ticks only) */}
            <PlayheadLine
              zoom={zoom}
              height={RULER_HEIGHT + tracks.length * TRACK_HEIGHT}
            />
            {cursorTarget && (
              <div
                className="pointer-events-none absolute z-40 flex items-start gap-1.5 transition-all duration-150 ease-out"
                style={{
                  left: cursorTarget.x,
                  top: cursorTarget.y,
                  opacity: cursorActive ? 1 : 0,
                  transform: "translate(10px, -10px)",
                }}
              >
                <div className="h-0 w-0 border-l-[9px] border-r-[3px] border-t-[14px] border-l-ai border-r-transparent border-t-transparent" />
                <div className="rounded-control bg-ai px-1.5 py-0.5 text-[11px] font-semibold text-ink-0 shadow-float">
                  Claude
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Playhead (isolated)                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The moving playhead line. It subscribes to `playhead` on its own so the 10Hz
 * playback ticks (and timeline seeks) re-render ONLY this ~2-node component,
 * never the track/clip tree or the PreviewPanel. Uses translateX (compositor
 * transform) rather than `left` to avoid layout on every frame.
 */
const PlayheadLine = React.memo(function PlayheadLine({
  zoom,
  height,
}: {
  zoom: number;
  height: number;
}) {
  const playhead = useEditorStore((s) => s.playhead);
  return (
    <div
      className="pointer-events-none absolute top-0 left-0 z-20 w-px bg-accent"
      style={{
        height,
        transform: `translateX(${playhead * zoom}px)`,
        willChange: "transform",
      }}
    >
      <div className="absolute -left-[3px] top-0 h-2.5 w-1.5 rounded-b-[1px] bg-accent" />
    </div>
  );
});

/* -------------------------------------------------------------------------- */
/* Ruler                                                                      */
/* -------------------------------------------------------------------------- */

function Ruler({
  duration,
  zoom,
  fps,
  height,
  onSeek,
}: {
  duration: number;
  zoom: number;
  fps: number;
  height: number;
  onSeek: (clientX: number) => void;
}) {
  // Choose a tick interval (seconds) so ticks are ~80px apart.
  const targetPx = 80;
  const rawSec = targetPx / zoom;
  const niceSteps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = niceSteps.find((s) => s >= rawSec) ?? 600;
  const total = Math.max(duration + 4, 10);
  const ticks: number[] = [];
  for (let t = 0; t <= total; t += step) ticks.push(t);

  const dragging = React.useRef(false);
  return (
    <div
      className="relative select-none border-b border-line-0 bg-bg-1"
      style={{ height }}
      onMouseDown={(e) => {
        dragging.current = true;
        onSeek(e.clientX);
      }}
      onMouseMove={(e) => {
        if (dragging.current) onSeek(e.clientX);
      }}
      onMouseUp={() => (dragging.current = false)}
      onMouseLeave={() => (dragging.current = false)}
    >
      {ticks.map((t) => (
        <div
          key={t}
          className="absolute top-0 flex h-full flex-col justify-end"
          style={{ left: t * zoom }}
        >
          <div className="h-2 w-px bg-line-0" />
          <Timecode
            seconds={t}
            fps={fps}
            className="absolute bottom-0.5 left-1 text-[11px] text-ink-2"
          />
        </div>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Track lane + clips                                                         */
/* -------------------------------------------------------------------------- */

function TrackLane({
  track,
  zoom,
  height,
  selection,
  onSelect,
  snap,
  tracks,
  onMove,
  onTrim,
  onSeekEmpty,
  clearSelection,
  highlightedIds,
  showSnapGuide,
  onDragState,
}: {
  track: Track;
  zoom: number;
  height: number;
  selection: string[];
  onSelect: (id: string, additive: boolean) => void;
  snap: (t: number, excludeId?: string) => number;
  tracks: Track[];
  onMove: (itemId: string, start: number, trackId: string) => void;
  onTrim: (itemId: string, edge: "start" | "end", timeSec: number) => void;
  onSeekEmpty: (clientX: number) => void;
  clearSelection: () => void;
  highlightedIds: Set<string>;
  showSnapGuide: (timeSec: number | null) => void;
  onDragState: (active: boolean) => void;
}) {
  return (
    <div
      className="relative border-b border-line-0"
      style={{ height }}
      data-track-id={track.id}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          clearSelection();
          onSeekEmpty(e.clientX);
        }
      }}
    >
      {track.items.map((item) => (
        <ClipView
          key={item.id}
          item={item}
          zoom={zoom}
          height={height}
          selected={selection.includes(item.id)}
          onSelect={onSelect}
          snap={snap}
          tracks={tracks}
          highlighted={highlightedIds.has(item.id)}
          onDragState={onDragState}
          showSnapGuide={showSnapGuide}
          onMove={onMove}
          onTrim={onTrim}
        />
      ))}
    </div>
  );
}

function clipColor(type: Item["type"], selected: boolean): string {
  // Kind-tinted headers (Darkroom "instrument" spec):
  //  - video/image: neutral raised (filmstrip / thumb carries the identity)
  //  - audio: neutral base (waveform is phosphor-tinted in WaveformCanvas)
  //  - caption/text: ink chip (bg-bg-3, ink-0)
  //  - shape: neutral raised
  //  - motionGraphic: neutral (ai-tint reserved for agent-generated only)
  const base: Record<string, string> = {
    video: "bg-bg-2 border-line-1 text-ink-0",
    audio: "bg-bg-2 border-line-1 text-ink-0",
    image: "bg-bg-2 border-line-1 text-ink-0",
    text: "bg-bg-3 border-line-1 text-ink-0",
    shape: "bg-bg-2 border-line-1 text-ink-0",
    caption: "bg-bg-3 border-line-1 text-ink-0",
    motionGraphic: "bg-bg-2 border-line-1 text-ink-0",
  };
  const sel = selected ? "lyra-clip-selected" : "";
  return `${base[type] ?? "bg-bg-2 border-line-1 text-ink-0"} ${sel}`;
}

type DragMode =
  | { kind: "move"; startX: number; startY: number; origStart: number }
  | { kind: "trim-start"; startX: number; origStart: number }
  | { kind: "trim-end"; startX: number; origEnd: number };

function ClipView({
  item,
  zoom,
  height,
  selected,
  onSelect,
  snap,
  tracks,
  onMove,
  onTrim,
  highlighted,
  onDragState,
  showSnapGuide,
}: {
  item: Item;
  zoom: number;
  height: number;
  selected: boolean;
  onSelect: (id: string, additive: boolean) => void;
  snap: (t: number, excludeId?: string) => number;
  tracks: Track[];
  highlighted: boolean;
  onDragState: (active: boolean) => void;
  showSnapGuide: (timeSec: number | null) => void;
  onMove: (itemId: string, start: number, trackId: string) => void;
  onTrim: (itemId: string, edge: "start" | "end", timeSec: number) => void;
}) {
  const drag = React.useRef<DragMode | null>(null);
  const [preview, setPreview] = React.useState<{
    start: number;
    end: number;
    dy: number;
  } | null>(null);

  // One-shot selection glow: pulse when this clip transitions to selected.
  const [glow, setGlow] = React.useState(false);
  const prevSelected = React.useRef(selected);
  React.useEffect(() => {
    if (selected && !prevSelected.current) {
      setGlow(true);
      const id = window.setTimeout(() => setGlow(false), 700);
      prevSelected.current = selected;
      return () => window.clearTimeout(id);
    }
    prevSelected.current = selected;
  }, [selected]);

  const onPointerDownBody = (e: React.PointerEvent) => {
    e.stopPropagation();
    onSelect(item.id, e.shiftKey);
    if (item.locked) return;
    drag.current = {
      kind: "move",
      startX: e.clientX,
      startY: e.clientY,
      origStart: item.start,
    };
    onDragState(true);
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onPointerDownEdge =
    (edge: "start" | "end") => (e: React.PointerEvent) => {
      e.stopPropagation();
      onSelect(item.id, false);
      if (item.locked) return;
      drag.current =
        edge === "start"
          ? { kind: "trim-start", startX: e.clientX, origStart: item.start }
          : { kind: "trim-end", startX: e.clientX, origEnd: item.end };
      onDragState(true);
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    };

  const SNAP_EPS = 0.0005;
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dxSec = (e.clientX - d.startX) / zoom;
    if (d.kind === "move") {
      const rawStart = Math.max(0, d.origStart + dxSec);
      const newStart = snap(rawStart, item.id);
      const dur = item.end - item.start;
      const dy = e.clientY - d.startY;
      showSnapGuide(Math.abs(newStart - rawStart) > SNAP_EPS ? newStart : null);
      setPreview({ start: newStart, end: newStart + dur, dy });
    } else if (d.kind === "trim-start") {
      const raw = d.origStart + dxSec;
      let s = snap(raw, item.id);
      const snapped = Math.abs(s - raw) > SNAP_EPS;
      s = Math.min(s, item.end - MIN_DURATION);
      s = Math.max(0, s);
      showSnapGuide(snapped ? s : null);
      setPreview({ start: s, end: item.end, dy: 0 });
    } else if (d.kind === "trim-end") {
      const raw = d.origEnd + dxSec;
      let en = snap(raw, item.id);
      const snapped = Math.abs(en - raw) > SNAP_EPS;
      en = Math.max(en, item.start + MIN_DURATION);
      showSnapGuide(snapped ? en : null);
      setPreview({ start: item.start, end: en, dy: 0 });
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    onDragState(false);
    try {
      (e.target as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const p = preview;
    setPreview(null);
    if (!d || !p) return;

    if (d.kind === "move") {
      // Determine target track from vertical offset.
      const curIdx = tracks.findIndex((t) => t.id === item.trackId);
      const laneShift = Math.round(p.dy / height);
      const targetIdx = Math.max(
        0,
        Math.min(tracks.length - 1, curIdx + laneShift),
      );
      const targetTrack = tracks[targetIdx]!;
      const moved =
        Math.abs(p.start - d.origStart) > 0.001 ||
        targetTrack.id !== item.trackId;
      if (moved) onMove(item.id, p.start, targetTrack.id);
    } else if (d.kind === "trim-start") {
      if (Math.abs(p.start - item.start) > 0.001)
        onTrim(item.id, "start", p.start);
    } else if (d.kind === "trim-end") {
      if (Math.abs(p.end - item.end) > 0.001) onTrim(item.id, "end", p.end);
    }
  };

  const dispLeft = (preview?.start ?? item.start) * zoom;
  const dispWidth = Math.max(
    6,
    ((preview?.end ?? item.end) - (preview?.start ?? item.start)) * zoom,
  );

  // ---- media visuals (filmstrip / waveform / thumb) -----------------------
  const assets = useEditorStore((s) => s.assets);
  const asset =
    "assetId" in item ? findAsset(assets, item.assetId as string) : undefined;
  const trimStart =
    "trimStart" in item ? ((item as { trimStart?: number }).trimStart ?? 0) : 0;
  const trimEnd =
    "trimEnd" in item
      ? ((item as { trimEnd?: number }).trimEnd ?? item.end - item.start)
      : item.end - item.start;

  let mediaBg: React.CSSProperties | undefined;
  if (item.type === "video" && asset?.stripUrl) {
    const url = absoluteUrl(asset.stripUrl);
    if (url) mediaBg = filmstripStyle(url, asset.duration, trimStart, zoom);
  } else if (item.type === "image" && asset?.thumbUrl) {
    const url = absoluteUrl(asset.thumbUrl);
    if (url) {
      mediaBg = {
        backgroundImage: `url("${url}")`,
        backgroundSize: "auto 100%",
        backgroundRepeat: "repeat-x",
      };
    }
  }
  const waveUrl =
    item.type === "audio" && asset?.waveformUrl
      ? absoluteUrl(asset.waveformUrl)
      : undefined;

  // Unique keyframe times (item-local seconds) for the diamond markers.
  const kfTimes = React.useMemo(() => {
    if (item.keyframes.length === 0) return [] as number[];
    return [...new Set(item.keyframes.map((k) => Math.round(k.time * 1000)))]
      .sort((a, b) => a - b)
      .map((ms) => ms / 1000);
  }, [item.keyframes]);

  return (
    <div
      className={`absolute top-1 flex flex-col overflow-hidden rounded-clip border text-[11px] ${clipColor(
        item.type,
        selected,
      )} ${item.locked ? "opacity-60" : "cursor-grab active:cursor-grabbing"} ${
        glow && !highlighted ? "lyra-flash" : ""
      }`}
      style={{
        left: dispLeft,
        width: dispWidth,
        height: height - 8,
        transform: preview?.dy ? `translateY(${preview.dy}px)` : undefined,
        zIndex: preview ? 30 : 10,
        boxShadow: highlighted
          ? "inset 0 0 0 1.5px var(--ai)"
          : undefined,
        transition: highlighted ? "box-shadow 200ms ease-out" : undefined,
      }}
      onPointerDown={onPointerDownBody}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      title={`${item.type} ${item.id}`}
    >
      {/* Media background: filmstrip (video) / tiled thumb (image) */}
      {mediaBg && (
        <div
          className="pointer-events-none absolute inset-0 opacity-80"
          style={mediaBg}
        />
      )}
      {/* Waveform (audio) */}
      {waveUrl && (
        <WaveformCanvas
          url={waveUrl}
          width={dispWidth}
          height={height - 10}
          trimStart={trimStart}
          trimEnd={trimEnd}
          assetDuration={asset?.duration}
        />
      )}

      {/* Trim handles */}
      <div
        className="absolute left-0 top-0 z-10 h-full w-1.5 cursor-ew-resize bg-black/20 hover:bg-black/40"
        onPointerDown={onPointerDownEdge("start")}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      />
      <div
        className="absolute right-0 top-0 z-10 h-full w-1.5 cursor-ew-resize bg-black/20 hover:bg-black/40"
        onPointerDown={onPointerDownEdge("end")}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      />

      <div className="relative flex min-w-0 items-center gap-1 truncate px-2 py-1 font-medium [text-shadow:0_1px_2px_rgba(0,0,0,0.9)]">
        {item.type === "caption" && (
          <Captions className="h-3 w-3 shrink-0" aria-label="Captions" />
        )}
        <span className="truncate">{clipLabel(item)}</span>
      </div>

      {/* Keyframe diamonds along the bottom edge (item-local times) */}
      {kfTimes.length > 0 && (
        <div className="pointer-events-none absolute bottom-0 left-0 h-2 w-full">
          {kfTimes.map((t) => (
            <div
              key={t}
              className="absolute bottom-[3px] h-[7px] w-[7px] rotate-45 rounded-[1px] border border-accent bg-accent"
              style={{ left: t * zoom - 3.5 }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function AgentActivityFeed({
  rows,
  onSelect,
}: {
  rows: Array<{ id: string; label: string; itemIds: string[] }>;
  onSelect: (rowId: string) => void;
}) {
  const [collapsed, setCollapsed] = React.useState(false);
  return (
    <div className="absolute bottom-3 left-32 z-50 w-72 overflow-hidden rounded-card border border-ai/20 bg-bg-1 shadow-float backdrop-blur">
      <button
        className="flex h-7 w-full items-center justify-between border-b border-line-0 px-2 text-left text-[11px] font-semibold text-ai"
        onClick={() => setCollapsed((v) => !v)}
      >
        <span>Claude activity</span>
        <span className="text-ink-2">{collapsed ? "+" : "-"}</span>
      </button>
      {!collapsed && (
        <div className="max-h-32 overflow-y-auto py-1">
          {rows.map((row) => (
            <button
              key={row.id}
              className="block w-full truncate px-2 py-1 text-left text-[11px] text-ink-1 hover:bg-ai-dim/20 hover:text-ai"
              onClick={() => onSelect(row.id)}
              title={row.label}
            >
              {row.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function agentCentroid(
  project: import("@lyra/timeline").Project | null,
  tracks: Track[],
  itemIds: string[],
  zoom: number,
): { x: number; y: number } | null {
  if (!project || itemIds.length === 0) return null;
  const points: Array<{ x: number; y: number }> = [];
  for (const id of itemIds) {
    const item = findItemById(project, id);
    if (!item) continue;
    const trackIndex = Math.max(
      0,
      tracks.findIndex((track) => track.id === item.trackId),
    );
    points.push({
      x: ((item.start + item.end) / 2) * zoom,
      y: RULER_HEIGHT + trackIndex * TRACK_HEIGHT + TRACK_HEIGHT / 2,
    });
  }
  if (points.length === 0) return null;
  return {
    x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
    y: points.reduce((sum, p) => sum + p.y, 0) / points.length,
  };
}

function clipLabel(item: Item): string {
  switch (item.type) {
    case "text":
      return item.text || "text";
    case "caption": {
      const words = item.words
        .slice(0, 6)
        .map((w) => w.text)
        .join(" ");
      return words || "captions";
    }
    case "shape":
      return item.shape;
    case "motionGraphic":
      return "motion";
    case "video":
    case "audio":
    case "image":
      return item.assetId;
    default:
      return "clip";
  }
}

/* -------------------------------------------------------------------------- */
/* Optimistic local patch helpers                                             */
/* -------------------------------------------------------------------------- */

function moveLocal(
  project: import("@lyra/timeline").Project,
  itemId: string,
  start: number,
  dur: number,
  trackId: string,
): import("@lyra/timeline").Project {
  const item = project.tracks.flatMap((t) => t.items).find((i) => i.id === itemId);
  if (!item) return project;
  const moved = { ...item, start, end: start + dur, trackId } as Item;
  return {
    ...project,
    tracks: project.tracks.map((t) => {
      const without = t.items.filter((i) => i.id !== itemId);
      if (t.id === trackId) {
        return { ...t, items: [...without, moved].sort((a, b) => a.start - b.start) };
      }
      return { ...t, items: without };
    }),
  };
}

function trimLocal(
  project: import("@lyra/timeline").Project,
  itemId: string,
  edge: "start" | "end",
  timeSec: number,
): import("@lyra/timeline").Project {
  return {
    ...project,
    tracks: project.tracks.map((t) => ({
      ...t,
      items: t.items.map((i) =>
        i.id === itemId
          ? edge === "start"
            ? ({ ...i, start: timeSec } as Item)
            : ({ ...i, end: timeSec } as Item)
          : i,
      ),
    })),
  };
}
