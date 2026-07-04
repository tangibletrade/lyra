"use client";
import * as React from "react";
import { AbsoluteFill } from "remotion";
import { Thumbnail } from "@remotion/player";
import { MotionGraphicRuntime } from "@lyra/compositions";
import type { ProjectStyle } from "@lyra/timeline";
import type { CommunityPreset } from "@/lib/trends-client";

/**
 * Live rendered thumbnails for TRENDING (community) presets. Unlike
 * preset-thumb.tsx (which renders a NAMED registry preset via renderPreset),
 * these presets are dynamic TSX `code`, so we render them through
 * `MotionGraphicRuntime` — the exact runtime the timeline + export use
 * (sucrase-compiled, error-boundaried) — inside a <Thumbnail>. This mirrors how
 * MotionGraphicItemView dispatches `item.code`.
 */

type ThumbInput = {
  code: string;
  props: Record<string, unknown>;
  style?: ProjectStyle;
};

const CANVAS_W = 1080;
const CANVAS_H = 1920;
const FPS = 30;

const PROJECT = {
  id: "trending-preview",
  name: "Trending Preview",
  fps: FPS,
  width: CANVAS_W,
  height: CANVAS_H,
};

/** The composition <Thumbnail> mounts: the dynamic runtime at previewFrame. */
export const CommunityThumbComposition: React.FC<ThumbInput> = ({
  code,
  props,
  style,
}) => {
  return (
    <AbsoluteFill
      style={{ backgroundColor: style?.colors.background ?? "#0a0a0f" }}
    >
      <MotionGraphicRuntime
        itemId="trending-thumb"
        code={code}
        props={props}
        assets={{}}
        project={PROJECT}
        style={style}
      />
    </AbsoluteFill>
  );
};

function CommunityThumbInner({
  preset,
  style,
}: {
  preset: CommunityPreset;
  style?: ProjectStyle;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [visible, setVisible] = React.useState(false);

  React.useEffect(() => {
    const el = ref.current;
    if (!el || visible) return;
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
    () => ({ code: preset.code, props: preset.defaultProps ?? {}, style }),
    [preset.code, preset.defaultProps, style],
  );

  const duration = Math.max(1, Math.round(preset.durationHint * FPS));
  const frameToDisplay = Math.min(
    duration - 1,
    Math.max(0, Math.round(preset.previewFrame)),
  );

  return (
    <div
      ref={ref}
      className="relative aspect-[9/16] w-full overflow-hidden rounded-md bg-zinc-950"
    >
      {visible ? (
        <Thumbnail
          component={
            CommunityThumbComposition as React.FC<Record<string, unknown>>
          }
          inputProps={inputProps as unknown as Record<string, unknown>}
          compositionWidth={CANVAS_W}
          compositionHeight={CANVAS_H}
          frameToDisplay={frameToDisplay}
          durationInFrames={duration}
          fps={FPS}
          style={{ width: "100%", height: "100%" }}
        />
      ) : (
        <div className="h-full w-full animate-pulse bg-zinc-800/50" />
      )}
    </div>
  );
}

export const CommunityThumb = React.memo(CommunityThumbInner);
