import React from "react";
import { AbsoluteFill, Sequence } from "remotion";
import type { Item, Project } from "@lyra/timeline";
import type { AssetRef } from "./types.js";
import { RenderItem } from "./render-item.js";
// Side-effect import: registers the video fonts (Anton/Baloo 2/Nunito) on both
// the browser-Player path and the bundled-renderer path. See fonts.ts.
import "./fonts.js";
import { ItemContent } from "./items/index.js";
import { AudioItemView } from "./items/AudioItemView.js";
import { outExtendSeconds } from "./transitions.js";
import {
  LyraProvider,
  type LyraProjectInfo,
  type LyraProjectStyle,
  type LyraRuntime,
} from "./lyra-context.js";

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

  // Build the shared runtime (asset map + project + style) once. `style` is an
  // optional field Agent A adds to Project; read structurally so this compiles
  // against either schema version.
  const runtime = React.useMemo<LyraRuntime>(() => {
    const style = (project as { style?: LyraProjectStyle }).style;
    const projectInfo: LyraProjectInfo = {
      id: project.id,
      name: project.name,
      fps: project.fps,
      width: project.width,
      height: project.height,
      style,
    };
    return { assets, project: projectInfo, style };
  }, [assets, project]);

  return (
    <LyraProvider value={runtime}>
      <AbsoluteFill style={{ backgroundColor: "#000000" }}>
        {orderedTracks.map((track) => {
          // Track-level hide: skip the whole track (items absent from render).
          const t = track as typeof track & { hidden?: boolean; muted?: boolean };
          if (t.hidden) return null;
          return track.items.map((rawItem) => {
            // Track-level mute: force audible items to volume 0 for this track.
            const item =
              t.muted && (rawItem.type === "video" || rawItem.type === "audio")
                ? ({ ...rawItem, volume: 0 } as Item)
                : rawItem;
            const from = Math.round(item.start * fps);
            // Original on-timeline length (excludes crossfade extension) — the
            // transition renderer measures its OUT dissolve against this.
            const contentDurationSeconds = item.end - item.start;
            // Wave 16-Q1: a crossfade OUT extends the Sequence window so the
            // outgoing clip lingers over the incoming one (true cross-dissolve).
            const extend = outExtendSeconds(item);
            const durationInFrames = Math.max(
              1,
              Math.round((contentDurationSeconds + extend) * fps),
            );
            return (
              <Sequence
                key={item.id}
                from={from}
                durationInFrames={durationInFrames}
                name={`${item.type}:${item.id}`}
                layout={item.type === "audio" ? "none" : "absolute-fill"}
              >
                <ItemLayer
                  item={item}
                  assets={assets}
                  fps={fps}
                  contentDurationSeconds={contentDurationSeconds}
                />
              </Sequence>
            );
          });
        })}
      </AbsoluteFill>
    </LyraProvider>
  );
};

/** Audio bypasses the visual RenderItem wrapper; everything else uses it. */
const ItemLayer: React.FC<{
  item: Item;
  assets: Record<string, AssetRef>;
  fps: number;
  contentDurationSeconds?: number;
}> = ({ item, assets, fps, contentDurationSeconds }) => {
  if (item.type === "audio") {
    return <AudioItemView item={item} asset={assets[item.assetId]} />;
  }
  return (
    <RenderItem
      item={item}
      fps={fps}
      contentDurationSeconds={contentDurationSeconds}
    >
      <ItemContent item={item} assets={assets} />
    </RenderItem>
  );
};
