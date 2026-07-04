import React from "react";
import {
  OffthreadVideo,
  Video,
  getRemotionEnvironment,
  useVideoConfig,
} from "remotion";
import type { VideoItem } from "@lyra/timeline";
import type { AssetRef } from "../types.js";

/**
 * Renders a video clip. Uses <OffthreadVideo> during server rendering (crisp,
 * seek-accurate) and <Video> in the browser preview (with pauseWhenBuffering).
 *
 * trimStart maps to Remotion's startFrom (in frames). Constant-speed time
 * remap maps to playbackRate. Reverse is not natively supported by these
 * components, so it is a documented no-op (would require a pre-rendered
 * reversed proxy — a later wave).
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

  const common = {
    src: asset.src,
    startFrom,
    endAt,
    volume: item.volume ?? 1,
    playbackRate,
    style: {
      width: "100%",
      height: "100%",
      objectFit: "contain" as const,
    },
  };

  if (isRendering) {
    return <OffthreadVideo {...common} />;
  }
  return <Video {...common} pauseWhenBuffering />;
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
