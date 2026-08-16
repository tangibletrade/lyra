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
 * Truncate each caption item's effective end to the start of the next
 * caption (by start time) it overlaps, within one track. Confirmed by a real
 * encode (frame extraction from an exported MP4): the draft-build transcript
 * segmentation legitimately produces nested/overlapping caption spans (e.g. a
 * long outer span like "Morning." running 10.25s-21.17s with several
 * shorter, more specific spans starting inside it), and CaptionItemView has
 * no concept of sibling items to offset or hide itself around — every
 * caption is an independently bottom-anchored absolute-fill block, so two
 * simultaneously "on" captions just paint their text on top of each other
 * (observed in the export as mashed-together text like "WALLMRESTAURANT.").
 *
 * Clipping the earlier item's visible end to the next item's start (rather
 * than trying to offset/stack overlapping text) is the safe fix: it only
 * shortens how long the earlier caption's Sequence stays mounted, it never
 * changes item.start/item.end in the project doc, and a single left-to-right
 * pass after sorting by start is sufficient even for an item that overlaps
 * two or more later items — clipping to the immediately-next start can only
 * ever produce an end <= every later item's start, since later items are
 * sorted to start no earlier than that.
 */
function captionEndOverrides(items: readonly Item[]): Map<string, number> {
  const overrides = new Map<string, number>();
  const captions = items
    .filter((it) => it.type === "caption")
    .slice()
    .sort((a, b) => a.start - b.start);
  for (let i = 0; i < captions.length - 1; i++) {
    const cur = captions[i]!;
    const next = captions[i + 1]!;
    if (cur.end > next.start) {
      overrides.set(cur.id, Math.max(cur.start, next.start));
    }
  }
  return overrides;
}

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
          // See captionEndOverrides doc above: clips overlapping caption
          // spans down to where the next one starts, per track.
          const capOverrides = captionEndOverrides(track.items);
          return track.items.map((rawItem) => {
            // Track-level mute: force audible items to volume 0 for this track.
            const item =
              t.muted && (rawItem.type === "video" || rawItem.type === "audio")
                ? ({ ...rawItem, volume: 0 } as Item)
                : rawItem;
            const effectiveEnd =
              item.type === "caption"
                ? (capOverrides.get(item.id) ?? item.end)
                : item.end;
            const from = Math.round(item.start * fps);
            // Original on-timeline length (excludes crossfade extension) — the
            // transition renderer measures its OUT dissolve against this.
            const contentDurationSeconds = effectiveEnd - item.start;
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
