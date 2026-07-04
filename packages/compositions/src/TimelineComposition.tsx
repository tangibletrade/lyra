import React from "react";
import { AbsoluteFill, Sequence } from "remotion";
import type { Item, Project } from "@lyra/timeline";
import type { AssetRef } from "./types.js";
import { RenderItem } from "./render-item.js";
import { ItemContent } from "./items/index.js";
import { AudioItemView } from "./items/AudioItemView.js";

/**
 * The one composition that interprets a Project JSON document. Used by
 * @remotion/player in the browser and @remotion/renderer on the server —
 * strictly isomorphic (no browser-only / node-only APIs).
 *
 * Tracks render in REVERSE index order so that track index 1 (lowest number)
 * paints last and therefore appears on TOP (per ARCHITECTURE.md: lower index =
 * higher visual priority). Each item becomes a <Sequence> positioned by its
 * start/end in frames, wrapping the shared RenderItem (transform + keyframes +
 * effects + mask) around the per-type content view.
 */
export const TimelineComposition: React.FC<{
  project: Project;
  assets: Record<string, AssetRef>;
}> = ({ project, assets }) => {
  const fps = project.fps;

  // Sort tracks by index ascending, then render descending so index 1 is last.
  const orderedTracks = [...project.tracks].sort((a, b) => b.index - a.index);

  return (
    <AbsoluteFill style={{ backgroundColor: "#000000" }}>
      {orderedTracks.map((track) =>
        track.items.map((item) => {
          const from = Math.round(item.start * fps);
          const durationInFrames = Math.max(
            1,
            Math.round((item.end - item.start) * fps),
          );
          return (
            <Sequence
              key={item.id}
              from={from}
              durationInFrames={durationInFrames}
              name={`${item.type}:${item.id}`}
              layout={item.type === "audio" ? "none" : "absolute-fill"}
            >
              <ItemLayer item={item} assets={assets} fps={fps} />
            </Sequence>
          );
        }),
      )}
    </AbsoluteFill>
  );
};

/** Audio bypasses the visual RenderItem wrapper; everything else uses it. */
const ItemLayer: React.FC<{
  item: Item;
  assets: Record<string, AssetRef>;
  fps: number;
}> = ({ item, assets, fps }) => {
  if (item.type === "audio") {
    return <AudioItemView item={item} asset={assets[item.assetId]} />;
  }
  return (
    <RenderItem item={item} fps={fps}>
      <ItemContent item={item} assets={assets} />
    </RenderItem>
  );
};
