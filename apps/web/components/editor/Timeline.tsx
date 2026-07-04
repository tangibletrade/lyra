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
import { formatTimecode } from "@/lib/format";
import { absoluteUrl } from "@/lib/config";
import { findAsset } from "@/lib/assets";
import { useTimelineActions, findItemById } from "./timeline-actions";
import { filmstripStyle, WaveformCanvas } from "./clip-visuals";
import { Button } from "@/components/ui/button";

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
  const playhead = useEditorStore((s) => s.playhead);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const selection = useEditorStore((s) => s.selection);
  const toggleSelect = useEditorStore((s) => s.toggleSelect);
  const clearSelection = useEditorStore((s) => s.clearSelection);
  const runOp = useEditorStore((s) => s.runOp);
  const patchLocal = useEditorStore((s) => s.patchLocal);
  const actions = useTimelineActions();

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const lanesRef = React.useRef<HTMLDivElement>(null);

  const tracks = React.useMemo(
    () => (project ? [...project.tracks].sort((a, b) => a.index - b.index) : []),
    [project],
  );
  const duration = project ? projectDuration(project) : 0;
  const contentWidth = Math.max(600, (duration + 4) * zoom);

  // All snap targets (clip edges + playhead) for the currently-dragged item.
  const snapTargets = React.useCallback(
    (excludeId?: string): number[] => {
      const pts: number[] = [0, playhead];
      if (!project) return pts;
      for (const t of project.tracks) {
        for (const i of t.items) {
          if (i.id === excludeId) continue;
          pts.push(i.start, i.end);
        }
      }
      return pts;
    },
    [project, playhead],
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
    <div className="flex h-[320px] shrink-0 flex-col border-t border-zinc-800 bg-zinc-900">
      {/* Toolbar */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-zinc-800 px-2">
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
        <div className="mx-1 h-4 w-px bg-zinc-800" />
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
          <span className="w-14 text-center font-mono text-[11px] text-zinc-500">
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
          className="w-28 shrink-0 border-r border-zinc-800 bg-zinc-900"
          style={{ paddingTop: RULER_HEIGHT }}
        >
          {tracks.map((t) => (
            <div
              key={t.id}
              className="flex items-center gap-1.5 border-b border-zinc-800/60 px-2 text-[11px] text-zinc-400"
              style={{ height: TRACK_HEIGHT }}
            >
              {KIND_ICON[t.kind]}
              <span className="capitalize">{t.kind}</span>
              <span className="ml-auto text-zinc-600">{t.index}</span>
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
                <div className="flex h-40 items-center justify-center text-sm text-zinc-600">
                  Drop media here or ask Claude
                </div>
              )}
            </div>

            {/* Playhead */}
            <div
              className="pointer-events-none absolute top-0 z-20 w-px bg-violet-500"
              style={{
                left: playhead * zoom,
                height: RULER_HEIGHT + tracks.length * TRACK_HEIGHT,
              }}
            >
              <div className="absolute -left-1.5 -top-0 h-3 w-3 rotate-45 bg-violet-500" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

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
      className="relative select-none border-b border-zinc-800 bg-zinc-900"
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
          <div className="h-2 w-px bg-zinc-700" />
          <span className="absolute bottom-0.5 left-1 font-mono text-[10px] text-zinc-500">
            {formatTimecode(t, fps)}
          </span>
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
}) {
  return (
    <div
      className="relative border-b border-zinc-800/60"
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
          onMove={onMove}
          onTrim={onTrim}
        />
      ))}
    </div>
  );
}

function clipColor(type: Item["type"], selected: boolean): string {
  const base: Record<string, string> = {
    video: "bg-sky-600/80 border-sky-400",
    audio: "bg-emerald-600/80 border-emerald-400",
    image: "bg-indigo-600/80 border-indigo-400",
    text: "bg-amber-600/80 border-amber-400",
    shape: "bg-pink-600/80 border-pink-400",
    caption: "bg-fuchsia-600/80 border-fuchsia-400",
    motionGraphic: "bg-violet-600/80 border-violet-400",
  };
  const ring = selected ? "ring-2 ring-white" : "";
  return `${base[type] ?? "bg-zinc-600 border-zinc-400"} ${ring}`;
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
}: {
  item: Item;
  zoom: number;
  height: number;
  selected: boolean;
  onSelect: (id: string, additive: boolean) => void;
  snap: (t: number, excludeId?: string) => number;
  tracks: Track[];
  onMove: (itemId: string, start: number, trackId: string) => void;
  onTrim: (itemId: string, edge: "start" | "end", timeSec: number) => void;
}) {
  const drag = React.useRef<DragMode | null>(null);
  const [preview, setPreview] = React.useState<{
    start: number;
    end: number;
    dy: number;
  } | null>(null);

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
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dxSec = (e.clientX - d.startX) / zoom;
    if (d.kind === "move") {
      let newStart = Math.max(0, d.origStart + dxSec);
      newStart = snap(newStart, item.id);
      const dur = item.end - item.start;
      const dy = e.clientY - d.startY;
      setPreview({ start: newStart, end: newStart + dur, dy });
    } else if (d.kind === "trim-start") {
      let s = snap(d.origStart + dxSec, item.id);
      s = Math.min(s, item.end - MIN_DURATION);
      s = Math.max(0, s);
      setPreview({ start: s, end: item.end, dy: 0 });
    } else if (d.kind === "trim-end") {
      let en = snap(d.origEnd + dxSec, item.id);
      en = Math.max(en, item.start + MIN_DURATION);
      setPreview({ start: item.start, end: en, dy: 0 });
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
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
      className={`absolute top-1 flex flex-col overflow-hidden rounded-md border text-[11px] text-white ${clipColor(
        item.type,
        selected,
      )} ${item.locked ? "opacity-60" : "cursor-grab active:cursor-grabbing"}`}
      style={{
        left: dispLeft,
        width: dispWidth,
        height: height - 8,
        transform: preview?.dy ? `translateY(${preview.dy}px)` : undefined,
        zIndex: preview ? 30 : 10,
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
              className="absolute bottom-[3px] h-[7px] w-[7px] rotate-45 rounded-[1px] border border-violet-300 bg-white"
              style={{ left: t * zoom - 3.5 }}
            />
          ))}
        </div>
      )}
    </div>
  );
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
