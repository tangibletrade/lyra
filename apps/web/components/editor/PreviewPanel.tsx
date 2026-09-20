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
  Settings2,
} from "lucide-react";
import { toast } from "sonner";
import { TimelineComposition } from "@lyra/compositions";
import { prefetch } from "remotion";
import {
  interpolateKeyframes,
  projectDuration,
  type Item,
  type Project,
  type Track,
} from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { useIsMobile } from "@/lib/use-media-query";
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
/**
 * "fit" fits the CANVAS to the viewport; "clip" zooms out far enough that the
 * selected item's whole content box is visible even when it is scaled well past
 * the frame. Reframing needs the second one — you cannot judge which part of a
 * clip is framed while its edges are off-screen — and it is the same affordance
 * as Final Cut's Overscan view or zooming Premiere's program monitor out.
 */
type ZoomMode = "fit" | "clip" | 0.5 | 1;

export function PreviewPanel() {
  const project = useEditorStore((s) => s.project);
  const assets = useEditorStore((s) => s.assets);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const playhead = useEditorStore((s) => s.playhead);
  const scopesOpen = useEditorStore((s) => s.scopesOpen);
  const setScopesOpen = useEditorStore((s) => s.setScopesOpen);
  // Needed by the "Fit clip" zoom, which sizes the stage from the selected
  // item's scale rather than from the canvas alone.
  const selection = useEditorStore((s) => s.selection);
  const select = useEditorStore((s) => s.select);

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
  /**
   * The last playhead value this component pushed into the store FROM the
   * player's own frameupdate. Anything else arriving in `playhead` therefore
   * came from somewhere else — a timeline click, the transcript, a shortcut —
   * and is a seek the user asked for.
   */
  const lastPlayerPlayhead = React.useRef(-1);

  // ---- letterbox fit ----
  const containerRef = React.useRef<HTMLDivElement>(null);
  const [box, setBox] = React.useState({ w: 0, h: 0 });
  const [zoomMode, setZoomMode] = React.useState<ZoomMode>("fit");
  /**
   * Fraction of full resolution the PREVIEW composites at. Purely a playback
   * setting — export is unaffected.
   *
   * A real edit here is 45 cutaways, 187 captions and 42 sound effects, and the
   * browser cannot composite that at 30fps. When it falls behind, playback runs
   * slower than realtime and every clip feels longer than it is — which reads
   * as an editing bug that does not exist (the exported file was verified
   * frame-accurate while the preview was crawling). Every NLE solves this with
   * a preview-resolution control; this is that.
   */
  const [previewRes, setPreviewRes] = React.useState<1 | 0.5 | 0.25>(1);

  // Platform preview mode + safe-zone toggle (Wave 8 Agent G).
  const [platform, setPlatform] = React.useState<PlatformId>("none");
  // Choosing a platform reveals the "Safe zones" button, which widens the
  // transport bar's right-hand group. On a phone that row already overflows and
  // scrolls, so the select you just used gets pushed past the right edge and
  // reads as having disappeared. Pull it back into view after the row re-lays
  // out (rAF: the new button has to be in the DOM before the scroll is right).
  const platformSelectRef = React.useRef<HTMLSelectElement | null>(null);
  const keepPlatformSelectVisible = React.useCallback(() => {
    requestAnimationFrame(() => {
      platformSelectRef.current?.scrollIntoView({
        inline: "nearest",
        block: "nearest",
      });
    });
  }, []);
  const [showSafeZones, setShowSafeZones] = React.useState(false);

  // Phone shell: the display selects (platform / safe zones / resolution /
  // zoom) live on a second row behind a gear, so the transport row itself
  // never overflows. Closed by default — none of them are needed to cut.
  const isMobile = useIsMobile();
  const [displayOpen, setDisplayOpen] = React.useState(false);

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

  // Prefetch every audio source so a sound is already decoded when its
  // Sequence mounts. In the preview an <Audio> element is created at the
  // moment its clip starts and then has to fetch + decode before it can play;
  // a 0.24s SFX (7 frames) is over before that finishes, so short hits were
  // silently skipped while long ones played. Remotion's <Audio> reads
  // usePreload(src) and swaps in the blob URL, so the src string here must be
  // exactly the one in assetMap. Keyed on the joined src list, not on
  // `assets`, so a WS asset update does not refetch everything.
  const audioSrcKey = React.useMemo(
    () => Object.values(assetMap).filter((a) => a.kind === "audio").map((a) => a.src).sort().join("\n"),
    [assetMap],
  );
  React.useEffect(() => {
    if (!audioSrcKey) return;
    const handles = audioSrcKey.split("\n").map((src) => prefetch(src, { method: "blob-url" }));
    return () => { for (const h of handles) h.free(); };
  }, [audioSrcKey]);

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
      const t = e.detail.frame / fps;
      // Remember exactly what we pushed, so the seek effect below can tell its
      // own echo apart from a genuine user seek.
      lastPlayerPlayhead.current = t;
      setPlayhead(t);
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
    if (!p) return;
    /*
     * This used to bail out whenever the player was playing, to stop it
     * fighting its own frameupdate→setPlayhead→seek loop. But that also threw
     * away every seek the USER made during playback: clicking the timeline
     * updated the store, nothing seeked, and the next frameupdate overwrote the
     * playhead back — so the click silently did nothing.
     *
     * Only the echo needs ignoring, not all of playback. `playhead` is only
     * ever set from frameupdate with the exact value recorded below, so a value
     * that differs came from somewhere else and is a real seek.
     */
    if (Math.abs(playhead - lastPlayerPlayhead.current) < 1e-6) return;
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
  //
  // The gutter is deliberately generous rather than a hairline: a selected clip
  // scaled to fill the frame has its selection box OUTSIDE the canvas (see
  // SelectionGizmo), and with a 16px pad there was nowhere for it to be drawn —
  // handles ended up under the monitor bezel or clipped away. This is the same
  // reason Premiere's program monitor sits inset from its panel.
  const pad = 40;
  const availW = Math.max(0, box.w - pad * 2);
  const availH = Math.max(0, box.h - pad * 2);
  const fitScale =
    availW > 0 && availH > 0
      ? Math.min(availW / project.width, availH / project.height)
      : 0;
  // "Fit clip": divide the canvas fit by the selected item's scale so the whole
  // transformed clip lands inside the viewport, with a little slack for the
  // handles. Falls back to plain fit when nothing scaled is selected.
  const selectedScale = ((): number => {
    if (selection.length !== 1) return 1;
    const it = findItemById(project, selection[0]!);
    const t = it && "transform" in it
      ? (it as unknown as { transform?: { scale?: number } }).transform
      : undefined;
    return Math.max(1, t?.scale ?? 1);
  })();
  const scale =
    zoomMode === "fit"
      ? fitScale
      : zoomMode === "clip"
        ? fitScale / (selectedScale * 1.08)
        : zoomMode;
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
  // `withGizmo` is false in platform mode: there the phone screen clips its
  // children, so the gizmo is rendered by PlatformPreview's renderOverlay
  // instead — same rect, outside the clip.
  const player = (w: number, h: number, withGizmo = true) => (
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
        // Compositing at a fraction of the canvas costs proportionally less per
        // frame. Layout is unaffected: the composition scales as a whole, the
        // same way renderScale works for export.
        compositionWidth={Math.round(project.width * previewRes)}
        compositionHeight={Math.round(project.height * previewRes)}
        style={{ width: "100%", height: "100%" }}
        // No shared audio-element pool. The pool exists to dodge iOS autoplay
        // rules by pre-mounting a handful of <audio> tags and REUSING them for
        // whichever <Audio> is live — so the same element carries a different
        // src every few seconds. Anything that attaches a Web Audio node to
        // media elements (browser volume/EQ extensions do) then hits the
        // one-source-node-per-element rule on the first reuse and throws
        //   InvalidStateError: Failed to construct 'MediaElementAudioSourceNode'
        // which takes the preview's sound down after the first SFX. With 0,
        // every <Audio> owns its element for exactly the life of its Sequence,
        // so nothing is ever reused. This is a desktop editor; iOS autoplay
        // is not a concern here. The render path is unaffected either way.
        numberOfSharedAudioTags={0}
        acknowledgeRemotionLicense
        clickToPlay={false}
        doubleClickToFullscreen
        overflowVisible
      />
      {withGizmo && !playing && <SelectionGizmo project={project} dispW={w} dispH={h} />}
    </div>
  );

  // For the platform preview, letterbox the canvas into the platform's video
  // rect. We size the platform surface from the available box; the child video
  // is the canvas fitted into that video rect (kept aspect-correct here).
  const platformChild = (vw: number, vh: number) => {
    const fit = Math.min(vw / project.width, vh / project.height);
    return player(project.width * fit, project.height * fit, false);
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
            // Tap the stage to deselect. The gizmo is the only way to move or
            // scale a clip, so it has to persist while something is selected —
            // but with no way to clear the selection from the canvas it just
            // sat there over the picture indefinitely (there is no Escape key
            // on a phone, and the timeline's empty area is tiny). The gizmo's
            // own handlers stopPropagation, so a tap that reaches here was
            // always outside it.
            onPointerDown={() => {
              if (selection.length) select([]);
            }}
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
              renderOverlay={(vw, vh) => {
                // Same fit as platformChild, centred in the video rect — so the
                // gizmo lands exactly on the video it is describing.
                const fit = Math.min(vw / project.width, vh / project.height);
                const w = project.width * fit;
                const h = project.height * fit;
                return (
                  <div
                    className="absolute"
                    style={{ left: (vw - w) / 2, top: (vh - h) / 2, width: w, height: h }}
                  >
                    <SelectionGizmo project={project} dispW={w} dispH={h} />
                  </div>
                );
              }}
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

      {/* Transport bar.
          Desktop: three groups on one row, scrolling if the window is narrow.
          Mobile: the four display selects are heavy enough to overflow the row
          on their own, which pushed the control you just used off-screen. They
          move to a second row behind the gear toggle, leaving a transport that
          fits without scrolling — play/timecode/fullscreen, nothing hidden that
          you need mid-edit. */}
      <div
        className={`hi-edge surface-panel relative z-10 flex shrink-0 items-center justify-between gap-3 border-t border-line-1 bg-bg-2 px-3.5 ${
          isMobile ? "min-h-14 flex-wrap py-1.5" : "h-12 overflow-x-auto"
        }`}
      >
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
            // The primary control on a touch device: filled circle, ~44px.
            className={
              isMobile
                ? "h-11 w-11 rounded-full bg-accent text-accent-ink hover:bg-accent active:opacity-90"
                : undefined
            }
          >
            {playing ? (
              <Pause className={isMobile ? "h-5 w-5" : "h-4 w-4"} />
            ) : (
              <Play className={isMobile ? "h-5 w-5" : "h-4 w-4"} />
            )}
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
          {/* Frame number is a precision readout, not a phone affordance. */}
          {!isMobile && (
            <span className="ml-2 rounded-control bg-bg-2 px-1.5 py-0.5 font-mono tabular-nums text-[11px] text-ink-2">
              F {currentFrame}
            </span>
          )}
        </div>

        {isMobile && (
          <div className="flex items-center gap-1">
            <Button
              size="icon"
              variant="ghost"
              onClick={() => playerRef.current?.requestFullscreen()}
              title="Fullscreen"
            >
              <Maximize className="h-4 w-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              onClick={() => setDisplayOpen((v) => !v)}
              aria-expanded={displayOpen}
              title="Display options"
              className={displayOpen ? "text-accent" : undefined}
            >
              <Settings2 className="h-4 w-4" />
            </Button>
          </div>
        )}

        {/* Same controls in both shells — on mobile they wrap onto their own
            full-width row under the transport, revealed by the gear. */}
        <div
          className={
            isMobile
              ? `${displayOpen ? "flex" : "hidden"} order-last w-full basis-full flex-wrap items-center justify-end gap-1.5 border-t border-line-1 pt-2`
              : "flex items-center gap-1"
          }
        >
          <select
            value={platform}
            ref={platformSelectRef}
            onChange={(e) => {
              setPlatform(e.target.value as PlatformId);
              keepPlatformSelectVisible();
            }}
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
            value={String(previewRes)}
            onChange={(e) => setPreviewRes(Number(e.target.value) as 1 | 0.5 | 0.25)}
            className="h-7 rounded-control border border-line-1 bg-bg-2 px-1.5 text-[11px] text-ink-1 outline-none"
            title="Preview resolution — playback only, never affects the export"
          >
            <option value="1">Full</option>
            <option value="0.5">1/2</option>
            <option value="0.25">1/4</option>
          </select>
          <select
            value={String(zoomMode)}
            onChange={(e) => {
              const v = e.target.value;
              setZoomMode(
                v === "fit" || v === "clip" ? v : (Number(v) as ZoomMode),
              );
            }}
            className="h-7 rounded-control border border-line-1 bg-bg-2 px-1.5 text-[11px] text-ink-1 outline-none disabled:opacity-40"
            title="Preview zoom"
            // Not disabled in platform mode any more. The platform surface sizes
            // itself from the available box, so canvas zoom genuinely does not
            // apply there — but "Fit clip" is a selection-framing control, and
            // framing for Reels is the main reason to be in platform mode at
            // all. Disabling the whole control to express "one option is inert"
            // took the useful one away with it.
            disabled={platformActive && zoomMode !== "clip" && zoomMode !== "fit"}
          >
            <option value="fit">Fit frame</option>
            <option value="clip">Fit clip</option>
            <option value="0.5">50%</option>
            <option value="1">100%</option>
          </select>
          {/* Mobile keeps fullscreen in the always-visible transport row. */}
          {!isMobile && (
            <Button
              size="icon"
              variant="ghost"
              onClick={() => playerRef.current?.requestFullscreen()}
              title="Fullscreen"
            >
              <Maximize className="h-4 w-4" />
            </Button>
          )}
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
  // Subscribed, not read once: the box has to follow an animated transform as
  // the playhead moves, otherwise it lags behind what is actually on screen.
  const playhead = useEditorStore((s) => s.playhead);
  const debounced = useDebouncedOp();

  const item =
    selection.length === 1 ? findItemById(project, selection[0]!) : undefined;
  const hasTransform = !!item && "transform" in item;
  const baseTransform = hasTransform
    ? (item as unknown as { transform: { x: number; y: number; scale: number; rotation: number } }).transform
    : undefined;

  /*
   * Resolve the transform the way render-item.tsx actually renders it:
   * keyframes evaluated at item-local time, falling back to the static value.
   *
   * Reading the static transform alone put the box wherever the clip STARTED
   * rather than where it is now, for anything animated — most visibly after an
   * auto-reframe, which writes a pan keyframe track. The handles then sat on
   * the past position and dragging appeared to move the wrong thing.
   */
  const localTime = item ? playhead - item.start : 0;
  const kf = (property: string, fallback: number): number => {
    if (!item) return fallback;
    return interpolateKeyframes(item.keyframes, property, localTime) ?? fallback;
  };
  const transform = baseTransform
    ? {
        x: kf("transform.x", baseTransform.x),
        y: kf("transform.y", baseTransform.y),
        scale: kf("transform.scale", baseTransform.scale),
        rotation: kf("transform.rotation", baseTransform.rotation),
      }
    : undefined;

  /** Properties driven by keyframes — dragging these edits the static base,
   *  which the animation then overrides, so the handles say so. */
  const animatedProps = new Set(
    (item?.keyframes ?? [])
      .map((k) => k.property)
      .filter((p) => p.startsWith("transform.")),
  );
  const isAnimated = animatedProps.size > 0;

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
   * The selection box IS the video, and it is allowed to leave the frame.
   *
   * This is the convention every NLE settles on (Final Cut's Overscan view,
   * Premiere's zoomed-out program monitor): the box hugs the source content
   * rather than the canvas, and when a clip is scaled past the frame the box
   * and its handles extend out into the surrounding stage. That is what tells
   * you *which part of the video is currently framed* — the frame edge stays
   * put while the content box moves through it.
   *
   * The previous version drew the box on the canvas rect, so at scale 1 it sat
   * exactly on the preview's edge (reading as the frame, not a selection) and
   * at any larger scale its handles left the viewport entirely. Clamping the
   * handles back into view — my first attempt — is worse than either: it
   * decouples the handle from the corner it represents, so the box no longer
   * tells you where the video actually is, which is the one job it has.
   *
   * Positions are stage px, unclamped. `overflowVisible` on the Player and the
   * stage margin below give them somewhere to go.
   */
  const boxLeft = centerX - boxW / 2;
  const boxTop = centerY - boxH / 2;
  const contentLeft = boxLeft + innerLeft;
  const contentTop = boxTop + innerTop;
  const contentW = innerW;
  const contentH = innerH;

  const corners: Array<[number, number, string]> = [
    [0, 0, "nwse-resize"],
    [contentW, 0, "nesw-resize"],
    [0, contentH, "nesw-resize"],
    [contentW, contentH, "nwse-resize"],
  ];

  // How far the content spills past the frame, for the readout below.
  const overflows =
    contentLeft < -0.5 ||
    contentTop < -0.5 ||
    contentLeft + contentW > dispW + 0.5 ||
    contentTop + contentH > dispH + 0.5;

  return (
    <div
      ref={boxRef}
      className={`absolute border-2 ${
        isAnimated ? "border-dashed border-ai/90" : "border-accent/80"
      }`}
      title={
        isAnimated
          ? "This clip's transform is animated by keyframes. The box tracks the current frame; dragging edits the base value, which the animation overrides."
          : undefined
      }
      style={{
        left: contentLeft,
        top: contentTop,
        width: contentW,
        height: contentH,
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
      {/* Label the box with the source's aspect, and say plainly when part of
          the clip is outside the frame — otherwise a box extending past the
          edge reads as a rendering glitch rather than as deliberate cropping. */}
      <span className="pointer-events-none absolute -top-5 left-0 flex items-center gap-1 whitespace-nowrap rounded bg-bg-0/80 px-1 py-0.5 font-mono text-[10px] leading-none text-white/80">
        {asset?.width && asset?.height
          ? simplifyRatio(asset.width, asset.height)
          : "clip"}
        {overflows && <span className="text-accent">· cropped by frame</span>}
        {hasLetterbox && !overflows && (
          <span className="text-white/50">· letterboxed</span>
        )}
      </span>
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
