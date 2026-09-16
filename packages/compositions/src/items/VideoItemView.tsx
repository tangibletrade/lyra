import React from "react";
import {
  Audio,
  OffthreadVideo,
  Video,
  getRemotionEnvironment,
  useVideoConfig,
} from "remotion";
import { interpolateKeyframes, type VideoItem } from "@lyra/timeline";
import type { AssetRef } from "../types.js";

/**
 * Renders a video clip. Uses <OffthreadVideo> during server rendering (crisp,
 * seek-accurate) and <Video> in the browser preview (with pauseWhenBuffering).
 *
 * trimStart maps to Remotion's startFrom (in frames). Constant-speed time
 * remap maps to playbackRate. Reverse is not natively supported by these
 * components, so it is a documented no-op (would require a pre-rendered
 * reversed proxy — a later wave).
 *
 * Wave 15-P1:
 *   - Volume is keyframeable. When the item has `volume` keyframes (auto-
 *     ducking), the per-frame gain reads the interpolated value at the
 *     Sequence-local frame (item-local time), falling back to the static
 *     `item.volume`. Remotion evaluates the callback per frame at preview AND
 *     render, so ducking is baked into exported audio.
 *   - When `item.useFixedAudio` is set and the asset has a cleaned-up variant
 *     (audio-only `AssetRef.audioFixedSrc`), the video PICTURE stays on the
 *     original source (muted) and the cleaned audio track is layered via a
 *     separate <Audio> so both the image and the fixed sound are correct.
 */
export const VideoItemView: React.FC<{
  item: VideoItem;
  asset: AssetRef | undefined;
}> = ({ item, asset }) => {
  const { fps } = useVideoConfig();
  if (!asset) return <MissingAsset id={item.assetId} />;

  const startFrom = Math.round((item.trimStart ?? 0) * fps);
  const endAt = item.trimEnd != null ? Math.round(item.trimEnd * fps) : undefined;
  const playbackRate = item.timeRemap?.speed ?? 1;
  const isRendering = getRemotionEnvironment().isRendering;

  const base = item.volume ?? 1;
  const hasVolumeKfs = item.keyframes.some((k) => k.property === "volume");
  const volume = hasVolumeKfs
    ? (f: number) =>
        Math.max(
          0,
          interpolateKeyframes(item.keyframes, "volume", f / fps) ?? base,
        )
    : base;

  // Fixed audio is an audio-only variant: keep the picture on the original
  // source but drive sound from the cleaned track (as a sibling <Audio>).
  const useFixed = Boolean(item.useFixedAudio && asset.audioFixedSrc);

  const common = {
    src: asset.src,
    startFrom,
    endAt,
    // When using the fixed audio track, mute the video's own audio.
    volume: useFixed ? 0 : volume,
    playbackRate,
    style: {
      width: "100%",
      height: "100%",
      objectFit: "contain" as const,
    },
  };

  // Remount the player whenever the AUDIO WIRING changes, never reuse it.
  //
  // A browser lets you call createMediaElementSource() on a given
  // <video>/<audio> element exactly once, ever. Remotion builds that node to
  // apply gain, so when `useFixedAudio` is toggled on a live item the tree goes
  // from a bare <Video> to <Video muted> + sibling <Audio>, React keeps the same
  // DOM node, Remotion's audio effect re-runs against it, and the second
  // construction throws:
  //   InvalidStateError: Failed to construct 'MediaElementAudioSourceNode':
  //   HTMLMediaElement already connected previously to a different
  //   MediaElementSourceNode
  // which surfaces as an unhandled runtime error and takes the preview down.
  // Keying on the wiring gives React a different element identity, so the old
  // node is discarded with its source node and a clean one is mounted.
  // Item id included for the same reason as AudioItemView: keying on the source
  // alone collides whenever one clip is placed more than once (b-roll reused at
  // several points), and a reused element cannot take a second source node.
  const videoKey = `${item.id}|${asset.src}|${useFixed ? "fixed-audio" : "own-audio"}`;

  const videoEl = isRendering ? (
    <OffthreadVideo key={videoKey} {...common} />
  ) : (
    <Video key={videoKey} {...common} pauseWhenBuffering />
  );

  if (!useFixed) return videoEl;

  return (
    <>
      {videoEl}
      <Audio
        src={asset.audioFixedSrc!}
        startFrom={startFrom}
        endAt={endAt}
        volume={volume}
        playbackRate={playbackRate}
      />
    </>
  );
};

export const MissingAsset: React.FC<{ id: string }> = ({ id }) => (
  <div
    style={{
      width: "100%",
      height: "100%",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      background: "#1a1a1f",
      color: "#8a8a99",
      fontFamily: "monospace",
      fontSize: 24,
    }}
  >
    missing asset: {id}
  </div>
);
