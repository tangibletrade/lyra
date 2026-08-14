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
import { projectDuration, type Item, type Track } from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { buildAssetMap } from "@/lib/assets";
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

  const playerRef = React.useRef<PlayerRef>(null);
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

  // Sync playhead frame → store at ~10Hz.
  React.useEffect(() => {
    const p = playerRef.current;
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
  }, [fps, setPlayhead]);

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
  const player = (w: number, h: number) => (
    <div
      className="relative shrink-0 ring-1 ring-line-0"
      style={{ width: Math.max(1, w), height: Math.max(1, h) }}
    >
      <Player
        ref={playerRef}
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
