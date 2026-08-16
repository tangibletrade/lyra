"use client";
import * as React from "react";
import { Player, type PlayerRef } from "@remotion/player";
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Maximize,
  ArrowUp,
  ArrowDown,
  Square,
  Circle,
  X,
  Wand2,
} from "lucide-react";
import { toast } from "sonner";
import { TimelineComposition } from "@lyra/compositions";
import { projectDuration, type Item, type Project, type Track } from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { buildAssetMap } from "@/lib/assets";
import { findItemById } from "./timeline-actions";
import { patchLocalItem, setPath } from "./Inspector";
import { useDebouncedOp } from "./useDebouncedOp";
import { Button } from "@/components/ui/button";
import { Timecode } from "@/components/ui/timecode";
import { useContextMenu, type MenuItem } from "@/components/ui/context-menu";
import {
  PlatformPreview,
  PREVIEW_MODES,
} from "@/components/preview-overlays/PlatformPreview";
import type { PlatformId } from "@/components/preview-overlays/platforms";
import { ScopesPanel } from "@/components/scopes/ScopesPanel";

/**
 * Center preview. Renders TimelineComposition via @remotion/player. Keeps
 * durationInFrames in sync with project duration (min 1s), syncs the playhead
 * from the player at ~10Hz via the 'frameupdate' event, and exposes transport
 * controls. Space toggles play/pause via the global 'lyra:toggle-play' event.
 *
 * QoL: aspect-correct letterboxing (explicit fit math via ResizeObserver, so
 * the canvas never overflows in either axis), a zoom control (Fit/50%/100%
 * with scrollable canvas when zoomed), frame-snapped playhead display, and a
 * current-frame readout.
 */
type ZoomMode = "fit" | 0.5 | 1;

export function PreviewPanel() {
  const project = useEditorStore((s) => s.project);
  const assets = useEditorStore((s) => s.assets);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const playhead = useEditorStore((s) => s.playhead);
  const scopesOpen = useEditorStore((s) => s.scopesOpen);
  const setScopesOpen = useEditorStore((s) => s.setScopesOpen);

  const playerRef = React.useRef<PlayerRef | null>(null);
  // Tracks the same instance as playerRef, but as state so the sync effect
  // below can depend on "the player actually exists" rather than assuming
  // playerRef.current is already attached the moment that effect first runs.
  // A plain ref mutation doesn't retrigger effects, so if the ref attached a
  // tick later than expected, the old code would silently never attach the
  // frameupdate listener at all — the picture plays (Remotion drives that
  // internally) but the timecode/playhead line never move, matching exactly
  // what "timer's frozen but video's fine" looks like.
  const [playerEl, setPlayerEl] = React.useState<PlayerRef | null>(null);
  const setPlayerRefs = React.useCallback((el: PlayerRef | null) => {
    playerRef.current = el;
    setPlayerEl(el);
  }, []);
  const [playing, setPlaying] = React.useState(false);
  const lastSync = React.useRef(0);

  // ---- letterbox fit ----
  const containerRef = React.useRef<HTMLDivElement>(null);
  const [box, setBox] = React.useState({ w: 0, h: 0 });
  const [zoomMode, setZoomMode] = React.useState<ZoomMode>("fit");

  // Platform preview mode + safe-zone toggle (Wave 8 Agent G).
  const [platform, setPlatform] = React.useState<PlatformId>("none");
  const [showSafeZones, setShowSafeZones] = React.useState(false);

  React.useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r) setBox({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fps = project?.fps ?? 30;
  const durationSec = project ? Math.max(1, projectDuration(project)) : 1;
  const durationInFrames = Math.max(1, Math.round(durationSec * fps));

  const assetMap = React.useMemo(() => buildAssetMap(assets), [assets]);
  const inputProps = React.useMemo(
    () => ({ project, assets: assetMap }),
    [project, assetMap],
  );

  // Sync playhead frame → store at ~10Hz. Depends on `playerEl` (state, set
  // by setPlayerRefs) rather than reading playerRef.current directly, so this
  // re-attaches whenever the actual player instance changes instead of
  // assuming it's already there the first time this effect runs.
  React.useEffect(() => {
    const p = playerEl;
    if (!p) return;
    const onFrame = (e: { detail: { frame: number } }) => {
      const now = Date.now();
      if (now - lastSync.current < 100) return;
      lastSync.current = now;
      setPlayhead(e.detail.frame / fps);
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    p.addEventListener("frameupdate", onFrame);
    p.addEventListener("play", onPlay);
    p.addEventListener("pause", onPause);
    return () => {
      p.removeEventListener("frameupdate", onFrame);
      p.removeEventListener("play", onPlay);
      p.removeEventListener("pause", onPause);
    };
  }, [playerEl, fps, setPlayhead]);

  // Space bar toggles play/pause (dispatched by the keyboard hook).
  React.useEffect(() => {
    const onToggle = () => {
      const p = playerRef.current;
      if (!p) return;
      if (p.isPlaying()) p.pause();
      else p.play();
    };
    window.addEventListener("lyra:toggle-play", onToggle as EventListener);
    return () =>
      window.removeEventListener("lyra:toggle-play", onToggle as EventListener);
  }, []);

  // Play a bounded window then auto-pause (transcript "play in context").
  // detail: { start: seconds, end: seconds }. Used by TranscriptPanel's filler
  // preview to audition a hit with ~1s pre-roll.
  React.useEffect(() => {
    let stopTimer: ReturnType<typeof setTimeout> | null = null;
    const onPlayRange = (e: Event) => {
      const p = playerRef.current;
      if (!p) return;
      const { start, end } = (e as CustomEvent<{ start: number; end: number }>)
        .detail;
      const startFrame = Math.max(0, Math.round(start * fps));
      p.seekTo(Math.min(startFrame, durationInFrames - 1));
      setPlayhead(start);
      p.play();
      if (stopTimer) clearTimeout(stopTimer);
      const ms = Math.max(200, (end - start) * 1000);
      stopTimer = setTimeout(() => {
        const pp = playerRef.current;
        if (pp?.isPlaying()) pp.pause();
      }, ms);
    };
    window.addEventListener("lyra:play-range", onPlayRange as EventListener);
    return () => {
      if (stopTimer) clearTimeout(stopTimer);
      window.removeEventListener(
        "lyra:play-range",
        onPlayRange as EventListener,
      );
    };
  }, [fps, durationInFrames, setPlayhead]);

  // J/K/L shuttle (dispatched by the keyboard hook). J = pause + jump back 1s,
  // K = pause, L = play forward.
  React.useEffect(() => {
    const onShuttle = (e: Event) => {
      const p = playerRef.current;
      if (!p) return;
      const dir = (e as CustomEvent<string>).detail;
      if (dir === "l") {
        p.play();
      } else if (dir === "k") {
        p.pause();
      } else if (dir === "j") {
        p.pause();
        const back = Math.max(0, p.getCurrentFrame() - Math.round(fps));
        p.seekTo(back);
        setPlayhead(back / fps);
      }
    };
    window.addEventListener("lyra:shuttle", onShuttle as EventListener);
    return () =>
      window.removeEventListener("lyra:shuttle", onShuttle as EventListener);
  }, [fps, setPlayhead]);

  // When the store playhead is set externally (timeline seek), move the player.
  React.useEffect(() => {
    const p = playerRef.current;
    if (!p || p.isPlaying()) return;
    const targetFrame = Math.round(playhead * fps);
    const cur = p.getCurrentFrame();
    if (Math.abs(cur - targetFrame) > 0.5) {
      p.seekTo(Math.min(targetFrame, durationInFrames - 1));
    }
  }, [playhead, fps, durationInFrames]);

  const step = (frames: number) => {
    const p = playerRef.current;
    if (!p) return;
    const next = Math.max(
      0,
      Math.min(durationInFrames - 1, p.getCurrentFrame() + frames),
    );
    p.seekTo(next);
    setPlayhead(next / fps);
  };

  /* ---- canvas-item context menu (item 2): arrange z / mask / effects ---- */
  const menu = useContextMenu();

  const buildCanvasMenu = React.useCallback((): MenuItem[] => {
    const st = useEditorStore.getState();
    const proj = st.project;
    if (!proj) return [];
    // Target: the selected item, else the topmost visual item under the playhead.
    let target: Item | undefined;
    if (st.selection.length >= 1) {
      target = proj.tracks
        .flatMap((t) => t.items)
        .find((i) => i.id === st.selection[0]);
    }
    if (!target) {
      const ordered = [...proj.tracks].sort((a, b) => a.index - b.index);
      for (const t of ordered) {
        const hit = t.items.find(
          (i) =>
            i.type !== "audio" && st.playhead >= i.start && st.playhead < i.end,
        );
        if (hit) {
          target = hit;
          break;
        }
      }
    }
    if (!target) return [];
    const item = target;
    st.select([item.id]);

    const visualTracks = [...proj.tracks]
      .filter((t) => t.kind !== "audio")
      .sort((a, b) => a.index - b.index); // topmost first
    const pos = visualTracks.findIndex((t) => t.id === item.trackId);
    const above: Track | undefined = pos > 0 ? visualTracks[pos - 1] : undefined;
    const below: Track | undefined =
      pos >= 0 && pos < visualTracks.length - 1 ? visualTracks[pos + 1] : undefined;

    const move = (track: Track) =>
      void st
        .runOp("moveItem", {
          itemId: item.id,
          start: item.start,
          trackId: track.id,
        })
        .catch((e) =>
          toast.error(e instanceof Error ? e.message : "Arrange failed"),
        );

    const addMask = (shape: "rect" | "ellipse") =>
      void st
        .runOp("setMask", {
          itemId: item.id,
          mask: {
            shape,
            points: [
              { x: 0.1, y: 0.1 },
              { x: 0.9, y: 0.9 },
            ],
            feather: 0,
            inverted: false,
            keyframes: [],
          },
        })
        .catch((e) =>
          toast.error(e instanceof Error ? e.message : "Add mask failed"),
        );

    const items: MenuItem[] = [
      {
        label: `Bring forward (${item.id})`,
        icon: <ArrowUp />,
        disabled: !above || item.locked,
        onSelect: () => above && move(above),
      },
      {
        label: "Send backward",
        icon: <ArrowDown />,
        disabled: !below || item.locked,
        onSelect: () => below && move(below),
      },
      { kind: "separator" },
      {
        label: "Add rect mask",
        icon: <Square />,
        disabled: item.locked || item.type === "audio",
        onSelect: () => addMask("rect"),
      },
      {
        label: "Add ellipse mask",
        icon: <Circle />,
        disabled: item.locked || item.type === "audio",
        onSelect: () => addMask("ellipse"),
      },
    ];
    if (item.mask) {
      items.push({
        label: "Remove mask",
        icon: <X />,
        disabled: item.locked,
        onSelect: () =>
          void st
            .runOp("removeMask", { itemId: item.id })
            .catch((e) =>
              toast.error(e instanceof Error ? e.message : "Remove mask failed"),
            ),
      });
    }
    items.push(
      { kind: "separator" },
      {
        label: "Edit effects…",
        icon: <Wand2 />,
        onSelect: () =>
          window.dispatchEvent(new CustomEvent("lyra:focus-effects")),
      },
    );
    return items;
  }, []);

  if (!project) return null;

  // Fitted canvas size (aspect-correct letterboxing inside the padded box).
  const pad = 16;
  const availW = Math.max(0, box.w - pad * 2);
  const availH = Math.max(0, box.h - pad * 2);
  const fitScale =
    availW > 0 && availH > 0
      ? Math.min(availW / project.width, availH / project.height)
      : 0;
  const scale = zoomMode === "fit" ? fitScale : zoomMode;
  const canvasW = Math.max(1, Math.floor(project.width * scale));
  const canvasH = Math.max(1, Math.floor(project.height * scale));

  // Frame-snapped display values.
  const currentFrame = Math.min(
    durationInFrames - 1,
    Math.max(0, Math.round(playhead * fps)),
  );
  const displayTime = currentFrame / fps;

  const platformActive = platform !== "none";

  // The Player node, sized to a given box (letterbox handled by the box math).
  // `w`/`h` are the exact on-screen px this box renders the project's full
  // canvas at, so `w / project.width` is the display scale — everything the
  // selection gizmo needs to map project-space transform.x/y/scale to screen
  // px, whether we're in the plain fit view or letterboxed inside a platform
  // frame (both paths call this same function).
  const player = (w: number, h: number) => (
    <div
      className="relative shrink-0 ring-1 ring-line-0"
      style={{ width: Math.max(1, w), height: Math.max(1, h) }}
    >
      <Player
        ref={setPlayerRefs}
        component={TimelineComposition as React.FC<Record<string, unknown>>}
        inputProps={inputProps as unknown as Record<string, unknown>}
        durationInFrames={durationInFrames}
        fps={fps}
        compositionWidth={project.width}
        compositionHeight={project.height}
        style={{ width: "100%", height: "100%" }}
        acknowledgeRemotionLicense
        clickToPlay={false}
        doubleClickToFullscreen
        overflowVisible
      />
      <SelectionGizmo project={project} dispW={w} dispH={h} />
    </div>
  );

  // For the platform preview, letterbox the canvas into the platform's video
  // rect. We size the platform surface from the available box; the child video
  // is the canvas fitted into that video rect (kept aspect-correct here).
  const platformChild = (vw: number, vh: number) => {
    const fit = Math.min(vw / project.width, vh / project.height);
    return player(project.width * fit, project.height * fit);
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-bg-0">
      {/* Color scopes overlay — anchored to the panel frame (not the scrollable
          stage) so it stays put while the canvas pans/zooms. Reads the stage
          ref to locate preview <video> elements for DOM sampling. */}
      {scopesOpen && (
        <ScopesPanel
          stageRef={containerRef}
          onClose={() => setScopesOpen(false)}
        />
      )}
      {/* Stage/letterbox behind the canvas must be pure black (rule 8) so warm-
          black chrome never touches the image area. Wrapped in a monitor frame:
          a subtle inset ring on the gutter + corner ticks so the video area
          reads as a broadcast monitor, not a hole. */}
      <div className="relative min-h-0 flex-1 p-3">
        <div className="relative h-full w-full overflow-hidden rounded-[10px] ring-1 ring-line-1">
          {/* broadcast-monitor corner ticks */}
          <MonitorTicks />
          <div
            ref={containerRef}
            className={`relative h-full w-full bg-black ${
              zoomMode === "fit" || platformActive ? "overflow-auto" : "overflow-auto"
            }`}
            onContextMenu={(e) => menu.open(e, buildCanvasMenu)}
          >
        {platformActive ? (
          <div
            className="flex min-h-full min-w-full items-center justify-center"
            style={{ padding: pad * 2 }}
          >
            <PlatformPreview
              project={project}
              playheadSeconds={displayTime}
              platform={platform}
              showSafeZones={showSafeZones}
              avail={{ w: availW, h: availH }}
              renderChild={platformChild}
            />
          </div>
        ) : (
          <div
            className="flex min-h-full min-w-full items-center justify-center"
            style={{ padding: pad }}
          >
            {player(canvasW, canvasH)}
          </div>
        )}
          </div>
        </div>
      </div>

      {/* Transport bar. gap-3 + overflow-x-auto so the three groups scroll
          rather than crush each other on a phone-width viewport. */}
      <div className="hi-edge surface-panel relative z-10 flex h-12 shrink-0 items-center justify-between gap-3 overflow-x-auto border-t border-line-1 bg-bg-2 px-3.5">
        <div className="flex items-center gap-1">
          <Button size="icon" variant="ghost" onClick={() => step(-1)} title="Prev frame">
            <SkipBack className="h-4 w-4" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            onClick={() => {
              const p = playerRef.current;
              if (!p) return;
              p.isPlaying() ? p.pause() : p.play();
            }}
            title="Play / pause (space)"
          >
            {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          </Button>
          <Button size="icon" variant="ghost" onClick={() => step(1)} title="Next frame">
            <SkipForward className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex items-center gap-1 text-xs text-ink-1">
          <Timecode seconds={displayTime} fps={fps} />
          <span className="text-ink-2">
            / <Timecode seconds={durationSec} fps={fps} />
          </span>
          <span className="ml-2 rounded-control bg-bg-2 px-1.5 py-0.5 font-mono tabular-nums text-[11px] text-ink-2">
            F {currentFrame}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <select
            value={platform}
            onChange={(e) => setPlatform(e.target.value as PlatformId)}
            className="h-7 rounded-control border border-line-1 bg-bg-2 px-1.5 text-[11px] text-ink-1 outline-none"
            title="Preview on a social platform"
          >
            {PREVIEW_MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id === "none" ? "Preview: None" : m.label}
              </option>
            ))}
          </select>
          {platformActive && (
            <button
              onClick={() => setShowSafeZones((v) => !v)}
              className={`h-7 rounded-control border px-2 text-[11px] outline-none transition-colors ${
                showSafeZones
                  ? "border-accent bg-accent-dim text-accent"
                  : "border-line-1 bg-bg-2 text-ink-1 hover:border-line-1"
              }`}
              title="Toggle safe zones (red occlusion / green title-safe)"
            >
              Safe zones
            </button>
          )}
          <select
            value={String(zoomMode)}
            onChange={(e) => {
              const v = e.target.value;
              setZoomMode(v === "fit" ? "fit" : (Number(v) as ZoomMode));
            }}
            className="h-7 rounded-control border border-line-1 bg-bg-2 px-1.5 text-[11px] text-ink-1 outline-none disabled:opacity-40"
            title="Preview zoom"
            disabled={platformActive}
          >
            <option value="fit">Fit</option>
            <option value="0.5">50%</option>
            <option value="1">100%</option>
          </select>
          <Button
            size="icon"
            variant="ghost"
            onClick={() => playerRef.current?.requestFullscreen()}
            title="Fullscreen"
          >
            <Maximize className="h-4 w-4" />
          </Button>
        </div>
      </div>
      {menu.node}
    </div>
  );
}

/**
 * On-canvas move/scale handles for the selected item, overlaid directly on
 * the Player at whatever px size it's currently rendered at (`dispW`/`dispH`
 * — the same box regardless of fit/zoom/platform-letterbox, since the caller
 * always passes the exact screen size of the full project canvas).
 *
 * Every item's content box is the full canvas, transformed by
 * `transform.{x,y,scale,rotation}` around its center (see render-item.tsx) —
 * so the gizmo box is just that same canvas rect, transformed the same way,
 * drawn in screen space. Dragging the body moves x/y; dragging a corner
 * scales uniformly from the center (rotation-invariant, since it's driven by
 * radial distance from the box's own center, not by axis-aligned deltas).
 *
 * v1 scope: move + scale only, selected item only (no rotate handle, no
 * persistent platform safe-zone guide) — see conversation for why.
 */
function SelectionGizmo({
  project,
  dispW,
  dispH,
}: {
  project: Project;
  dispW: number;
  dispH: number;
}) {
  const selection = useEditorStore((s) => s.selection);
  const patchLocal = useEditorStore((s) => s.patchLocal);
  const assets = useEditorStore((s) => s.assets);
  const debounced = useDebouncedOp();

  const item =
    selection.length === 1 ? findItemById(project, selection[0]!) : undefined;
  const hasTransform = !!item && "transform" in item;
  const transform = hasTransform
    ? (item as unknown as { transform: { x: number; y: number; scale: number; rotation: number } }).transform
    : undefined;

  // The gizmo box below is the item's *content box* (full canvas, transformed)
  // — but a video/image is drawn `object-fit: contain` inside it (see
  // VideoItemView), so unless the source's native aspect exactly matches the
  // canvas, there's letterbox space inside the box that isn't obvious from
  // the box alone. Draw the actual source-content rect as an inner guide so
  // it's clear what's really filling the frame vs. dead space — this is what
  // makes corner-scaling predictable when reframing a different-aspect source.
  const assetId = (item as unknown as { assetId?: string } | undefined)?.assetId;
  const asset = assetId ? assets.find((a) => a.id === assetId) : undefined;
  const nativeAspect =
    asset?.width && asset?.height ? asset.width / asset.height : undefined;

  const drag = React.useRef<{
    kind: "move" | "scale";
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origScale: number;
    centerScreenX: number;
    centerScreenY: number;
    d0: number;
  } | null>(null);
  const boxRef = React.useRef<HTMLDivElement>(null);

  if (!item || !transform || dispW <= 0 || dispH <= 0) return null;

  const scaleFactor = dispW / project.width;
  const boxW = dispW * transform.scale;
  const boxH = dispH * transform.scale;
  const centerX = dispW / 2 + transform.x * scaleFactor;
  const centerY = dispH / 2 + transform.y * scaleFactor;

  const commit = (patch: Record<string, number>) => {
    patchLocal(
      patchLocalItem(project, item.id, (i) => {
        let next = i;
        for (const [k, v] of Object.entries(patch)) {
          next = setPath(next, `transform.${k}`, v);
        }
        return next;
      }),
    );
    debounced(`gizmo-${item.id}`, "setTransform", {
      itemId: item.id,
      transform: patch,
    });
  };

  const onBodyPointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    drag.current = {
      kind: "move",
      startX: e.clientX,
      startY: e.clientY,
      origX: transform.x,
      origY: transform.y,
      origScale: transform.scale,
      centerScreenX: 0,
      centerScreenY: 0,
      d0: 0,
    };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onCornerPointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    // Read the box's actual on-screen rect fresh, at drag-start — not a value
    // memoized from the last render, which would go stale if the user scrolled
    // a zoomed canvas without triggering a React re-render in between.
    const r = boxRef.current?.getBoundingClientRect();
    const cx = r ? r.left + r.width / 2 : e.clientX;
    const cy = r ? r.top + r.height / 2 : e.clientY;
    const d0 = Math.hypot(e.clientX - cx, e.clientY - cy) || 1;
    drag.current = {
      kind: "scale",
      startX: e.clientX,
      startY: e.clientY,
      origX: transform.x,
      origY: transform.y,
      origScale: transform.scale,
      centerScreenX: cx,
      centerScreenY: cy,
      d0,
    };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (d.kind === "move") {
      const dx = (e.clientX - d.startX) / scaleFactor;
      const dy = (e.clientY - d.startY) / scaleFactor;
      commit({ x: d.origX + dx, y: d.origY + dy });
    } else {
      const d1 = Math.hypot(e.clientX - d.centerScreenX, e.clientY - d.centerScreenY);
      const next = Math.min(20, Math.max(0.05, d.origScale * (d1 / d.d0)));
      commit({ scale: next });
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    drag.current = null;
    (e.target as HTMLElement).releasePointerCapture(e.pointerId);
  };

  const HANDLE = 14;

  // object-fit: contain within the box (see comment above): fit the source's
  // native aspect as large as possible inside boxW×boxH, centered.
  let innerW = boxW;
  let innerH = boxH;
  if (nativeAspect) {
    const boxAspect = boxW / boxH;
    if (nativeAspect > boxAspect) {
      innerW = boxW;
      innerH = boxW / nativeAspect;
    } else {
      innerH = boxH;
      innerW = boxH * nativeAspect;
    }
  }
  const innerLeft = (boxW - innerW) / 2;
  const innerTop = (boxH - innerH) / 2;
  const hasLetterbox = nativeAspect != null && (innerW < boxW - 0.5 || innerH < boxH - 0.5);

  /*
   * Handles hang off the VIDEO's corners, not the canvas rect's, and are kept
   * inside the viewport.
   *
   * Two things were wrong before. The handles sat on the outer box, which at
   * scale 1 is exactly the canvas — so they landed flush on the preview's edge
   * (half of each one outside it) and read as part of the frame rather than as
   * grab points. And the moment you scaled up, which is precisely what fitting
   * a landscape clip into a vertical canvas requires, the box grew past the
   * viewport and all four handles left the screen entirely.
   *
   * That combination is a trap rather than two separate annoyances: with
   * `object-fit: contain` a landscape source already spans the full canvas
   * width, so there is no horizontal slack to pan into until you scale up —
   * and scaling up is the one thing the missing handles prevent. Hence
   * "I can move it up and down but not left or right".
   *
   * Clamping only moves where a handle is DRAWN. The scale gesture measures
   * from the pointer's actual down position to the box centre, so a clamped
   * handle still scales from wherever you grabbed it.
   */
  const boxLeft = centerX - boxW / 2;
  const boxTop = centerY - boxH / 2;
  const PAD = HANDLE / 2 + 2;
  const clampLocalX = (localX: number): number =>
    Math.min(Math.max(boxLeft + localX, PAD), dispW - PAD) - boxLeft;
  const clampLocalY = (localY: number): number =>
    Math.min(Math.max(boxTop + localY, PAD), dispH - PAD) - boxTop;

  const cL = innerLeft;
  const cT = innerTop;
  const cR = innerLeft + innerW;
  const cB = innerTop + innerH;
  const corners: Array<[number, number, string]> = [
    [clampLocalX(cL), clampLocalY(cT), "nwse-resize"],
    [clampLocalX(cR), clampLocalY(cT), "nesw-resize"],
    [clampLocalX(cL), clampLocalY(cB), "nesw-resize"],
    [clampLocalX(cR), clampLocalY(cB), "nwse-resize"],
  ];

  return (
    <div
      ref={boxRef}
      className="absolute border-2 border-accent/80"
      style={{
        left: centerX - boxW / 2,
        top: centerY - boxH / 2,
        width: boxW,
        height: boxH,
        transform: transform.rotation ? `rotate(${transform.rotation}deg)` : undefined,
        touchAction: "none",
        cursor: "grab",
        boxShadow: "0 0 0 1px rgba(0,0,0,.4)",
        // @remotion/player puts an internal layer at z-index: 9999 (its click/
        // scrub overlay). Without an explicit z-index above that, this box
        // paints *underneath* it despite being a later DOM sibling — so every
        // drag gesture was actually being swallowed by the player, not us.
        // That's the root cause of "the box doesn't move."
        zIndex: 10000,
      }}
      onPointerDown={onBodyPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
    >
      {/* The source's actual visible content, vs. the outer box which is the
          full transformed canvas rect. Drawn whenever we know the native size —
          not only when letterboxed — because this is the edge the user reads as
          "the video", and it is what the corner handles now attach to. Without
          it, a clip scaled past the viewport had no visible border at all. */}
      {nativeAspect != null && (
        <div
          className={`pointer-events-none absolute border ${
            hasLetterbox ? "border-dashed border-white/60" : "border-white/40"
          }`}
          style={{ left: innerLeft, top: innerTop, width: innerW, height: innerH }}
        >
          {hasLetterbox && (
            <span className="absolute -top-5 left-0 rounded bg-bg-0/80 px-1 py-0.5 font-mono text-[10px] leading-none text-white/80">
              {asset && simplifyRatio(asset.width!, asset.height!)}
            </span>
          )}
        </div>
      )}
      {corners.map(([cx, cy, cursor], i) => (
        <div
          key={i}
          className="absolute rounded-full border-2 border-accent bg-bg-0"
          style={{
            left: cx - HANDLE / 2,
            top: cy - HANDLE / 2,
            width: HANDLE,
            height: HANDLE,
            cursor,
            touchAction: "none",
          }}
          onPointerDown={onCornerPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
        />
      ))}
    </div>
  );
}

/** e.g. simplifyRatio(1920, 1080) -> "16:9" */
function simplifyRatio(w: number, h: number): string {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(Math.round(w), Math.round(h)) || 1;
  return `${Math.round(w / g)}:${Math.round(h / g)}`;
}

/** Broadcast-monitor corner ticks framing the pure-black stage. */
function MonitorTicks() {
  const base =
    "pointer-events-none absolute z-30 h-4 w-4 border-white/25";
  return (
    <>
      <div className={`${base} left-2 top-2 border-l-2 border-t-2`} />
      <div className={`${base} right-2 top-2 border-r-2 border-t-2`} />
      <div className={`${base} bottom-2 left-2 border-b-2 border-l-2`} />
      <div className={`${base} bottom-2 right-2 border-b-2 border-r-2`} />
    </>
  );
}
