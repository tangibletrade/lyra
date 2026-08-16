import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import {
  interpolateKeyframes,
  interpolateMaskPoints,
  type Effect,
  type Item,
  type Mask,
  type Transform,
} from "@lyra/timeline";
import { applyEffects } from "./effects/apply.js";
import { transitionStyleAt } from "./transitions.js";

/**
 * Shared wrapper that turns any timeline item into a positioned, animated,
 * effected, masked layer. Applied order (per ARCHITECTURE.md):
 *   1. keyframe-driven values (evaluated at item-local time)
 *   2. static transform (x/y absolute from top-left, scale, rotation, opacity)
 *   3. effects (CSS filter string + overlay divs)
 *   4. mask (clip-path / webkit-mask, feather via blur)
 *
 * Canvas coords: x/y are offsets in project pixels from the top-left of the
 * canvas; the item content box is centered then translated so that transforms
 * read intuitively (0,0 = centered). Scale/rotation pivot on the item center.
 */

interface RenderItemProps {
  item: Item;
  /** Project fps, to convert frame → item-local seconds. */
  fps: number;
  /**
   * The item's ORIGINAL on-timeline length in seconds (item.end - item.start),
   * i.e. excluding any crossfade Sequence-window extension. Boundary transitions
   * are measured against this so the OUT dissolve lands exactly on the cut.
   */
  contentDurationSeconds?: number;
  children: React.ReactNode;
}

function hasTransform(
  item: Item,
): item is Item & { transform: Transform } {
  return "transform" in item && (item as { transform?: unknown }).transform != null;
}

/** Resolve a numeric property at item-local time, falling back to static. */
function kf(
  item: Item,
  property: string,
  localTime: number,
  fallback: number,
): number {
  const v = interpolateKeyframes(item.keyframes, property, localTime);
  return v ?? fallback;
}

/** Build the transform used for positioning/scale/rotation. */
function computeTransform(
  item: Item,
  localTime: number,
): { transform: Transform } {
  const base: Transform = hasTransform(item)
    ? item.transform
    : { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 };

  return {
    transform: {
      x: kf(item, "transform.x", localTime, base.x),
      y: kf(item, "transform.y", localTime, base.y),
      scale: kf(item, "transform.scale", localTime, base.scale),
      rotation: kf(item, "transform.rotation", localTime, base.rotation),
      // opacity may be keyed via "transform.opacity" or "opacity"
      opacity:
        interpolateKeyframes(item.keyframes, "transform.opacity", localTime) ??
        interpolateKeyframes(item.keyframes, "opacity", localTime) ??
        base.opacity,
    },
  };
}

/** Resolve keyframed effect params at item-local time. */
function resolveEffects(item: Item, localTime: number): Effect[] {
  if (item.effects.length === 0) return [];
  return item.effects.map((fx) => {
    let params = fx.params;
    let touched = false;
    const next: Record<string, number | string | boolean> = { ...fx.params };
    for (const key of Object.keys(fx.params)) {
      const prop = `effect:${fx.name}.${key}`;
      const v = interpolateKeyframes(item.keyframes, prop, localTime);
      if (v !== undefined) {
        next[key] = v;
        touched = true;
      }
    }
    if (touched) params = next;
    return { ...fx, params };
  });
}

/** Build a CSS clip-path / mask style for the item's mask. */
function maskStyle(mask: Mask, localTime: number): React.CSSProperties {
  const feather =
    interpolateKeyframes(mask.keyframes, "mask.feather", localTime) ??
    mask.feather;

  // Resolve the contour at this instant: an animated pointTrack wins when
  // present, otherwise fall back to the static mask.points (identical to
  // today's behavior when no track exists).
  const pts = interpolateMaskPoints(mask.pointTrack, localTime) ?? mask.points;

  // Points are treated as fractions (0..1) of the item box when present.
  const style: React.CSSProperties = {};
  if (mask.shape === "rect") {
    const [p0, p1] = boundsFromPoints(pts);
    const inset = `inset(${p0.y * 100}% ${(1 - p1.x) * 100}% ${
      (1 - p1.y) * 100
    }% ${p0.x * 100}%)`;
    style.clipPath = mask.inverted ? undefined : inset;
    if (mask.inverted) {
      // Approximate inversion: mask the complement via radial isn't exact for
      // rects; fall back to no-op clip and dim (documented limitation).
      style.clipPath = inset;
    }
  } else if (mask.shape === "ellipse") {
    const [p0, p1] = boundsFromPoints(pts);
    const cx = ((p0.x + p1.x) / 2) * 100;
    const cy = ((p0.y + p1.y) / 2) * 100;
    const rx = ((p1.x - p0.x) / 2) * 100;
    const ry = ((p1.y - p0.y) / 2) * 100;
    const grad = mask.inverted
      ? `radial-gradient(ellipse ${rx}% ${ry}% at ${cx}% ${cy}%, transparent 0%, transparent 99%, black 100%)`
      : `radial-gradient(ellipse ${rx}% ${ry}% at ${cx}% ${cy}%, black 0%, black 99%, transparent 100%)`;
    (style as Record<string, unknown>).WebkitMaskImage = grad;
    (style as Record<string, unknown>).maskImage = grad;
  } else if (mask.shape === "path" && pts && pts.length >= 3) {
    const poly = pts
      .map((pt) => `${pt.x * 100}% ${pt.y * 100}%`)
      .join(", ");
    style.clipPath = `polygon(${poly})`;
  }

  if (feather > 0) {
    // Feather via blur on the masked wrapper.
    style.filter = `${style.filter ? style.filter + " " : ""}blur(${feather}px)`;
  }
  return style;
}

function boundsFromPoints(
  points: { x: number; y: number }[] | undefined,
): [{ x: number; y: number }, { x: number; y: number }] {
  if (!points || points.length < 2) {
    return [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ];
  }
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  return [
    { x: Math.min(...xs), y: Math.min(...ys) },
    { x: Math.max(...xs), y: Math.max(...ys) },
  ];
}

export const RenderItem: React.FC<RenderItemProps> = ({
  item,
  fps,
  contentDurationSeconds,
  children,
}) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  // item-local time in seconds (frame counts from the Sequence's `from`).
  const localTime = frame / fps;

  const { transform } = computeTransform(item, localTime);
  const effects = resolveEffects(item, localTime);
  const { filter, overlays, chromatic, svgFilters } = applyEffects(effects, item.id);

  // Wave 16-Q1: boundary transition CSS (opacity/clip-path/transform/filter)
  // around the item's edges. contentDuration excludes any crossfade extension.
  const contentDuration =
    contentDurationSeconds ?? Math.max(item.end - item.start, 1 / fps);
  const trans = transitionStyleAt(item, localTime, contentDuration, {
    width,
    height,
  });

  const outerStyle: React.CSSProperties = {
    justifyContent: "center",
    alignItems: "center",
  };

  // Compose transition transform (e.g. push-up translateY) AFTER the item's own
  // transform so both apply; compose filters; multiply opacity.
  const baseTransform = `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale}) rotate(${transform.rotation}deg)`;
  const composedTransform = trans.style.transform
    ? `${baseTransform} ${trans.style.transform}`
    : baseTransform;
  const composedFilter = [filter || "", trans.style.filter || ""]
    .filter(Boolean)
    .join(" ");

  const boxStyle: React.CSSProperties = {
    position: "absolute",
    width,
    height,
    left: 0,
    top: 0,
    transform: composedTransform,
    transformOrigin: "center center",
    opacity: transform.opacity * trans.opacityFactor,
    filter: composedFilter || undefined,
    clipPath: trans.style.clipPath,
    // CSS mix-blend-mode for visual items ("normal"/undefined => no blending).
    mixBlendMode:
      item.blendMode && item.blendMode !== "normal"
        ? (item.blendMode as React.CSSProperties["mixBlendMode"])
        : undefined,
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
  };

  const maskWrapStyle: React.CSSProperties = item.mask
    ? maskStyle(item.mask, localTime)
    : {};

  const content = (
    <div style={{ position: "relative", width, height }}>
      {/* Chromatic aberration: layered channel clones behind the main content. */}
      {chromatic && chromatic.offset > 0 && (
        <>
          <div
            style={{
              position: "absolute",
              inset: 0,
              filter: "url(#lyra-ca-r) saturate(0)",
              mixBlendMode: "screen",
              transform: `translate(${offsetX(chromatic)}px, ${offsetY(chromatic)}px)`,
            }}
          >
            {children}
          </div>
          <div
            style={{
              position: "absolute",
              inset: 0,
              mixBlendMode: "screen",
              transform: `translate(${-offsetX(chromatic)}px, ${-offsetY(chromatic)}px)`,
            }}
          >
            {children}
          </div>
        </>
      )}
      <div style={{ position: "absolute", inset: 0 }}>{children}</div>
      {overlays.map((o, i) => (
        <div key={i} style={o.style} />
      ))}
    </div>
  );

  return (
    <AbsoluteFill style={outerStyle}>
      {/* Wheels/vibrance SVG filter defs referenced by `filter`'s url(#id).
          Zero-size and only present when the item actually uses lift/gamma/
          gain/vibrance (see buildGradeSvgFilter's neutral short-circuit) —
          most items never render this node at all. One <svg> per graded
          item per frame; flagged as a perf item worth measuring on very
          large (100+ item) grade-heavy timelines, not yet load-tested here. */}
      {svgFilters.length > 0 && (
        <svg width={0} height={0} style={{ position: "absolute" }} aria-hidden="true">
          <defs
            dangerouslySetInnerHTML={{
              __html: svgFilters.map((f) => f.svgFilterXml).join(""),
            }}
          />
        </svg>
      )}
      <div style={boxStyle}>
        {Object.keys(maskWrapStyle).length > 0 ? (
          <div style={{ width, height, ...maskWrapStyle }}>{content}</div>
        ) : (
          content
        )}
      </div>
    </AbsoluteFill>
  );
};

function offsetX(c: { offset: number; angle: number }): number {
  return Math.cos((c.angle * Math.PI) / 180) * c.offset;
}
function offsetY(c: { offset: number; angle: number }): number {
  return Math.sin((c.angle * Math.PI) / 180) * c.offset;
}
