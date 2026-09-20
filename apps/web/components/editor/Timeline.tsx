"use client";
import * as React from "react";
import type { Item, Track, Transform } from "@lyra/timeline";
import { projectDuration } from "@lyra/timeline";
import { RenderBar, RENDER_BAR_HEIGHT } from "./RenderBar";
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
  Maximize2,
  Captions,
  Eye,
  EyeOff,
  Volume2,
  VolumeX,
  Lock,
  LockOpen,
  ClipboardCopy,
  ClipboardPaste,
  Gauge,
  Delete,
  Magnet,
  Wand2,
} from "lucide-react";
import { toast } from "sonner";
import {
  useEditorStore,
  MIN_ZOOM,
  MAX_ZOOM,
  ABSOLUTE_MIN_ZOOM,
} from "@/state/editor-store";
import { absoluteUrl } from "@/lib/config";
import { findAsset } from "@/lib/assets";
import type { EngineAsset } from "@/lib/engine-client";
import { useTimelineActions, findItemById } from "./timeline-actions";
import { filmstripStyle, useStripMeta, WaveformCanvas } from "./clip-visuals";
import { Button } from "@/components/ui/button";
import { Timecode } from "@/components/ui/timecode";
import { Tooltip } from "@/components/ui/tooltip";
import { useContextMenu, type MenuItem } from "@/components/ui/context-menu";

const TRACK_HEIGHT = 56;
const RULER_HEIGHT = 28;
/**
 * Ruler + render bar. Everything positioned against the top of the lanes must
 * use this rather than RULER_HEIGHT, or the track headers sit out of line with
 * the lanes by exactly the height of the bar.
 */
const HEADER_HEIGHT = RULER_HEIGHT + RENDER_BAR_HEIGHT;
const SNAP_PX = 8;
const MIN_DURATION = 0.1;
/** Fixed track-header rail width (DESIGN-SPEC: 44px mixer edge). */
const RAIL_WIDTH = 44;
/** Edge auto-scroll: zone width + px per frame. */
const EDGE_ZONE = 48;
const EDGE_STEP = 14;

const KIND_ICON: Record<string, React.ReactNode> = {
  video: <Film className="h-3.5 w-3.5" />,
  audio: <Music className="h-3.5 w-3.5" />,
  overlay: <Layers className="h-3.5 w-3.5" />,
};

/* -------------------------------------------------------------------------- */
/* Copy/paste clipboards (module-level, per-session)                          */
/* -------------------------------------------------------------------------- */

interface CopiedProps {
  transform?: Transform;
  blendMode?: string;
  volume?: number;
  effects: Array<{ name: string; params: Record<string, unknown> }>;
}
let copiedProps: CopiedProps | null = null;
let copiedClip: Item | null = null;

export function Timeline({ height = 320 }: { height?: number }) {
  const project = useEditorStore((s) => s.project);
  const zoom = useEditorStore((s) => s.zoom);
  const setZoom = useEditorStore((s) => s.setZoom);
  const setZoomUnclamped = useEditorStore((s) => s.setZoomUnclamped);
  // NOTE: Timeline does NOT subscribe to `playhead` — the moving line lives in
  // the isolated <PlayheadLine>, and code paths that need the current playhead
  // read it lazily via getState(). This keeps 10Hz playhead ticks from
  // re-rendering the whole track/clip tree (and, transitively, nothing here).
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const selection = useEditorStore((s) => s.selection);
  const select = useEditorStore((s) => s.select);
  const toggleSelect = useEditorStore((s) => s.toggleSelect);
  const clearSelection = useEditorStore((s) => s.clearSelection);
  const runOp = useEditorStore((s) => s.runOp);
  const runOps = useEditorStore((s) => s.runOps);
  const patchLocal = useEditorStore((s) => s.patchLocal);
  const followClaude = useEditorStore((s) => s.followClaude);
  const snapToBeats = useEditorStore((s) => s.snapToBeats);
  const setSnapToBeats = useEditorStore((s) => s.setSnapToBeats);
  const storeAssets = useEditorStore((s) => s.assets);
  const lastAgentAt = useEditorStore((s) => s.lastAgentAt);
  const agentItemIds = useEditorStore((s) => s.agentItemIds);
  const agentFeed = useEditorStore((s) => s.agentFeed);
  const focusAgentFeedRow = useEditorStore((s) => s.focusAgentFeedRow);
  const actions = useTimelineActions();
  const menu = useContextMenu();

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const lanesRef = React.useRef<HTMLDivElement>(null);
  const draggingRef = React.useRef(false);
  const snapGuideRef = React.useRef<HTMLDivElement>(null);
  const marqueeRef = React.useRef<HTMLDivElement>(null);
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

  // "Zoom to fit": px/sec that makes the whole project exactly fill the
  // visible scroll width. MIN_ZOOM (10px/s) is a fixed floor unrelated to
  // project length, so long footage (several-minute raw takes) could never
  // zoom out past it — the timeline just kept scrolling instead of fitting.
  // setZoomUnclamped bypasses that floor down to ABSOLUTE_MIN_ZOOM.
  const zoomToFit = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el || duration <= 0) return;
    const target = (el.clientWidth - 24) / (duration + 4);
    setZoomUnclamped(Math.min(MAX_ZOOM, Math.max(ABSOLUTE_MIN_ZOOM, target)));
  }, [duration, setZoomUnclamped]);

  React.useEffect(() => {
    window.addEventListener("lyra:zoom-fit", zoomToFit);
    return () => window.removeEventListener("lyra:zoom-fit", zoomToFit);
  }, [zoomToFit]);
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

  // Only follow a NEW agent action. `project` cannot be in the deps: it is a
  // fresh object after every single edit, so keeping it there re-ran this on
  // each op and yanked the view back to whatever the agent last touched —
  // which, after a per-item pass like a caption restyle, is one item near the
  // end of the video. That reads as "the timeline jumps to the end whenever I
  // do anything", because it did.
  const followedAtRef = React.useRef(0);
  React.useEffect(() => {
    if (!followClaude || agentItemIds.length === 0 || draggingRef.current) return;
    if (lastAgentAt === followedAtRef.current) return;
    followedAtRef.current = lastAgentAt;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `project` is read
    // to resolve ids but must NOT retrigger this; see the note above.
  }, [agentItemIds, followClaude, lastAgentAt, zoom]);

  // Wave 12B: beat snap targets — timeline-time beats of every placed audio
  // item whose asset carries a `beats` grid. A source beat `b` maps to
  // `b - item.trimStart + item.start`, kept only within the item's span.
  // Plus, for video items, the SPEECH boundaries — every utterance start and
  // end in the clip's transcript, mapped to timeline time. A trim that lands
  // on one keeps the sentence whole; that is what the story planner cuts on,
  // and what a human wants when tightening a beat by hand.
  const beatTargets = React.useMemo(() => {
    if (!snapToBeats || !project) return [] as number[];
    const out: number[] = [];
    for (const t of project.tracks) {
      for (const i of t.items) {
        if (!("assetId" in i)) continue;
        const asset = findAsset(storeAssets, (i as { assetId: string }).assetId);
        const trimStart = (i as { trimStart?: number }).trimStart ?? 0;
        if (i.type === "audio") {
          const grid = asset?.beats?.beats;
          if (!grid || grid.length === 0) continue;
          for (const b of grid) {
            const tl = b - trimStart + i.start;
            if (tl >= i.start - 1e-6 && tl <= i.end + 1e-6) out.push(tl);
          }
        } else if (i.type === "video") {
          for (const b of speechBoundaries(asset)) {
            const tl = b - trimStart + i.start;
            if (tl >= i.start - 1e-6 && tl <= i.end + 1e-6) out.push(tl);
          }
        }
      }
    }
    return out;
  }, [snapToBeats, project, storeAssets]);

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
      // Beat grid + speech boundaries (only when "Snap to beats" is on).
      for (const b of beatTargets) pts.push(b);
      // Markers are explicit intent (story beats, notes) — always a target.
      for (const m of project.markers) pts.push(m.time);
      return pts;
    },
    [project, beatTargets],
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

  /* ---- Pinch-to-zoom (touch) ----------------------------------------------
     Two-finger pinch on the timeline body maps to the same zoom as Ctrl+wheel.
     Tracked manually because the browser's own pinch-zoom is disabled at the
     viewport level (see app/layout.tsx). Single-pointer events fall through
     untouched, so clip drag and scrolling are unaffected. */
  const pinch = React.useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchBase = React.useRef<{ dist: number; zoom: number } | null>(null);

  const pinchDistance = () => {
    const pts = [...pinch.current.values()];
    if (pts.length < 2) return 0;
    return Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y);
  };

  const onPinchDown = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse") return;
    pinch.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current.size === 2) {
      pinchBase.current = { dist: pinchDistance(), zoom };
    }
  };

  const onPinchMove = (e: React.PointerEvent) => {
    if (!pinch.current.has(e.pointerId)) return;
    pinch.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const base = pinchBase.current;
    if (pinch.current.size < 2 || !base || base.dist === 0) return;
    const ratio = pinchDistance() / base.dist;
    setZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, base.zoom * ratio)));
  };

  const onPinchUp = (e: React.PointerEvent) => {
    pinch.current.delete(e.pointerId);
    if (pinch.current.size < 2) pinchBase.current = null;
  };

  // Ruler / empty-lane seek. Snaps the playhead to frame boundaries. (The lanes
  // rect already shifts with the scroll offset, so no scrollLeft term here.)
  const seekFromClientX = React.useCallback(
    (clientX: number) => {
      const el = lanesRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const proj = useEditorStore.getState().project;
      let t = Math.max(0, (clientX - rect.left) / zoom);
      const fps = proj?.fps ?? 30;
      t = Math.round(t * fps) / fps;
      setPlayhead(t);
    },
    [zoom, setPlayhead],
  );

  /* ---- edge auto-scroll during drags (item 7) ---- */
  const scrollDirRef = React.useRef(0);
  const edgeRafRef = React.useRef<number | null>(null);
  const edgeScroll = React.useCallback((clientX: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let dir = 0;
    if (clientX < r.left + EDGE_ZONE) dir = -1;
    else if (clientX > r.right - EDGE_ZONE) dir = 1;
    scrollDirRef.current = dir;
    if (dir !== 0 && edgeRafRef.current == null) {
      const step = () => {
        const s = scrollRef.current;
        if (!s || scrollDirRef.current === 0 || !draggingRef.current) {
          edgeRafRef.current = null;
          return;
        }
        s.scrollLeft += scrollDirRef.current * EDGE_STEP;
        edgeRafRef.current = requestAnimationFrame(step);
      };
      edgeRafRef.current = requestAnimationFrame(step);
    }
  }, []);
  const getScrollLeft = React.useCallback(
    () => scrollRef.current?.scrollLeft ?? 0,
    [],
  );

  /* ---- marquee multi-select on empty lane space (item 7) ---- */
  const marqueeState = React.useRef<{
    x0: number;
    y0: number;
    active: boolean;
    additive: boolean;
  } | null>(null);

  const onLanesPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    const isEmptySpace =
      target === lanesRef.current || target.dataset?.lane != null;
    if (!isEmptySpace) return;

    // Touch: no marquee. A drag on empty lane space has to stay available for
    // scrolling the timeline, so a finger only gets tap-to-seek. Marquee
    // multi-select remains a mouse gesture; touch users box-select via
    // tap-then-shift-equivalent (tap clips to add) instead.
    if (e.pointerType !== "mouse") {
      clearSelection();
      seekFromClientX(e.clientX);
      return;
    }

    const rect = lanesRef.current!.getBoundingClientRect();
    marqueeState.current = {
      x0: e.clientX - rect.left,
      y0: e.clientY - rect.top,
      active: false,
      additive: e.shiftKey,
    };

    const edgeScrollMarquee = (clientX: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (clientX < r.left + EDGE_ZONE) el.scrollLeft -= EDGE_STEP;
      else if (clientX > r.right - EDGE_ZONE) el.scrollLeft += EDGE_STEP;
    };

    const onMove = (ev: MouseEvent) => {
      const st = marqueeState.current;
      const lanes = lanesRef.current;
      const box = marqueeRef.current;
      if (!st || !lanes || !box) return;
      const r = lanes.getBoundingClientRect();
      const x = ev.clientX - r.left;
      const y = ev.clientY - r.top;
      if (!st.active) {
        if (Math.abs(x - st.x0) + Math.abs(y - st.y0) < 5) return;
        st.active = true;
        box.style.display = "block";
      }
      box.style.left = `${Math.min(st.x0, x)}px`;
      box.style.top = `${Math.min(st.y0, y)}px`;
      box.style.width = `${Math.abs(x - st.x0)}px`;
      box.style.height = `${Math.abs(y - st.y0)}px`;
      edgeScrollMarquee(ev.clientX);
    };

    const onUp = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      const st = marqueeState.current;
      marqueeState.current = null;
      const box = marqueeRef.current;
      if (box) box.style.display = "none";
      if (!st) return;
      if (!st.active) {
        // Plain click on empty lane space: clear selection + seek (original UX).
        clearSelection();
        seekFromClientX(ev.clientX);
        return;
      }
      const lanes = lanesRef.current;
      const proj = useEditorStore.getState().project;
      if (!lanes || !proj) return;
      const r = lanes.getBoundingClientRect();
      const x1 = ev.clientX - r.left;
      const y1 = ev.clientY - r.top;
      const t0 = Math.min(st.x0, x1) / zoom;
      const t1 = Math.max(st.x0, x1) / zoom;
      const r0 = Math.max(0, Math.floor(Math.min(st.y0, y1) / TRACK_HEIGHT));
      const r1 = Math.floor(Math.max(st.y0, y1) / TRACK_HEIGHT);
      const ordered = [...proj.tracks].sort((a, b) => a.index - b.index);
      const hitIds: string[] = [];
      ordered.forEach((t, row) => {
        if (row < r0 || row > r1) return;
        if ((t as Track & { locked?: boolean }).locked) return; // locked tracks skipped
        for (const i of t.items) {
          if (i.end > t0 && i.start < t1) hitIds.push(i.id);
        }
      });
      const cur = useEditorStore.getState().selection;
      select(st.additive ? [...new Set([...cur, ...hitIds])] : hitIds);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  /* ---- context menu builders (item 2) ---- */

  const buildClipMenu = React.useCallback(
    (item: Item, track: Track): MenuItem[] => {
      const playhead = useEditorStore.getState().playhead;
      const audible = item.type === "video" || item.type === "audio";
      const muted = audible && (item as { volume?: number }).volume === 0;
      const speed =
        (item as { timeRemap?: { speed?: number } }).timeRemap?.speed ?? 1;
      const inRange = playhead > item.start + 0.001 && playhead < item.end - 0.001;
      const trackLocked = Boolean((track as Track & { locked?: boolean }).locked);
      const lockedAll = item.locked || trackLocked;

      const items: MenuItem[] = [
        {
          label: "Split at playhead",
          icon: <Scissors />,
          hint: "S",
          disabled: !inRange || lockedAll,
          onSelect: () =>
            void runOp("splitItem", { itemId: item.id, time: playhead }).catch(
              (e) => toast.error(e instanceof Error ? e.message : "Split failed"),
            ),
        },
        {
          label: "Duplicate",
          icon: <Copy />,
          hint: "Ctrl+D",
          disabled: trackLocked,
          onSelect: () =>
            void runOp("cloneItem", { itemId: item.id }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Duplicate failed"),
            ),
        },
        { kind: "separator" },
        {
          label: "Copy clip",
          icon: <ClipboardCopy />,
          onSelect: () => {
            copiedClip = item;
            toast.message("Clip copied — right-click a lane to paste");
          },
        },
        {
          label: "Copy properties",
          icon: <ClipboardCopy />,
          onSelect: () => {
            copiedProps = {
              transform: (item as { transform?: Transform }).transform,
              blendMode: (item as { blendMode?: string }).blendMode,
              volume: (item as { volume?: number }).volume,
              effects: item.effects.map((fx) => ({
                name: fx.name,
                params: fx.params as Record<string, unknown>,
              })),
            };
            toast.message("Properties copied");
          },
        },
        {
          label: "Paste properties",
          icon: <ClipboardPaste />,
          disabled: copiedProps == null || lockedAll,
          onSelect: () => {
            const cp = copiedProps;
            if (!cp) return;
            const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
            if (cp.transform && "transform" in item) {
              ops.push({
                op: "setTransform",
                args: { itemId: item.id, transform: cp.transform },
              });
            }
            if (cp.volume != null && audible) {
              ops.push({
                op: "setVolume",
                args: { itemId: item.id, volume: cp.volume },
              });
            }
            if (cp.blendMode !== undefined && item.type !== "audio") {
              ops.push({
                op: "setBlendMode",
                args: { itemId: item.id, blendMode: cp.blendMode ?? null },
              });
            }
            if (cp.effects.length > 0) {
              ops.push({
                op: "writeEffects",
                args: { itemId: item.id, add: cp.effects },
              });
            }
            if (ops.length === 0) {
              toast.message("Nothing compatible to paste");
              return;
            }
            void runOps(ops).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Paste failed"),
            );
          },
        },
        { kind: "separator" },
      ];

      if (audible) {
        items.push({
          label: muted ? "Unmute clip" : "Mute clip",
          icon: muted ? <Volume2 /> : <VolumeX />,
          disabled: lockedAll,
          onSelect: () =>
            void runOp("setVolume", {
              itemId: item.id,
              volume: muted ? 1 : 0,
            }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Volume failed"),
            ),
        });
        for (const s of [0.5, 1, 1.5, 2]) {
          items.push({
            label: `Speed ${s}×${speed === s ? "  ·  current" : ""}`,
            icon: <Gauge />,
            disabled: lockedAll,
            onSelect: () =>
              void runOp("setTimeRemap", {
                itemId: item.id,
                timeRemap: s === 1 ? null : { speed: s, reverse: false },
              }).catch((e) =>
                toast.error(e instanceof Error ? e.message : "Speed failed"),
              ),
          });
        }
        items.push({ kind: "separator" });
      }

      // Wave 16-Q1: quick boundary transitions on the cut (visual items only).
      // Full control (all 6 kinds, in/out, duration) lives in the Inspector.
      if (item.type !== "audio") {
        const hasTrans =
          (item as { transitionIn?: unknown }).transitionIn != null ||
          (item as { transitionOut?: unknown }).transitionOut != null;
        items.push({
          label: "Crossfade out (0.5s)",
          icon: <Wand2 />,
          disabled: lockedAll,
          onSelect: () =>
            void runOp("setTransition", {
              itemId: item.id,
              edge: "out",
              transition: { kind: "crossfade", duration: 0.5 },
            }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Transition failed"),
            ),
        });
        items.push({
          label: "Fade out to black (0.5s)",
          icon: <Wand2 />,
          disabled: lockedAll,
          onSelect: () =>
            void runOp("setTransition", {
              itemId: item.id,
              edge: "out",
              transition: { kind: "fade-black", duration: 0.5 },
            }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Transition failed"),
            ),
        });
        if (hasTrans) {
          items.push({
            label: "Clear transitions",
            icon: <Wand2 />,
            disabled: lockedAll,
            onSelect: () =>
              void runOps([
                {
                  op: "setTransition",
                  args: { itemId: item.id, edge: "in", transition: null },
                },
                {
                  op: "setTransition",
                  args: { itemId: item.id, edge: "out", transition: null },
                },
              ]).catch((e) =>
                toast.error(
                  e instanceof Error ? e.message : "Transition failed",
                ),
              ),
          });
        }
        items.push({ kind: "separator" });
      }

      items.push(
        {
          label: "Detach audio",
          icon: <Music />,
          // A video's sound is only a volume number until it is a clip of its
          // own: you cannot see where the dialogue is, trim a breath off the
          // front, fade it under music, or hold it across a picture cut.
          disabled: item.type !== "video" || lockedAll,
          onSelect: () =>
            void runOp("detachAudio", { itemId: item.id })
              .then(() => toast.success("Audio split onto its own track"))
              .catch((e) =>
                toast.error(e instanceof Error ? e.message : "Detach failed"),
              ),
        },
        {
          label: "Ripple delete",
          icon: <Delete />,
          hint: "Shift+Del",
          disabled: trackLocked,
          onSelect: () => {
            select([item.id]);
            void actions.rippleDeleteSelected();
          },
        },
        {
          label: "Delete",
          icon: <Trash2 />,
          hint: "Del",
          danger: true,
          disabled: trackLocked,
          onSelect: () =>
            void runOp("deleteItems", { itemIds: [item.id] }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Delete failed"),
            ),
        },
      );
      return items;
    },
    [runOp, runOps, actions, select],
  );

  const buildLaneMenu = React.useCallback(
    (track: Track, clientX: number): MenuItem[] => {
      const t = track as Track & {
        muted?: boolean;
        hidden?: boolean;
        locked?: boolean;
      };
      const lanes = lanesRef.current;
      const rect = lanes?.getBoundingClientRect();
      const atTime = rect ? Math.max(0, (clientX - rect.left) / zoom) : 0;
      const audible = track.kind !== "overlay";
      const visual = track.kind !== "audio";

      // The hole under the cursor on this track, if there is one. A gap is
      // only closable when something actually follows it — trailing empty
      // space at the end of a track is not a gap, it is the end.
      //
      // Starts at 0, not at the first clip: the space BEFORE the first clip is
      // the most common gap of all (a timeline that opens on a beat of black)
      // and starting the cursor at the first item made it the one gap that
      // could never be selected.
      const gapAt = (() => {
        const sorted = [...track.items].sort((a, b) => a.start - b.start);
        let cursor = 0;
        for (const it of sorted) {
          if (it.start > cursor + 1e-3 && atTime >= cursor && atTime < it.start) {
            return { start: +cursor.toFixed(3), end: +it.start.toFixed(3) };
          }
          cursor = Math.max(cursor, it.end);
        }
        return null;
      })();

      const items: MenuItem[] = [
        {
          label: gapAt
            ? `Close gap (${(gapAt.end - gapAt.start).toFixed(2)}s)`
            : "Close gap",
          icon: <Magnet />,
          // Ripples every track, not just this one, so the picture, its
          // captions and its audio stay in sync rather than sliding apart.
          disabled: gapAt == null,
          onSelect: () => {
            if (!gapAt) return;
            void runOp("rippleGap", gapAt)
              .then(() =>
                toast.success(
                  `Closed ${(gapAt.end - gapAt.start).toFixed(2)}s — everything after moved up`,
                ),
              )
              .catch((e) =>
                toast.error(e instanceof Error ? e.message : "Close gap failed"),
              );
          },
        },
        { kind: "separator" },
        {
          label: "Paste clip here",
          icon: <ClipboardPaste />,
          disabled: copiedClip == null || Boolean(t.locked),
          onSelect: () => {
            const src = copiedClip;
            if (!src) return;
            const dur = src.end - src.start;
            const { id: _id, trackId: _tid, ...rest } = src as unknown as Record<
              string,
              unknown
            >;
            void runOp("addItem", {
              item: { ...rest, start: atTime, end: atTime + dur },
              trackId: track.id,
            }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Paste failed"),
            );
          },
        },
        { kind: "separator" },
        {
          label: "Add video track",
          icon: <Film />,
          onSelect: () =>
            void runOp("addTrack", { kind: "video" }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Add track failed"),
            ),
        },
        {
          label: "Add audio track",
          icon: <Music />,
          onSelect: () =>
            void runOp("addTrack", { kind: "audio" }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Add track failed"),
            ),
        },
        {
          label: "Add overlay track",
          icon: <Layers />,
          onSelect: () =>
            void runOp("addTrack", { kind: "overlay" }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Add track failed"),
            ),
        },
        { kind: "separator" },
      ];
      if (visual) {
        items.push({
          label: t.hidden ? "Show track" : "Hide track",
          icon: t.hidden ? <Eye /> : <EyeOff />,
          onSelect: () =>
            void runOp("setTrackProps", {
              trackId: track.id,
              hidden: !t.hidden,
            }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Track update failed"),
            ),
        });
      }
      if (audible) {
        items.push({
          label: t.muted ? "Unmute track" : "Mute track",
          icon: t.muted ? <Volume2 /> : <VolumeX />,
          onSelect: () =>
            void runOp("setTrackProps", {
              trackId: track.id,
              muted: !t.muted,
            }).catch((e) =>
              toast.error(e instanceof Error ? e.message : "Track update failed"),
            ),
        });
      }
      items.push({
        label: t.locked ? "Unlock track" : "Lock track",
        icon: t.locked ? <LockOpen /> : <Lock />,
        onSelect: () =>
          void runOp("setTrackProps", {
            trackId: track.id,
            locked: !t.locked,
          }).catch((e) =>
            toast.error(e instanceof Error ? e.message : "Track update failed"),
          ),
      });
      return items;
    },
    [runOp, zoom],
  );

  /* ---- alt-drag duplicate (item 7): add a copy at the drop position ---- */
  const duplicateAt = React.useCallback(
    (itemId: string, start: number, trackId: string) => {
      const proj = useEditorStore.getState().project;
      if (!proj) return;
      const src = findItemById(proj, itemId);
      if (!src) return;
      const dur = src.end - src.start;
      const { id: _id, trackId: _tid, ...rest } = src as unknown as Record<
        string,
        unknown
      >;
      void runOp("addItem", {
        item: { ...rest, start, end: start + dur },
        trackId,
      }).catch((e) =>
        toast.error(e instanceof Error ? e.message : "Duplicate failed"),
      );
    },
    [runOp],
  );

  if (!project) return null;

  return (
    <div
      className="surface-panel relative z-10 flex shrink-0 flex-col border-t border-line-1 bg-bg-1"
      style={{ height }}
    >
      {followClaude && agentFeed.length > 0 && (
        <AgentActivityFeed rows={agentFeed} onSelect={focusAgentFeedRow} />
      )}
      {/* Toolbar. Scrolls sideways rather than clipping on a narrow viewport —
          the row is wider than a phone screen (Split/Delete/Duplicate, undo/
          redo, snap, zoom controls), so without this, trailing buttons like
          Zoom-in/Zoom-to-fit are silently cut off with no way to reach them.
          The right-edge fade signals there's more to scroll to. */}
      <div
        className="hi-edge relative flex h-10 shrink-0 items-center overflow-x-auto border-b border-line-0"
        style={{
          WebkitMaskImage:
            "linear-gradient(to right, black calc(100% - 20px), transparent 100%)",
          maskImage:
            "linear-gradient(to right, black calc(100% - 20px), transparent 100%)",
        }}
      >
      <div className="flex min-w-max items-center gap-1 px-2.5">
        <Tooltip label="Split at playhead" hint="S">
          <Button size="sm" variant="ghost" onClick={() => void actions.splitAtPlayhead()}>
            <Scissors className="h-3.5 w-3.5" /> Split
          </Button>
        </Tooltip>
        <Tooltip label="Delete selected" hint="Del">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void actions.deleteSelected()}
            disabled={selection.length === 0}
          >
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </Button>
        </Tooltip>
        <Tooltip label="Duplicate selected" hint="Ctrl+D">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void actions.duplicateSelected()}
            disabled={selection.length === 0}
          >
            <Copy className="h-3.5 w-3.5" /> Duplicate
          </Button>
        </Tooltip>
        <div className="mx-1 h-4 w-px bg-line-0" />
        <Tooltip label="Undo" hint="Ctrl+Z">
          <Button size="icon" variant="ghost" onClick={() => void actions.undo()} aria-label="Undo">
            <Undo2 className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
        <Tooltip label="Redo" hint="Ctrl+Shift+Z">
          <Button size="icon" variant="ghost" onClick={() => void actions.redo()} aria-label="Redo">
            <Redo2 className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
        <div className="ml-auto flex items-center gap-1">
          <Tooltip
            label={snapToBeats ? "Snap to beats & speech: on" : "Snap to beats & speech: off"}
            hint="View"
          >
            <Button
              size="icon"
              variant="ghost"
              onClick={() => setSnapToBeats(!snapToBeats)}
              aria-label="Toggle snap to beats"
              aria-pressed={snapToBeats}
              className={snapToBeats ? "text-accent" : undefined}
            >
              {/* Magnet-with-note: magnet glyph + a tiny beat note badge. */}
              <span className="relative inline-flex">
                <Magnet className="h-3.5 w-3.5" />
                <span
                  aria-hidden
                  className={`absolute -right-1 -top-1 h-[5px] w-[5px] rounded-full ${
                    snapToBeats ? "bg-accent" : "bg-ink-2"
                  }`}
                />
              </span>
            </Button>
          </Tooltip>
          <div className="mx-1 h-4 w-px bg-line-0" />
          <Tooltip label="Zoom out" hint="−">
            <Button size="icon" variant="ghost" onClick={() => setZoom(zoom * 0.85)} aria-label="Zoom out">
              <ZoomOut className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <span className="w-14 text-center font-mono tabular-nums text-[11px] text-ink-2">
            {Math.round(zoom)}px/s
          </span>
          <Tooltip label="Zoom in" hint="+">
            <Button size="icon" variant="ghost" onClick={() => setZoom(zoom * 1.15)} aria-label="Zoom in">
              <ZoomIn className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip label="Zoom to fit" hint="Shift+1">
            <Button size="icon" variant="ghost" onClick={zoomToFit} aria-label="Zoom to fit">
              <Maximize2 className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>
      </div>

      {/* Scroll area: fixed 44px header rail + scrollable lanes */}
      <div className="flex min-h-0 flex-1">
        {/* Track header rail (item 3) — mixer edge, lifted above the lanes */}
        <div
          className="relative z-[1] shrink-0 border-r border-line-1 bg-bg-2 shadow-[2px_0_8px_-4px_#000a]"
          style={{ width: RAIL_WIDTH, paddingTop: HEADER_HEIGHT }}
        >
          {tracks.map((t) => (
            <TrackHeaderCell
              key={t.id}
              track={t}
              onMenu={(e) => menu.open(e, () => buildLaneMenu(t, e.clientX))}
            />
          ))}
        </div>

        {/* Scrollable timeline body */}
        <div
          ref={scrollRef}
          className="lyra-timeline-scroll relative min-w-0 flex-1 overflow-x-auto overflow-y-hidden"
          onWheel={onWheel}
          onPointerDownCapture={onPinchDown}
          onPointerMoveCapture={onPinchMove}
          onPointerUpCapture={onPinchUp}
          onPointerCancelCapture={onPinchUp}
        >
          <div style={{ width: contentWidth, position: "relative" }}>
            {/* Ruler */}
            <Ruler
              duration={duration}
              zoom={zoom}
              fps={project.fps}
              height={RULER_HEIGHT}
              onSeek={seekFromClientX}
              onSeekTime={(t) => useEditorStore.getState().setPlayhead(t)}
              markers={project.markers}
            />

            {/* What of this timeline the next export can reuse. */}
            <RenderBar projectId={project.id} zoom={zoom} width={contentWidth} />

            {/* Lanes */}
            <div
              ref={lanesRef}
              className="relative"
              onPointerDown={onLanesPointerDown}
            >
              {tracks.map((track, rowIndex) => (
                <TrackLane
                  key={track.id}
                  track={track}
                  rowIndex={rowIndex}
                  zoom={zoom}
                  height={TRACK_HEIGHT}
                  selection={selection}
                  onSelect={(id, additive) => toggleSelect(id, additive)}
                  snap={snap}
                  tracks={tracks}
                  highlightedIds={highlightedIds}
                  showSnapGuide={showSnapGuide}
                  onClipMenu={(e, item) =>
                    menu.open(e, () => buildClipMenu(item, track))
                  }
                  onLaneMenu={(e) =>
                    menu.open(e, () => buildLaneMenu(track, e.clientX))
                  }
                  edgeScroll={edgeScroll}
                  getScrollLeft={getScrollLeft}
                  onDragState={(active) => {
                    draggingRef.current = active;
                    if (!active) {
                      scrollDirRef.current = 0;
                      showSnapGuide(null);
                    }
                  }}
                  onMove={(itemId, start, trackId) => {
                    const cur = findItemById(project, itemId);
                    if (!cur) return;
                    const dur = cur.end - cur.start;

                    // Dragging one member of a multi-selection moves the whole
                    // selection by the same delta, keeping their spacing. Only
                    // the dragged clip changes track — carrying the others
                    // across lanes too would need a per-item target track and
                    // silently reorders the stack.
                    const sel = useEditorStore.getState().selection;
                    const others =
                      sel.includes(itemId) && sel.length > 1
                        ? sel.filter((id) => id !== itemId)
                        : [];
                    if (others.length > 0) {
                      const delta = start - cur.start;
                      const moves = others
                        .map((id) => {
                          const it = findItemById(project, id);
                          return it ? { id, start: it.start + delta } : null;
                        })
                        .filter((m): m is { id: string; start: number } =>
                          // a clip cannot be dragged off the front of the
                          // timeline, and one clamped item would shear the
                          // group apart — so the whole move is refused instead
                          m !== null && m.start >= 0,
                        );
                      if (moves.length !== others.length) {
                        toast.message("Move would push a clip before 0:00");
                        return;
                      }
                      let next = moveLocal(project, itemId, start, dur, trackId);
                      for (const m of moves) {
                        const it = findItemById(next, m.id);
                        if (it) next = moveLocal(next, m.id, m.start, it.end - it.start, it.trackId);
                      }
                      patchLocal(next);
                      void runOps([
                        { op: "moveItem", args: { itemId, start, trackId } },
                        ...moves.map((m) => ({
                          op: "moveItem",
                          args: { itemId: m.id, start: m.start },
                        })),
                      ]).catch((err) =>
                        toast.error(err instanceof Error ? err.message : "move failed"),
                      );
                      return;
                    }

                    // optimistic local
                    patchLocal(moveLocal(project, itemId, start, dur, trackId));
                    void runOp("moveItem", { itemId, start, trackId }).catch(
                      (err) =>
                        toast.error(err instanceof Error ? err.message : "move failed"),
                    );
                  }}
                  onDuplicate={duplicateAt}
                  onTrim={(itemId, edge, timeSec, alt) => {
                    const cur = findItemById(project, itemId);
                    if (!cur) return;
                    const args =
                      edge === "start"
                        ? { itemId, start: timeSec }
                        : { itemId, end: timeSec };

                    /**
                     * Magnetic trim: clips butted against the edge follow it.
                     *
                     * Without this, extending a clip just draws it OVER its
                     * neighbour — the timeline says two things occupy the same
                     * instant and the later one silently wins, which is both
                     * surprising and invisible until render.
                     *
                     * Only clips that were actually touching the edge move, so
                     * a deliberate gap stays a gap. Hold Alt to trim without
                     * disturbing anything (classic overwrite).
                     */
                    const track = tracks.find((t) => t.id === cur.trackId);
                    const BUTT = 1 / (project.fps || 30) + 1e-6;
                    const delta = edge === "end" ? timeSec - cur.end : 0;
                    const followers =
                      track && edge === "end" && Math.abs(delta) > 0.001 && !alt
                        ? [...track.items]
                            .filter(
                              (i) =>
                                i.id !== itemId &&
                                i.start >= cur.end - BUTT &&
                                !(i as { locked?: boolean }).locked,
                            )
                            .sort((a, b) => a.start - b.start)
                        : [];
                    // Only ripple a genuinely contiguous run: stop at the first
                    // real gap so clips beyond it keep their own timing.
                    const chain: typeof followers = [];
                    let edgeAt = cur.end;
                    for (const f of followers) {
                      if (f.start > edgeAt + BUTT) break;
                      chain.push(f);
                      edgeAt = Math.max(edgeAt, f.end);
                    }
                    if (chain.length > 0 && chain.some((f) => f.start + delta < 0)) {
                      chain.length = 0;
                    }

                    let next = trimLocal(project, itemId, edge, timeSec);
                    for (const f of chain) {
                      const it = findItemById(next, f.id);
                      if (it) next = moveLocal(next, f.id, f.start + delta, it.end - it.start, it.trackId);
                    }
                    patchLocal(next);
                    void runOps([
                      { op: "trimItem", args },
                      // last-first, so a clip never transiently lands on top of
                      // the neighbour it is about to vacate
                      ...[...chain]
                        .reverse()
                        .map((f) => ({
                          op: "moveItem",
                          args: { itemId: f.id, start: +(f.start + delta).toFixed(4) },
                        })),
                    ]).catch((err) =>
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

              {/* Marquee rect (imperative — display:none until active) */}
              <div
                ref={marqueeRef}
                className="pointer-events-none absolute z-40 border border-accent bg-sel"
                style={{ display: "none" }}
              />
            </div>

            {/* Snap guide (imperative — flashes on snap during a drag) */}
            <div
              ref={snapGuideRef}
              className="pointer-events-none absolute top-0 left-0 z-30 w-px bg-accent opacity-0"
              style={{
                height: HEADER_HEIGHT + tracks.length * TRACK_HEIGHT,
                transform: "translateX(0px)",
              }}
            />

            {/* Playhead (isolated — re-renders on playhead ticks only) */}
            <PlayheadLine
              zoom={zoom}
              height={HEADER_HEIGHT + tracks.length * TRACK_HEIGHT}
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
      {menu.node}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Track header rail cell (item 3)                                            */
/* -------------------------------------------------------------------------- */

function TrackHeaderCell({
  track,
  onMenu,
}: {
  track: Track;
  onMenu: (e: React.MouseEvent) => void;
}) {
  const runOp = useEditorStore((s) => s.runOp);
  const t = track as Track & {
    name?: string;
    muted?: boolean;
    hidden?: boolean;
    locked?: boolean;
  };
  const [renaming, setRenaming] = React.useState(false);
  const [draft, setDraft] = React.useState("");
  const label = t.name ?? `${track.kind} ${track.index}`;
  const visual = track.kind !== "audio";

  const setProps = (patch: Record<string, unknown>) =>
    void runOp("setTrackProps", { trackId: track.id, ...patch }).catch((e) =>
      toast.error(e instanceof Error ? e.message : "Track update failed"),
    );

  const saveRename = () => {
    setRenaming(false);
    const name = draft.trim();
    if (name !== (t.name ?? "")) setProps({ name: name || null });
  };

  return (
    <div
      className="relative flex flex-col items-center justify-center gap-1 border-b border-line-0"
      style={{ height: TRACK_HEIGHT }}
      onDoubleClick={() => {
        setDraft(t.name ?? "");
        setRenaming(true);
      }}
      onContextMenu={onMenu}
      data-track-header={track.id}
    >
      <Tooltip label={`${label} — double-click to rename`} side="right">
        <span className={t.hidden ? "text-ink-2" : "text-ink-1"}>
          {KIND_ICON[track.kind]}
        </span>
      </Tooltip>
      <div className="flex items-center gap-px">
        {visual ? (
          <RailToggle
            active={Boolean(t.hidden)}
            label={t.hidden ? "Show track" : "Hide track"}
            onClick={() => setProps({ hidden: !t.hidden })}
          >
            {t.hidden ? <EyeOff /> : <Eye />}
          </RailToggle>
        ) : (
          <RailToggle
            active={Boolean(t.muted)}
            label={t.muted ? "Unmute track" : "Mute track"}
            onClick={() => setProps({ muted: !t.muted })}
          >
            {t.muted ? <VolumeX /> : <Volume2 />}
          </RailToggle>
        )}
        <RailToggle
          active={Boolean(t.locked)}
          label={t.locked ? "Unlock track" : "Lock track"}
          onClick={() => setProps({ locked: !t.locked })}
        >
          {t.locked ? <Lock /> : <LockOpen />}
        </RailToggle>
      </div>

      {renaming && (
        <div className="absolute left-full top-1 z-50 ml-1">
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={saveRename}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") setRenaming(false);
            }}
            placeholder={`${track.kind} ${track.index}`}
            className="h-6 w-36 rounded-control border border-accent bg-bg-0 px-1.5 text-[11px] text-ink-0 outline-none"
          />
        </div>
      )}
    </div>
  );
}

function RailToggle({
  active,
  label,
  onClick,
  children,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip label={label} side="right">
      <button
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        aria-label={label}
        aria-pressed={active}
        className={`flex h-[18px] w-[18px] items-center justify-center rounded-[5px] transition-colors [&>svg]:h-3 [&>svg]:w-3 ${
          active
            ? "pill-accent"
            : "text-ink-2 hover:bg-bg-3 hover:text-ink-0"
        }`}
      >
        {children}
      </button>
    </Tooltip>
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
      className="pointer-events-none absolute top-0 left-0 z-20 w-[1.5px]"
      style={{
        height,
        background: "var(--accent)",
        boxShadow: "0 0 8px 0 color-mix(in srgb, var(--accent) 55%, transparent)",
        transform: `translateX(${playhead * zoom}px)`,
        willChange: "transform",
      }}
    >
      {/* Glow head: rounded cap with a bright accent halo that stands clear of
          clips below. */}
      <div
        className="absolute -left-[5px] -top-[1px] h-3.5 w-[11px] rounded-b-[3px] rounded-t-[2px]"
        style={{
          background: "linear-gradient(to bottom, var(--accent-strong), var(--accent))",
          boxShadow:
            "0 0 12px 2px color-mix(in srgb, var(--accent) 75%, transparent), 0 1px 0 #ffffff55 inset",
        }}
      />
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
  markers,
  onSeekTime,
}: {
  duration: number;
  zoom: number;
  fps: number;
  height: number;
  onSeek: (clientX: number) => void;
  /** Seek to an exact time — a marker pin click puts the playhead on the beat so S splits there. */
  onSeekTime?: (t: number) => void;
  markers?: import("@lyra/timeline").Marker[];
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
  // Hover timecode ghost (item 7) — shows the exact time under the cursor.
  const [hover, setHover] = React.useState<number | null>(null);
  const rootRef = React.useRef<HTMLDivElement>(null);

  const timeFromClientX = (clientX: number): number => {
    const el = rootRef.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    return Math.max(0, (clientX - r.left) / zoom);
  };

  return (
    <div
      ref={rootRef}
      className="lyra-ruler relative select-none border-b border-line-0 bg-bg-1"
      style={{ height }}
      // Pointer events so scrubbing works under a finger or stylus. Capture
      // keeps the stream alive when the finger slides off the ruler mid-drag,
      // which on touch is the common case rather than the exception.
      onPointerDown={(e) => {
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        onSeek(e.clientX);
      }}
      onPointerMove={(e) => {
        if (dragging.current) onSeek(e.clientX);
        // Hover readout is a mouse affordance; a finger "hovering" is just noise.
        if (e.pointerType === "mouse") setHover(timeFromClientX(e.clientX));
      }}
      onPointerUp={(e) => {
        dragging.current = false;
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          /* already released */
        }
      }}
      onPointerCancel={() => {
        dragging.current = false;
        setHover(null);
      }}
      onPointerLeave={() => setHover(null)}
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
      {hover != null && (
        <div
          className="pointer-events-none absolute top-0 z-10 h-full w-px bg-line-1"
          style={{ left: hover * zoom }}
        >
          <Timecode
            seconds={Math.round(hover * fps) / fps}
            fps={fps}
            className="absolute left-1.5 top-0.5 rounded-control bg-bg-3 px-1 text-[11px] text-ink-1"
          />
        </div>
      )}
      {(markers ?? []).map((m) => (
        <div
          key={m.id}
          title={m.label || m.id}
          // The ruler's own onPointerDown seeks the playhead and captures the
          // pointer stream (see above) — a pin sitting inside that stream would
          // scrub on every click. stopPropagation keeps pin clicks from ever
          // reaching the ruler's handler; preventDefault stops the browser
          // treating this as a drag-select/text-select gesture.
          onPointerDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
          onClick={() => onSeekTime?.(m.time)}
          className="absolute top-0 z-20 flex -translate-x-1/2 cursor-pointer flex-col items-center"
          style={{ left: m.time * zoom }}
        >
          <div
            className="h-0 w-0 border-x-[5px] border-t-[7px] border-x-transparent"
            style={{ borderTopColor: m.color || "var(--accent)" }}
          />
          {m.label && (
            <div className="absolute top-[7px] whitespace-nowrap rounded-control bg-bg-3 px-1 text-[10px] text-ink-1 shadow-sm">
              {m.label}
            </div>
          )}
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
  rowIndex,
  zoom,
  height,
  selection,
  onSelect,
  snap,
  tracks,
  onMove,
  onTrim,
  onDuplicate,
  highlightedIds,
  showSnapGuide,
  onDragState,
  onClipMenu,
  onLaneMenu,
  edgeScroll,
  getScrollLeft,
}: {
  track: Track;
  rowIndex: number;
  zoom: number;
  height: number;
  selection: string[];
  onSelect: (id: string, additive: boolean) => void;
  snap: (t: number, excludeId?: string) => number;
  tracks: Track[];
  onMove: (itemId: string, start: number, trackId: string) => void;
  onTrim: (itemId: string, edge: "start" | "end", timeSec: number, alt: boolean) => void;
  onDuplicate: (itemId: string, start: number, trackId: string) => void;
  highlightedIds: Set<string>;
  showSnapGuide: (timeSec: number | null) => void;
  onDragState: (active: boolean) => void;
  onClipMenu: (e: React.MouseEvent, item: Item) => void;
  onLaneMenu: (e: React.MouseEvent) => void;
  edgeScroll: (clientX: number) => void;
  getScrollLeft: () => number;
}) {
  const t = track as Track & { hidden?: boolean; locked?: boolean };
  return (
    <div
      className={`relative border-b border-line-0 ${
        rowIndex % 2 === 1 ? "bg-[#ffffff05]" : ""
      } ${t.hidden ? "opacity-40" : ""}`}
      style={{ height }}
      data-track-id={track.id}
      data-lane
      onContextMenu={(e) => {
        if (e.target === e.currentTarget) onLaneMenu(e);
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
          trackLocked={Boolean(t.locked)}
          highlighted={highlightedIds.has(item.id)}
          onDragState={onDragState}
          showSnapGuide={showSnapGuide}
          onMove={onMove}
          onTrim={onTrim}
          onDuplicate={onDuplicate}
          onMenu={onClipMenu}
          edgeScroll={edgeScroll}
          getScrollLeft={getScrollLeft}
        />
      ))}
    </div>
  );
}

function clipColor(type: Item["type"], selected: boolean): string {
  // Capsule bodies stay neutral-raised (media/waveform carries the identity);
  // the per-kind identity now lives in a thin colored spine (KIND_SPINE) + a
  // soft inner gradient (.clip-cushion). Text/caption read as ink chips.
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

/**
 * Per-kind spine color — a thin left-edge rail giving each clip a quiet identity
 * without flooding the body (Palmier-style soft capsules). Neutral-cool for
 * media, warmer semantics for text/caption/graphic. Uses CSS var references so
 * it tracks the token palette. AI-violet stays reserved for agent surfaces.
 */
const KIND_SPINE: Record<string, string> = {
  video: "#5BA8E0", // info-blue
  image: "#7CC7C0", // teal
  audio: "var(--accent)", // phosphor (matches waveform)
  text: "#E6B450", // amber
  caption: "#E6B450",
  shape: "#C08BE0", // soft magenta
  motionGraphic: "#8FA0B8", // neutral steel
};

type DragMode =
  | {
      kind: "move";
      startX: number;
      startY: number;
      origStart: number;
      startScroll: number;
      /** Alt held at drag start → duplicate on drop instead of move. */
      dup: boolean;
    }
  | { kind: "trim-start"; startX: number; origStart: number; startScroll: number }
  | { kind: "trim-end"; startX: number; origEnd: number; startScroll: number };

function ClipView({
  item,
  zoom,
  height,
  selected,
  onSelect,
  snap,
  tracks,
  trackLocked,
  onMove,
  onTrim,
  onDuplicate,
  highlighted,
  onDragState,
  showSnapGuide,
  onMenu,
  edgeScroll,
  getScrollLeft,
}: {
  item: Item;
  zoom: number;
  height: number;
  selected: boolean;
  onSelect: (id: string, additive: boolean) => void;
  snap: (t: number, excludeId?: string) => number;
  tracks: Track[];
  trackLocked: boolean;
  highlighted: boolean;
  onDragState: (active: boolean) => void;
  showSnapGuide: (timeSec: number | null) => void;
  onMove: (itemId: string, start: number, trackId: string) => void;
  onTrim: (itemId: string, edge: "start" | "end", timeSec: number, alt: boolean) => void;
  onDuplicate: (itemId: string, start: number, trackId: string) => void;
  onMenu: (e: React.MouseEvent, item: Item) => void;
  edgeScroll: (clientX: number) => void;
  getScrollLeft: () => number;
}) {
  const drag = React.useRef<DragMode | null>(null);
  const [preview, setPreview] = React.useState<{
    start: number;
    end: number;
    dy: number;
  } | null>(null);

  const locked = item.locked || trackLocked;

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
    if (e.button === 2) return; // right-click → context menu path
    e.stopPropagation();
    // Pressing on a clip that is ALREADY part of a multi-selection must not
    // collapse that selection — otherwise dragging any member of a selection
    // silently reduces it to one clip and a bulk move is impossible to even
    // begin. Re-selecting is deferred to pointer-up, where a click that turned
    // out not to be a drag still behaves like a plain click.
    if (!selected || e.shiftKey) onSelect(item.id, e.shiftKey);
    if (locked) return;
    // Grab the other selected clips' DOM nodes once, at drag start, so the
    // whole group can be offset live on every pointermove.
    const sel = useEditorStore.getState().selection;
    groupEls.current =
      sel.includes(item.id) && sel.length > 1
        ? (sel
            .filter((id) => id !== item.id)
            .map((id) =>
              document.querySelector<HTMLElement>(`[data-clip-id="${CSS.escape(id)}"]`),
            )
            .filter(Boolean) as HTMLElement[])
        : [];
    drag.current = {
      kind: "move",
      startX: e.clientX,
      startY: e.clientY,
      origStart: item.start,
      startScroll: getScrollLeft(),
      dup: e.altKey,
    };
    onDragState(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerDownEdge =
    (edge: "start" | "end") => (e: React.PointerEvent) => {
      if (e.button === 2) return;
      e.stopPropagation();
      onSelect(item.id, false);
      if (locked) return;
      drag.current =
        edge === "start"
          ? {
              kind: "trim-start",
              startX: e.clientX,
              origStart: item.start,
              startScroll: getScrollLeft(),
            }
          : {
              kind: "trim-end",
              startX: e.clientX,
              origEnd: item.end,
              startScroll: getScrollLeft(),
            };
      onDragState(true);
      e.currentTarget.setPointerCapture(e.pointerId);
    };

  const altTrim = React.useRef(false);
  /** The other selected clips' nodes, offset live while this one is dragged. */
  const groupEls = React.useRef<HTMLElement[]>([]);
  const clearGroupPreview = () => {
    for (const el of groupEls.current) {
      el.style.transform = "";
      el.style.zIndex = "";
    }
    groupEls.current = [];
  };

  const SNAP_EPS = 0.0005;
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    // Include the scroll delta so edge auto-scroll keeps the clip under the
    // pointer instead of drifting.
    const dxSec =
      (e.clientX - d.startX + (getScrollLeft() - d.startScroll)) / zoom;
    edgeScroll(e.clientX);
    if (d.kind === "move") {
      const rawStart = Math.max(0, d.origStart + dxSec);
      const newStart = snap(rawStart, item.id);
      const dur = item.end - item.start;
      const dy = e.clientY - d.startY;
      showSnapGuide(Math.abs(newStart - rawStart) > SNAP_EPS ? newStart : null);
      setPreview({ start: newStart, end: newStart + dur, dy });
      // Drag the rest of the selection WITH the cursor. Done imperatively on
      // the sibling nodes rather than through state: the whole point is that
      // the group shows where it is going while the mouse is still down, and
      // re-rendering every selected clip on every pointermove would not keep up.
      const gdx = (newStart - d.origStart) * zoom;
      for (const el of groupEls.current) {
        el.style.transform = `translateX(${gdx}px)${dy ? ` translateY(${dy}px)` : ""}`;
        el.style.zIndex = "29";
      }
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
    // Drop the live group offset before committing: the real positions arrive
    // from the store, and a leftover inline transform would double the move.
    clearGroupPreview();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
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
      const targetLocked = Boolean(
        (targetTrack as Track & { locked?: boolean }).locked,
      );
      const moved =
        Math.abs(p.start - d.origStart) > 0.001 ||
        targetTrack.id !== item.trackId;
      // A press that never became a drag is just a click: now that the drag is
      // resolved, collapse a multi-selection down to this clip, which is what
      // pointer-down deliberately did not do.
      if (!moved) {
        if (!e.shiftKey) onSelect(item.id, false);
        return;
      }
      if (targetLocked && targetTrack.id !== item.trackId) {
        toast.message("Target track is locked");
        return;
      }
      if (d.dup) onDuplicate(item.id, p.start, targetTrack.id);
      else onMove(item.id, p.start, targetTrack.id);
    } else if (d.kind === "trim-start") {
      if (Math.abs(p.start - item.start) > 0.001)
        onTrim(item.id, "start", p.start, altTrim.current);
    } else if (d.kind === "trim-end") {
      if (Math.abs(p.end - item.end) > 0.001) onTrim(item.id, "end", p.end, altTrim.current);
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

  // Hook must run unconditionally, so resolve the strip URL before branching.
  const stripUrl =
    item.type === "video" && asset?.stripUrl
      ? absoluteUrl(asset.stripUrl)
      : undefined;
  const stripMeta = useStripMeta(stripUrl);

  let mediaBg: React.CSSProperties | undefined;
  if (stripUrl) {
    mediaBg = filmstripStyle(
      stripUrl,
      asset?.duration,
      trimStart,
      zoom,
      stripMeta,
      height,
    );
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

  // Wave 12B beat ticks: asset beat grid → item-local pixel positions, only
  // within the visible trimmed window. Density capped (skip ticks closer than
  // ~5px) so zoomed-out clips stay hairline-clean, never a solid block.
  const beatTickXs = React.useMemo(() => {
    if (item.type !== "audio") return [] as number[];
    const grid = asset?.beats?.beats;
    if (!grid || grid.length === 0) return [] as number[];
    const minGapPx = 5;
    const xs: number[] = [];
    let lastX = -Infinity;
    for (const b of grid) {
      if (b < trimStart - 1e-6 || b > trimEnd + 1e-6) continue;
      const x = (b - trimStart) * zoom;
      if (x < 0 || x > dispWidth) continue;
      if (x - lastX < minGapPx) continue;
      xs.push(x);
      lastX = x;
    }
    return xs;
  }, [item.type, asset?.beats, trimStart, trimEnd, zoom, dispWidth]);

  // Speech boundaries (utterance starts/ends) inside the trimmed window, as
  // item-local pixels — the points a trim or split should land on.
  const speechTickXs = React.useMemo(() => {
    if (item.type !== "video") return [] as number[];
    const minGapPx = 4;
    const xs: number[] = [];
    let lastX = -Infinity;
    for (const b of speechBoundaries(asset)) {
      if (b < trimStart - 1e-6 || b > trimEnd + 1e-6) continue;
      const x = (b - trimStart) * zoom;
      if (x < 1 || x > dispWidth - 1) continue;
      if (x - lastX < minGapPx) continue;
      xs.push(x);
      lastX = x;
    }
    return xs;
  }, [item.type, asset, trimStart, trimEnd, zoom, dispWidth]);

  // The story beat this clip IS, when a build placed it: the beat marker
  // sitting at its start. Worn as a badge so the cut reads without the ruler.
  const beatMarker = useEditorStore((s) =>
    item.type === "video" || item.type === "image"
      ? s.project?.markers.find(
          (m) => m.id.startsWith("beat_") && Math.abs(m.time - item.start) < 0.05,
        )
      : undefined,
  );
  const beatRole = beatMarker?.label.split(" · ")[0];

  // Unique keyframe times (item-local seconds) for the diamond markers.
  const kfTimes = React.useMemo(() => {
    if (item.keyframes.length === 0) return [] as number[];
    return [...new Set(item.keyframes.map((k) => Math.round(k.time * 1000)))]
      .sort((a, b) => a - b)
      .map((ms) => ms / 1000);
  }, [item.keyframes]);

  return (
    <div
      data-clip-type={item.type}
      className={`lyra-clip absolute top-1 flex flex-col overflow-hidden rounded-clip border text-[11px] ${clipColor(
        item.type,
        selected,
      )} ${locked ? "opacity-60" : "cursor-grab active:cursor-grabbing"} ${
        glow && !highlighted ? "lyra-flash" : ""
      }`}
      style={{
        left: dispLeft,
        width: dispWidth,
        height: height - 8,
        transform: preview?.dy ? `translateY(${preview.dy}px)` : undefined,
        zIndex: preview ? 30 : 10,
        boxShadow: highlighted
          ? "inset 0 0 0 1.5px var(--ai), 0 0 0 1px var(--ai-soft), 0 2px 10px #a78bfa33"
          : "0 1px 0 var(--hi-edge) inset, 0 1px 2px #0005",
        transition: highlighted ? "box-shadow 220ms cubic-bezier(.2,.8,.2,1)" : undefined,
        // Drag-to-move is a horizontal gesture on this element; without this the
        // browser's native touch-scroll of the timeline competes with it, so a
        // finger-drag on mobile often does nothing (or scrolls instead of moving
        // the clip).
        touchAction: "none",
      }}
      data-clip-id={item.id}
      onPointerDown={onPointerDownBody}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      // A cancelled gesture (escape, a lost capture, the pointer leaving the
      // window) must not strand the group under an inline transform showing a
      // move that never happened.
      onPointerCancel={() => {
        drag.current = null;
        clearGroupPreview();
        setPreview(null);
        onDragState(false);
      }}
      onContextMenu={(e) => {
        onSelect(item.id, false);
        onMenu(e, item);
      }}
      title={`${item.type} ${item.id}${locked ? " (locked)" : " — Alt-drag duplicates"}`}
    >
      {/* Per-kind colored spine (thin left rail) — quiet identity marker. */}
      <div
        className="pointer-events-none absolute inset-y-0 left-0 z-[5] w-[3px]"
        style={{
          background: KIND_SPINE[item.type] ?? "var(--ink-2)",
          boxShadow: `0 0 6px ${KIND_SPINE[item.type] ?? "transparent"}55`,
        }}
      />
      {/* Soft inner top-highlight + bottom vignette so the capsule reads raised. */}
      <div className="clip-cushion pointer-events-none absolute inset-0 z-[6]" />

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

      {/* Beat ticks (Wave 12B): subtle hairlines at the asset's beat grid,
          mapped to item-local pixels. Capped density when zoomed out. */}
      {item.type === "audio" && beatTickXs.length > 0 && (
        <div className="pointer-events-none absolute inset-y-0 left-0 right-0">
          {beatTickXs.map((x, idx) => (
            <div
              key={idx}
              className="absolute top-0 bottom-0 w-px"
              style={{ left: x, background: "var(--accent-dim)", opacity: 0.7 }}
            />
          ))}
        </div>
      )}

      {/* Speech boundary ticks (video): where sentences start and end. */}
      {speechTickXs.length > 0 && (
        <div className="pointer-events-none absolute inset-y-0 left-0 right-0">
          {speechTickXs.map((x, idx) => (
            <div
              key={idx}
              className="absolute bottom-0 top-0 w-px"
              style={{ left: x, background: "var(--warn)", opacity: 0.45 }}
            />
          ))}
        </div>
      )}

      {/* Trim handles. The visual bar stays thin (w-1.5, desktop-familiar), but
          the actual pointer-hit target is padded out to touch-friendly width
          via the wrapper's `w-6` + centered bar, and touch-action:none stops
          the timeline's native touch-scroll from stealing the drag. The grip
          mark (three dots) is always visible, not hover-only — hover doesn't
          exist on touch, so a hover-only affordance is invisible there. */}
      {/* The GRAB area stays 24px wide because a 6px target is miserable to
          hit, but the visible grip is pinned flush to the clip edge — centring
          it in the hit box drew the handle ~9px INSIDE the clip, so the mark
          you aim at was not the edge you were moving. */}
      <div
        className="lyra-trim-handle group absolute left-0 top-0 z-10 flex h-full w-6 cursor-ew-resize items-center justify-start"
        style={{ touchAction: "none" }}
        onPointerDown={onPointerDownEdge("start")}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      >
        <div className="pointer-events-none h-full w-1.5 bg-black/20 group-hover:bg-black/40 group-active:bg-accent/50" />
        <div className="pointer-events-none absolute left-[1.5px] flex flex-col gap-[3px]">
          <span className="h-[3px] w-[3px] rounded-full bg-white/70" />
          <span className="h-[3px] w-[3px] rounded-full bg-white/70" />
          <span className="h-[3px] w-[3px] rounded-full bg-white/70" />
        </div>
      </div>
      <div
        className="lyra-trim-handle group absolute right-0 top-0 z-10 flex h-full w-6 cursor-ew-resize items-center justify-end"
        style={{ touchAction: "none" }}
        onPointerDown={onPointerDownEdge("end")}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      >
        <div className="pointer-events-none h-full w-1.5 bg-black/20 group-hover:bg-black/40 group-active:bg-accent/50" />
        <div className="pointer-events-none absolute right-[1.5px] flex flex-col gap-[3px]">
          <span className="h-[3px] w-[3px] rounded-full bg-white/70" />
          <span className="h-[3px] w-[3px] rounded-full bg-white/70" />
          <span className="h-[3px] w-[3px] rounded-full bg-white/70" />
        </div>
      </div>

      <div className="lyra-clip-label relative z-10 flex min-w-0 items-center gap-1 truncate py-1 pl-2.5 pr-2 font-medium [text-shadow:0_1px_2px_rgba(0,0,0,0.9)]">
        {item.type === "caption" && (
          <Captions className="h-3 w-3 shrink-0" aria-label="Captions" />
        )}
        {locked && <Lock className="h-3 w-3 shrink-0 text-ink-2" aria-label="Locked" />}
        {beatRole && (
          <span
            className="shrink-0 rounded-[4px] px-1 font-mono text-[9px] font-bold uppercase leading-[14px] tracking-wide"
            style={{
              background: `${beatMarker?.color ?? "var(--ink-2)"}33`,
              color: beatMarker?.color ?? "var(--ink-1)",
              boxShadow: `inset 0 0 0 1px ${beatMarker?.color ?? "var(--ink-2)"}66`,
            }}
            title={beatMarker?.label}
          >
            {beatRole}
          </span>
        )}
        {asset?.generation && (
          <span
            className="shrink-0 text-[11px] leading-none text-white"
            title={`Generated ✦ ${asset.generation.provider}: "${asset.generation.prompt}"`}
            aria-label="Generated clip"
          >
            ✦
          </span>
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
    <div className="absolute bottom-3 left-16 z-50 w-72 overflow-hidden rounded-card border border-ai/20 bg-bg-1 shadow-float backdrop-blur">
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
      y: HEADER_HEIGHT + trackIndex * TRACK_HEIGHT + TRACK_HEIGHT / 2,
    });
  }
  if (points.length === 0) return null;
  return {
    x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
    y: points.reduce((sum, p) => sum + p.y, 0) / points.length,
  };
}

/**
 * Utterance starts and ends from an asset's transcript (asset time, sorted,
 * deduped). Empty when the asset has no transcript yet.
 */
function speechBoundaries(asset: EngineAsset | undefined): number[] {
  const t = asset?.transcript as { utterances?: Array<{ start: number; end: number }> } | undefined;
  if (!t || !Array.isArray(t.utterances)) return [];
  const out = new Set<number>();
  for (const u of t.utterances) {
    out.add(Math.round(u.start * 1000) / 1000);
    out.add(Math.round(u.end * 1000) / 1000);
  }
  return [...out].sort((a, b) => a - b);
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
  const delta = start - item.start;
  const moved = {
    ...item,
    start,
    end: start + dur,
    trackId,
    // Caption words hold ABSOLUTE timeline seconds. Leaving them behind here
    // renders the caption EMPTY for the frames between this optimistic patch
    // and the server response — the same failure the server-side moveItem had.
    ...(item.type === "caption" && delta !== 0
      ? {
          words: (item as unknown as { words: Array<{ start: number; end: number }> }).words.map(
            (w) => ({ ...w, start: w.start + delta, end: w.end + delta }),
          ),
        }
      : {}),
  } as Item;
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
