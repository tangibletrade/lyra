"use client";
import * as React from "react";
import { Player, type PlayerRef } from "@remotion/player";
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Maximize,
} from "lucide-react";
import { TimelineComposition } from "@lyra/compositions";
import { projectDuration } from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { buildAssetMap } from "@/lib/assets";
import { formatTimecode } from "@/lib/format";
import { Button } from "@/components/ui/button";

/**
 * Center preview. Renders TimelineComposition via @remotion/player. Keeps
 * durationInFrames in sync with project duration (min 1s), syncs the playhead
 * from the player at ~10Hz via the 'frameupdate' event, and exposes transport
 * controls. Space toggles play/pause via the global 'lyra:toggle-play' event.
 */
export function PreviewPanel() {
  const project = useEditorStore((s) => s.project);
  const assets = useEditorStore((s) => s.assets);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const playhead = useEditorStore((s) => s.playhead);

  const playerRef = React.useRef<PlayerRef>(null);
  const [playing, setPlaying] = React.useState(false);
  const lastSync = React.useRef(0);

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

  if (!project) return null;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-zinc-950">
      <div className="flex min-h-0 flex-1 items-center justify-center p-4">
        <div
          className="relative max-h-full max-w-full"
          style={{ aspectRatio: `${project.width} / ${project.height}` }}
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
      </div>

      <div className="flex h-11 shrink-0 items-center justify-between border-t border-zinc-800 bg-zinc-900 px-3">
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

        <div className="font-mono text-xs text-zinc-400">
          {formatTimecode(playhead, fps)}{" "}
          <span className="text-zinc-600">/ {formatTimecode(durationSec, fps)}</span>
        </div>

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
  );
}
