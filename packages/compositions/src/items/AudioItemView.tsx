import React from "react";
import { Audio, useVideoConfig } from "remotion";
import { interpolateKeyframes, type AudioItem } from "@lyra/timeline";
import type { AssetRef } from "../types.js";

/**
 * Audio clip with trim, volume, and fade in/out. Fades are implemented via a
 * volume callback that returns a per-frame gain multiplied by the item volume.
 *
 * Wave 15-P1:
 *   - Volume is keyframeable. When the item has `volume` keyframes (written by
 *     auto-ducking), the per-frame gain reads the interpolated value at the
 *     Sequence-local frame (which is item-local), falling back to the static
 *     `item.volume`. Remotion evaluates this callback per frame at BOTH preview
 *     and render, so ducking affects exported audio, not just the preview.
 *   - When `item.useFixedAudio` is set and the asset has a cleaned-up variant
 *     (`AssetRef.audioFixedSrc`), that source is played instead of the original.
 */
export const AudioItemView: React.FC<{
  item: AudioItem;
  asset: AssetRef | undefined;
}> = ({ item, asset }) => {
  const { fps } = useVideoConfig();
  if (!asset) return null;

  const src =
    item.useFixedAudio && asset.audioFixedSrc ? asset.audioFixedSrc : asset.src;

  const startFrom = Math.round((item.trimStart ?? 0) * fps);
  const endAt = item.trimEnd != null ? Math.round(item.trimEnd * fps) : undefined;
  const durationFrames = Math.max(1, Math.round((item.end - item.start) * fps));
  const fadeInFrames = item.fadeIn ? Math.round(item.fadeIn * fps) : 0;
  const fadeOutFrames = item.fadeOut ? Math.round(item.fadeOut * fps) : 0;
  const base = item.volume ?? 1;
  const playbackRate = item.timeRemap?.speed ?? 1;

  // Whether any `volume` keyframes are present on this item (auto-ducking).
  const hasVolumeKfs = item.keyframes.some((k) => k.property === "volume");
  const needsCallback = hasVolumeKfs || fadeInFrames > 0 || fadeOutFrames > 0;

  const volume = needsCallback
    ? (f: number) => {
        // Keyframed volume (item-local time = f / fps) overrides the static base.
        let g = hasVolumeKfs
          ? interpolateKeyframes(item.keyframes, "volume", f / fps) ?? base
          : base;
        if (fadeInFrames > 0 && f < fadeInFrames) {
          g *= f / fadeInFrames;
        }
        if (fadeOutFrames > 0 && f > durationFrames - fadeOutFrames) {
          g *= Math.max(0, (durationFrames - f) / fadeOutFrames);
        }
        return Math.max(0, g);
      }
    : base;

  return (
    // Keyed on src for the same reason VideoItemView keys on its audio wiring:
    // toggling `useFixedAudio` swaps the media source under a live element, and
    // a reused HTMLMediaElement can only ever have one MediaElementSourceNode.
    // A fresh element per source keeps that invariant trivially true.
    <Audio
      key={src}
      src={src}
      startFrom={startFrom}
      endAt={endAt}
      volume={volume}
      playbackRate={playbackRate}
    />
  );
};
