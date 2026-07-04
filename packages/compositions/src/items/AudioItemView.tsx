import React from "react";
import { Audio, useVideoConfig } from "remotion";
import type { AudioItem } from "@lyra/timeline";
import type { AssetRef } from "../types.js";

/**
 * Audio clip with trim, volume, and fade in/out. Fades are implemented via a
 * volume callback that returns a per-frame gain multiplied by the item volume.
 */
export const AudioItemView: React.FC<{
  item: AudioItem;
  asset: AssetRef | undefined;
}> = ({ item, asset }) => {
  const { fps } = useVideoConfig();
  if (!asset) return null;

  const startFrom = Math.round((item.trimStart ?? 0) * fps);
  const endAt = item.trimEnd != null ? Math.round(item.trimEnd * fps) : undefined;
  const durationFrames = Math.max(1, Math.round((item.end - item.start) * fps));
  const fadeInFrames = item.fadeIn ? Math.round(item.fadeIn * fps) : 0;
  const fadeOutFrames = item.fadeOut ? Math.round(item.fadeOut * fps) : 0;
  const base = item.volume ?? 1;
  const playbackRate = item.timeRemap?.speed ?? 1;

  const volume =
    fadeInFrames > 0 || fadeOutFrames > 0
      ? (f: number) => {
          let g = base;
          if (fadeInFrames > 0 && f < fadeInFrames) {
            g *= f / fadeInFrames;
          }
          if (fadeOutFrames > 0 && f > durationFrames - fadeOutFrames) {
            g *= Math.max(0, (durationFrames - f) / fadeOutFrames);
          }
          return g;
        }
      : base;

  return (
    <Audio
      src={asset.src}
      startFrom={startFrom}
      endAt={endAt}
      volume={volume}
      playbackRate={playbackRate}
    />
  );
};
