"use client";
import * as React from "react";
import { AbsoluteFill } from "remotion";
import { Thumbnail } from "@remotion/player";
import { renderPreset, type PresetDef } from "@lyra/compositions";
import type { ProjectStyle } from "@lyra/timeline";

/**
 * Live rendered preset thumbnails for the browser.
 *
 * `PresetThumbComposition` is the tiny Remotion component `<Thumbnail>` mounts:
 * it renders `renderPreset(name, defaultProps, { style })` inside an
 * AbsoluteFill at the preset's `previewFrame` — the same code path the timeline
 * uses, so the card looks exactly like the added clip, style-aware.
 *
 * `PresetThumb` wraps it with:
 *   - IntersectionObserver lazy-mount (only render Thumbnails in/near view),
 *   - React.memo (never re-render on parent state churn),
 * so a 26-card grid stays cheap.
 */

type ThumbInput = {
  presetName: string;
  props: Record<string, unknown>;
  style?: ProjectStyle;
};

/** The composition passed to <Thumbnail>. Receives the input props above. */
export const PresetThumbComposition: React.FC<ThumbInput> = ({
  presetName,
  props,
  style,
}) => {
  const node = renderPreset(presetName, props, style ? { style } : undefined);
  return (
    <AbsoluteFill
      style={{ backgroundColor: style?.colors.background ?? "#0a0a0f" }}
    >
      {node}
    </AbsoluteFill>
  );
};

const CANVAS_W = 1920;
const CANVAS_H = 1080;
const FPS = 30;

function PresetThumbInner({
  def,
  style,
}: {
  def: PresetDef;
  style?: ProjectStyle;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [visible, setVisible] = React.useState(false);

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (visible) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);

  const inputProps = React.useMemo<ThumbInput>(
    () => ({ presetName: def.name, props: def.defaultProps, style }),
    [def, style],
  );

  return (
    <div
      ref={ref}
      className="relative aspect-video w-full overflow-hidden rounded-md bg-zinc-950"
    >
      {visible ? (
        <Thumbnail
          component={
            PresetThumbComposition as React.FC<Record<string, unknown>>
          }
          inputProps={inputProps as unknown as Record<string, unknown>}
          compositionWidth={CANVAS_W}
          compositionHeight={CANVAS_H}
          frameToDisplay={def.previewFrame}
          durationInFrames={Math.max(1, Math.round(def.durationHint * FPS))}
          fps={FPS}
          style={{ width: "100%", height: "100%" }}
        />
      ) : (
        <div className="h-full w-full animate-pulse bg-zinc-800/50" />
      )}
    </div>
  );
}

/** Memoized so grid re-renders (e.g. hover on siblings) don't re-render thumbs. */
export const PresetThumb = React.memo(PresetThumbInner);
