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
 * Guarantee that within one track, at most one caption is ever mounted at
 * any instant. Confirmed by a real encode (frame extraction from an exported
 * MP4): the draft-build transcript segmentation legitimately produces
 * nested/overlapping caption spans (e.g. a long outer span like "Morning."
 * running 10.25s-21.17s with several shorter, more specific spans starting
 * inside it), and CaptionItemView has no concept of sibling items to offset
 * or hide itself around — every caption is an independently bottom-anchored
 * absolute-fill block, so two simultaneously "on" captions just paint their
 * text on top of each other (observed in the export as mashed-together text
 * like "WALLMRESTAURANT.").
 *
 * DEFECT 1 (this function's real test case): a single clean captions/plan
 * run produced
 *   caption_26  80.88-82.74  "I wish someone built an"
 *   caption_30  82.00-82.20  "I'm not even looking for"
 *   caption_31  82.00-82.20  "that."
 * — caption_30 and caption_31 share an IDENTICAL [start, end). An earlier
 * version of this function only clipped an item's *end* down to the next
 * item's start, one adjacent pair at a time. That handled offset overlaps
 * (like the nested "Morning." example) but broke on identical ranges: given
 * two items with the same start, clipping the first to
 * `max(item.start, next.start)` produces `item.start` itself — a
 * zero-length span — which the renderer below still mounted for one frame
 * (`durationInFrames = Math.max(1, ...)`), so at the exact frame where
 * caption_30 and caption_31 both start, both were on screen at once,
 * rendering as "I'M NOT THAT.looking".
 *
 * Fixed here, at the renderer layer rather than the planner: captions/plan
 * is one producer of captions among others (DEFECT 2's re-run behaviour,
 * and a user placing/editing captions by hand), so "never emit colliding
 * captions" can't be enforced only at the point of creation — any caption
 * source, or any hand edit that drags two caption blocks into the same
 * range, must resolve the same way. The renderer is the single choke point
 * every caption passes through before becoming pixels, so it's the layer
 * that can make the "at most one visible at any instant" guarantee
 * absolute rather than best-effort. (The planner should still avoid
 * generating collisions in the first place — that's a separate, planner-
 * side quality fix, not a substitute for this invariant.)
 *
 * Algorithm: sort by start (stable — equal starts keep the track's item
 * order) and sweep left to right, tracking only the single currently-active
 * "winner". Whenever the next caption's start falls before the active
 * winner's end, the two overlap and the *later-starting* one wins outright:
 * - if the winner still has positive duration before the overlap begins, its
 *   end is clipped down to the challenger's start (this is the pre-existing,
 *   correct behaviour for offset overlaps like nested "Morning.");
 * - if clipping would leave zero or negative duration (the identical-range
 *   case, or any run of 3+ captions all starting no later than the current
 *   winner's end), the winner is hidden outright instead of being reduced to
 *   a still-mounted, zero-length Sequence.
 * The challenger then becomes the new active winner, so a caption spanning
 * two or more later captions (caption_26 above) gets clipped again by
 * whichever of them turns out to still be active when its own overlap is
 * checked — the sweep naturally cascades instead of only ever comparing
 * strictly-adjacent pairs.
 *
 * Tie-break rationale ("most recent start wins"): the later-starting
 * caption is the more specific/nested one in every real case seen so far
 * (a short span starting partway through a longer one, or a fresh caption
 * beginning exactly when a stale one should have ended) — it's the one a
 * viewer is meant to be reading *now*. Preferring it over "longest wins" or
 * z-order means a caption never disappears the instant a new one begins,
 * which is what a viewer expects; the tradeoff is that a long caption that
 * legitimately spans a short interruption loses that whole interruption's
 * width rather than reappearing after it (unchanged from the original
 * fix's tradeoff).
 */
/**
 * The frame window a timeline item occupies, as Remotion's `<Sequence>` wants
 * it: `from` inclusive, `from + durationInFrames` exclusive.
 *
 * Both edges are rounded from ABSOLUTE times so that the exclusive end of one
 * item and the `from` of the next are literally the same expression whenever
 * they abut on the timeline — they cannot disagree. Rounding the *length*
 * instead (`round((end - start) * fps)`) rounds the offset and the span
 * independently, and both roundings can go up at once — start 2725.5 -> 2726
 * with span 1.9 -> 2 gives an exclusive end of 2728, overrunning a neighbour
 * that starts at frame 2727 by one frame. At 30fps that is a 33ms flash of two
 * stacked captions, which is exactly what shipped in the 2min reel at frames
 * 2726 and 3178.
 *
 * `extendSeconds` is the crossfade OUT extension, which is *meant* to overlap
 * the next item and so is added after the adjacency-safe span is computed.
 *
 * There is deliberately NO `Math.max(1, ...)` floor here. A span shorter than
 * half a frame (33ms at 30fps) rounds to zero frames, and flooring it to one
 * borrows that frame from the neighbour — the same "resurrect the loser for
 * exactly one frame" bug captionEndOverrides exists to prevent, one layer
 * down. Callers skip items whose window is empty; an item that occupies no
 * frames renders nothing.
 */
export function sequenceWindow(
  startSeconds: number,
  endSeconds: number,
  extendSeconds: number,
  fps: number,
): { from: number; durationInFrames: number } {
  const from = Math.round(startSeconds * fps);
  const to = Math.round(endSeconds * fps);
  return {
    from,
    durationInFrames: to - from + Math.round(extendSeconds * fps),
  };
}

export function captionEndOverrides(items: readonly Item[]): {
  overrides: Map<string, number>;
  hidden: Set<string>;
} {
  const overrides = new Map<string, number>();
  const hidden = new Set<string>();
  const captions = items
    .filter((it) => it.type === "caption")
    .slice()
    .sort((a, b) => a.start - b.start);

  // Clip only WITHIN a band. This rule exists so two captions never pile up on
  // top of each other, which is a position problem, not a timing one: captions
  // parked on different rows cannot collide, so one must not be allowed to cut
  // the other short. Without this, holding a caption on screen past its words
  // (a stat that lingers while the narration continues below it) is impossible
  // — the next caption silently truncates it the instant it starts.
  //
  // Bands are bucketed rather than compared exactly so that a few px of drift
  // still counts as the same row. A project where every caption shares one
  // transform collapses to a single bucket and behaves exactly as before.
  const bandOf = (it: Item): number =>
    Math.round((((it as { transform?: { y?: number } }).transform?.y ?? 0) as number) / 50);

  const activeByBand = new Map<number, { id: string; start: number; end: number }>();

  for (const cur of captions) {
    const band = bandOf(cur);
    const prev = activeByBand.get(band);
    const activeId = prev?.id ?? null;
    const activeStart = prev?.start ?? 0;
    const activeEnd = prev?.end ?? -Infinity;
    if (activeId !== null && cur.start < activeEnd) {
      const clippedEnd = Math.max(activeStart, cur.start);
      if (clippedEnd <= activeStart) {
        hidden.add(activeId);
      } else {
        overrides.set(activeId, clippedEnd);
      }
    }
    // `cur` becomes the new tail of ITS band regardless of whether it just won
    // an overlap — a caption that wins against its predecessor can still be
    // clipped or hidden by the one that comes after it.
    activeByBand.set(band, { id: cur.id, start: cur.start, end: cur.end });
  }

  return { overrides, hidden };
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
  /**
   * Render on transparency instead of the black plate.
   *
   * Exists for the HDR path: Chromium composites to an 8-bit SDR framebuffer,
   * so routing HDR footage through it destroys the HLG transfer no matter how
   * the output is tagged. The way out is to never send the footage through
   * here — cut and scale the 10-bit original in ffmpeg, render ONLY the
   * overlays on alpha, and composite the two. That requires this plate to be
   * transparent, otherwise the overlay pass lays black over the whole frame.
   */
  transparent?: boolean;
}> = ({ project, assets, transparent }) => {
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
      <AbsoluteFill
        style={{
          backgroundColor: transparent ? "transparent" : "#000000",
          /**
           * Composition-relative viewport units.
           *
           * CSS vw/vh resolve against the BROWSER viewport, never the
           * composition, and a Remotion scale transform does not change that.
           * At export the headless viewport equals the composition, so "20vw"
           * is 216px on a 1080 frame — but the editor Player sits in a window
           * of some other width, where the same rule gives a different size
           * RELATIVE TO THE FRAME. Presets sized in vw therefore measured
           * correctly in the export while bursting out of the preview.
           *
           * These are the composition's own 1% units, so
           * calc(20 * var(--vw)) means what 20vw was always meant to say.
           */
          ["--vw"]: `${project.width / 100}px`,
          ["--vh"]: `${project.height / 100}px`,
        } as React.CSSProperties}
      >
        {orderedTracks.map((track) => {
          // Track-level hide: skip the whole track (items absent from render).
          const t = track as typeof track & { hidden?: boolean; muted?: boolean };
          if (t.hidden) return null;
          // See captionEndOverrides doc above: guarantees at most one
          // caption is mounted at any instant within this track, either by
          // clipping an overlapping caption's end back to where the next one
          // starts, or — when clipping would leave zero/negative duration
          // (e.g. two captions sharing an identical range) — hiding it
          // outright rather than let it render for the renderer's 1-frame
          // duration floor.
          const capState = captionEndOverrides(track.items);
          return track.items.map((rawItem) => {
            if (rawItem.type === "caption" && capState.hidden.has(rawItem.id)) {
              return null;
            }
            // Track-level mute: force audible items to volume 0 for this track.
            const item =
              t.muted && (rawItem.type === "video" || rawItem.type === "audio")
                ? ({ ...rawItem, volume: 0 } as Item)
                : rawItem;
            const effectiveEnd =
              item.type === "caption"
                ? (capState.overrides.get(item.id) ?? item.end)
                : item.end;
            // Original on-timeline length (excludes crossfade extension) — the
            // transition renderer measures its OUT dissolve against this.
            const contentDurationSeconds = effectiveEnd - item.start;
            // Wave 16-Q1: a crossfade OUT extends the Sequence window so the
            // outgoing clip lingers over the incoming one (true cross-dissolve).
            const { from, durationInFrames } = sequenceWindow(
              item.start,
              effectiveEnd,
              outExtendSeconds(item),
              fps,
            );
            // Occupies no whole frame — see sequenceWindow. Rendering it would
            // have to steal a frame from its neighbour.
            if (durationInFrames <= 0) return null;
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
