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
    // Keyed per ITEM, not per source. An HTMLMediaElement can only ever have
    // one MediaElementSourceNode, and Remotion builds one to apply gain — so two
    // elements that share a key are a crash waiting to happen.
    //
    // `key={src}` was not enough: the same sound placed at several beats (a
    // whoosh on five different turns) yields the same key every time, React
    // reuses one element across them, the second source node throws
    //   InvalidStateError: Failed to construct 'MediaElementAudioSourceNode'
    // and it takes the whole audio graph down — so NOTHING plays, not just the
    // duplicate. The item id is unique by construction; src stays in the key so
    // toggling `useFixedAudio` still forces a fresh element.
    <Audio
      key={`${item.id}|${src}`}
      src={src}
      startFrom={startFrom}
      endAt={endAt}
      volume={volume}
      playbackRate={playbackRate}
    />
  );
};
