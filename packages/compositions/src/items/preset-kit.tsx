import React from "react";
import {
  spring,
  useCurrentFrame,
  useVideoConfig,
  interpolate,
  random,
  Img,
  Video,
  OffthreadVideo,
  getRemotionEnvironment,
} from "remotion";
import type { AssetRef } from "../types.js";
import { useLyra } from "../lyra-context.js";

/**
 * Shared toolkit for the designed preset library (Wave 6, Agent C).
 *
 * Everything here is deterministic (Remotion `random(seed)` only — never
 * Math.random), fractional-fps safe (all timing derived from `fps`), and
 * strict-clean. Presets compose these primitives so the animation vocabulary
 * (staggered entrances, overshoot springs, easing variety, hairline draws) is
 * consistent and reads as "designed".
 */

/* -------------------------------------------------------------------------- */
/* Prop readers                                                               */
/* -------------------------------------------------------------------------- */

export type Props = Record<string, unknown>;

export function str(p: Props, key: string, fb: string): string {
  const v = p[key];
  return typeof v === "string" ? v : fb;
}
export function num(p: Props, key: string, fb: number): number {
  const v = p[key];
  return typeof v === "number" && Number.isFinite(v) ? v : fb;
}
export function optStr(p: Props, key: string): string | undefined {
  const v = p[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
/** Read an array of strings (e.g. bullet lists). Falls back cleanly. */
export function strList(p: Props, key: string, fb: string[]): string[] {
  const v = p[key];
  if (Array.isArray(v)) {
    const out = v.filter((x): x is string => typeof x === "string");
    if (out.length > 0) return out;
  }
  return fb;
}
/** Read an array of asset ids (usesAssets presets). */
export function assetIds(p: Props): string[] {
  const v = p["assetIds"];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return [];
}
/** Read a single asset id (`assetId`, or first of `assetIds`). */
export function assetId(p: Props): string | undefined {
  const v = p["assetId"];
  if (typeof v === "string" && v.length > 0) return v;
  return assetIds(p)[0];
}
/** The i-th asset id from `assetIds` (undefined past the end). */
export function assetIdAt(p: Props, i: number): string | undefined {
  return assetIds(p)[i];
}
/** Read a boolean prop with a fallback. */
export function bool(p: Props, key: string, fb: boolean): boolean {
  const v = p[key];
  return typeof v === "boolean" ? v : fb;
}

/* -------------------------------------------------------------------------- */
/* Spring / easing helpers                                                    */
/* -------------------------------------------------------------------------- */

const SPRINGS = {
  /** Gentle settle, no overshoot — for fades & big titles. */
  smooth: { damping: 200, stiffness: 100, mass: 1 },
  /** Snappy with a touch of overshoot — chips, badges, small elements. */
  pop: { damping: 12, stiffness: 180, mass: 0.7 },
  /** Aggressive slam with overshoot — statement words. */
  slam: { damping: 10, stiffness: 220, mass: 0.9 },
  /** Slidey, minimal overshoot — panels & lower thirds. */
  slide: { damping: 18, stiffness: 120, mass: 0.9 },
} as const;

export type SpringName = keyof typeof SPRINGS;

/** A delayed spring 0..1 using one of the named configs. */
export function useEnter(delayFrames = 0, kind: SpringName = "slide"): number {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({
    frame: frame - delayFrames,
    fps,
    config: SPRINGS[kind],
  });
}

/** Delay in frames from a delay expressed in seconds (fps-safe). */
export function d(seconds: number, fps: number): number {
  return Math.round(seconds * fps);
}

/** Ease a value with a clamped interpolate (avoids overshoot leaking out). */
export function ease(
  v: number,
  inRange: readonly [number, number],
  outRange: readonly [number, number],
): number {
  return interpolate(v, inRange, outRange, {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
}

/**
 * A "count up" number. Uses a smooth (no-overshoot) spring so the value never
 * exceeds the target, then rounds. Deterministic and fps-safe.
 */
export function useCountUp(target: number, delayFrames = 0): number {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = spring({
    frame: frame - delayFrames,
    fps,
    config: { damping: 200, stiffness: 45, mass: 1 },
  });
  return Math.round(interpolate(t, [0, 1], [0, target]));
}

/* -------------------------------------------------------------------------- */
/* Typography tokens                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Font stacks. Kept as CSS stacks (per the ProjectStyle contract fonts are CSS
 * stacks, no font loading) with strong fallbacks so they render on the headless
 * host and in any browser. `serif`/`script` are used by the elegant presets.
 */
export const FONT = {
  sans: "'Segoe UI', 'Helvetica Neue', Inter, Arial, sans-serif",
  sansTight: "'Segoe UI', 'Helvetica Neue', Inter, Arial, sans-serif",
  serif: "Georgia, 'Times New Roman', 'Palatino Linotype', serif",
  serifDisplay: "'Palatino Linotype', Georgia, 'Times New Roman', serif",
  mono: "'SF Mono', 'Consolas', 'Courier New', monospace",
  script:
    "'Segoe Script', 'Brush Script MT', 'Snell Roundhand', 'Palatino Linotype', cursive",
} as const;

/** Letter-spacing for all-caps labels (optical, tightens as size grows). */
export function capsTracking(fontSize: number): number {
  return Math.max(0.5, fontSize * 0.08);
}

/* -------------------------------------------------------------------------- */
/* Elevation / shadow tokens                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Soft, layered shadows (two stacked shadows read more natural than one). These
 * give preset cards the quiet depth of the Vyra screenshots without looking
 * heavy. `tint` lets a card cast a faint accent-colored glow.
 */
export const SHADOW = {
  card: "0 18px 40px rgba(0,0,0,0.34), 0 3px 10px rgba(0,0,0,0.24)",
  chip: "0 6px 16px rgba(0,0,0,0.28)",
  text: "0 2px 18px rgba(0,0,0,0.45)",
} as const;

/** An accent-tinted card glow, e.g. `accentGlow(accent)`. */
export function accentGlow(accent: string): string {
  return `0 20px 44px rgba(0,0,0,0.34), 0 0 0 1px ${hexA(accent, 0.16)}, 0 8px 34px ${hexA(accent, 0.22)}`;
}

/* -------------------------------------------------------------------------- */
/* Small drawn primitives                                                     */
/* -------------------------------------------------------------------------- */

/** A hairline rule that "draws in" left-to-right (SVG-free, transform origin). */
export const DrawRule: React.FC<{
  progress: number;
  color: string;
  height?: number;
  width?: number | string;
  align?: "left" | "center";
}> = ({ progress, color, height = 2, width = 120, align = "left" }) => (
  <div
    style={{
      width,
      height,
      background: color,
      transform: `scaleX(${ease(progress, [0, 1], [0, 1])})`,
      transformOrigin: align === "center" ? "center" : "left center",
      borderRadius: height,
    }}
  />
);

/** An accent "chip" / kicker label in caps. */
export const Kicker: React.FC<{
  label: string;
  color: string;
  fontFamily: string;
  filled?: boolean;
  fontSize?: number;
}> = ({ label, color, fontFamily, filled = false, fontSize = 22 }) => (
  <div
    style={{
      display: "inline-block",
      fontFamily,
      fontSize,
      fontWeight: 700,
      letterSpacing: capsTracking(fontSize),
      textTransform: "uppercase",
      color: filled ? "#0a0a0e" : color,
      background: filled ? color : "transparent",
      padding: filled ? "6px 14px" : 0,
      borderRadius: filled ? 6 : 0,
    }}
  >
    {label}
  </div>
);

/**
 * A designed surface card — the base slab most info-card / panel presets sit on.
 * Frosted dark by default, with a hairline top highlight and layered shadow so
 * it reads as an intentional surface rather than a plain rectangle.
 */
export const Card: React.FC<{
  style?: React.CSSProperties;
  accent?: string;
  glow?: boolean;
  children?: React.ReactNode;
}> = ({ style, accent = "#8b5cf6", glow = false, children }) => (
  <div
    style={{
      position: "relative",
      background:
        "linear-gradient(180deg, rgba(28,28,36,0.92), rgba(16,16,22,0.94))",
      border: `1px solid ${hexA("#ffffff", 0.08)}`,
      borderRadius: 20,
      boxShadow: glow ? accentGlow(accent) : SHADOW.card,
      overflow: "hidden",
      ...style,
    }}
  >
    {/* top hairline highlight */}
    <div
      style={{
        position: "absolute",
        insetInline: 0,
        top: 0,
        height: 1,
        background: `linear-gradient(90deg, transparent, ${hexA("#ffffff", 0.22)}, transparent)`,
      }}
    />
    {children}
  </div>
);

/* -------------------------------------------------------------------------- */
/* Resolved palette (style-aware)                                             */
/* -------------------------------------------------------------------------- */

/** Everything a preset needs to look style-aware, resolved once. */
export interface Palette {
  accent: string;
  heading: string;
  body: string;
  text: string;
  /** A muted variant of `text` for secondary copy. */
  muted: string;
  /** Whether the resolved background is light (for on-card contrast decisions). */
  lightBg: boolean;
}

/** Relative luminance of a hex color (0 dark .. 1 light); non-hex → 0. */
export function luminance(color: string): number {
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(color.trim());
  if (!m) return 0;
  let hex = m[1] ?? "";
  if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/* -------------------------------------------------------------------------- */
/* Asset embedding (usesAssets presets)                                       */
/* -------------------------------------------------------------------------- */

/**
 * Internal asset image — resolves an assetId from the Lyra context asset map and
 * renders it, or a designed "pick an asset" placeholder slab when unset/missing.
 * Static preset code reuses the same rendering strategy as dynamic-mg.
 */
export const PresetImg: React.FC<{
  assetId?: string;
  radius?: number;
  style?: React.CSSProperties;
  label?: string;
  accent?: string;
}> = ({ assetId, radius = 0, style, label = "Pick an image", accent = "#8b5cf6" }) => {
  const lyra = useLyra();
  const asset: AssetRef | undefined = assetId ? lyra?.assets[assetId] : undefined;
  if (!asset) {
    return <AssetSlab radius={radius} style={style} label={label} accent={accent} />;
  }
  return (
    <Img
      src={asset.src}
      style={{
        width: "100%",
        height: "100%",
        objectFit: "cover",
        borderRadius: radius,
        display: "block",
        ...style,
      }}
    />
  );
};

/** Internal asset video — OffthreadVideo when rendering, Video in the player. */
export const PresetVideo: React.FC<{
  assetId?: string;
  radius?: number;
  style?: React.CSSProperties;
  label?: string;
  accent?: string;
}> = ({ assetId, radius = 0, style, label = "Pick a clip", accent = "#8b5cf6" }) => {
  const lyra = useLyra();
  const asset: AssetRef | undefined = assetId ? lyra?.assets[assetId] : undefined;
  if (!asset) {
    return <AssetSlab radius={radius} style={style} label={label} accent={accent} />;
  }
  const common = {
    src: asset.src,
    muted: true,
    style: {
      width: "100%",
      height: "100%",
      objectFit: "cover" as const,
      borderRadius: radius,
      display: "block",
      ...style,
    },
  };
  if (getRemotionEnvironment().isRendering) return <OffthreadVideo {...common} />;
  return <Video {...common} pauseWhenBuffering />;
};

/**
 * Designed placeholder for an unset asset slot. Reads as intentional: a soft
 * tonal slab, a dashed frame, a plus glyph and helpful copy — never raw.
 */
export const AssetSlab: React.FC<{
  radius?: number;
  style?: React.CSSProperties;
  label?: string;
  accent?: string;
}> = ({ radius = 12, style, label = "Pick an asset", accent = "#8b5cf6" }) => (
  <div
    style={{
      width: "100%",
      height: "100%",
      borderRadius: radius,
      background:
        "linear-gradient(135deg, rgba(255,255,255,0.06), rgba(255,255,255,0.02))",
      border: `2px dashed ${hexA(accent, 0.5)}`,
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      gap: 10,
      color: hexA("#ffffff", 0.6),
      ...style,
    }}
  >
    <div
      style={{
        width: 42,
        height: 42,
        borderRadius: 999,
        border: `2px solid ${hexA(accent, 0.7)}`,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: 26,
        lineHeight: 1,
        color: accent,
        fontWeight: 300,
      }}
    >
      +
    </div>
    <div
      style={{
        fontFamily: FONT.sans,
        fontSize: 16,
        fontWeight: 600,
        letterSpacing: 1.5,
        textTransform: "uppercase",
      }}
    >
      {label}
    </div>
  </div>
);

/* -------------------------------------------------------------------------- */
/* Color utilities                                                            */
/* -------------------------------------------------------------------------- */

/** Add alpha to a #rrggbb / #rgb color; passes through non-hex untouched. */
export function hexA(color: string, alpha: number): string {
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(color.trim());
  if (!m) return color;
  let hex = m[1] ?? "";
  if (!hex) return color;
  if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${clamp01(alpha)})`;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

/** Deterministic particle field for confetti (Remotion random only). */
export interface Particle {
  x: number;
  y0: number;
  color: string;
  size: number;
  rot: number;
  drift: number;
  delay: number;
}
export function makeParticles(
  seed: string,
  count: number,
  palette: string[],
): Particle[] {
  const out: Particle[] = [];
  const fallbackColor = palette[0] ?? "#ffffff";
  for (let i = 0; i < count; i++) {
    out.push({
      x: random(`${seed}-x-${i}`) * 100,
      y0: -10 - random(`${seed}-y-${i}`) * 20,
      color:
        palette[Math.floor(random(`${seed}-c-${i}`) * palette.length)] ??
        fallbackColor,
      size: 8 + random(`${seed}-s-${i}`) * 12,
      rot: random(`${seed}-r-${i}`) * 360,
      drift: (random(`${seed}-d-${i}`) - 0.5) * 40,
      delay: random(`${seed}-t-${i}`) * 0.4,
    });
  }
  return out;
}
