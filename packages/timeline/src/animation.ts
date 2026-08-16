import type { Easing, Keyframe, MaskPointSample } from "./schema.js";

/**
 * Keyframe interpolation — pure math, zero Remotion imports.
 *
 * Consumed by the timeline query layer and (later) the Remotion composition so
 * preview and export animate identically.
 */

/** Named easing presets expressed as cubic-bezier control points. */
export const EASING_PRESETS = {
  linear: [0, 0, 1, 1],
  easeIn: [0.42, 0, 1, 1],
  easeOut: [0, 0, 0.58, 1],
  easeInOut: [0.42, 0, 0.58, 1],
} as const satisfies Record<string, readonly [number, number, number, number]>;

function toBezier(easing: Easing): readonly [number, number, number, number] {
  if (Array.isArray(easing)) return easing;
  return EASING_PRESETS[easing] ?? EASING_PRESETS.linear;
}

/**
 * Solve a cubic-bezier easing y for a given x in [0,1].
 * Control points are (0,0), (x1,y1), (x2,y2), (1,1).
 * Uses Newton-Raphson with a bisection fallback (matches CSS timing behavior).
 */
export function cubicBezier(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x: number,
): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;

  // Bezier basis coefficients for x(t) and y(t).
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;

  const sampleX = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t: number) => ((ay * t + by) * t + cy) * t;
  const sampleDX = (t: number) => (3 * ax * t + 2 * bx) * t + cx;

  // Find t for the given x via Newton-Raphson.
  let t = x;
  for (let i = 0; i < 8; i++) {
    const xEst = sampleX(t) - x;
    if (Math.abs(xEst) < 1e-6) return sampleY(t);
    const dx = sampleDX(t);
    if (Math.abs(dx) < 1e-6) break;
    t -= xEst / dx;
  }

  // Bisection fallback.
  let lo = 0;
  let hi = 1;
  t = x;
  while (lo < hi) {
    const xEst = sampleX(t);
    if (Math.abs(xEst - x) < 1e-6) break;
    if (x > xEst) lo = t;
    else hi = t;
    t = (lo + hi) / 2;
  }
  return sampleY(t);
}

/** Apply an easing curve to a normalized progress fraction in [0,1]. */
export function applyEasing(easing: Easing, t: number): number {
  const [x1, y1, x2, y2] = toBezier(easing);
  return cubicBezier(x1, y1, x2, y2, t);
}

/**
 * Interpolate the value of `property` at `time` across the given keyframes.
 *
 * - Keyframes for other properties are ignored.
 * - Before the first keyframe: holds the first value.
 * - After the last keyframe: holds the last value.
 * - Between two keyframes: eased interpolation using the *later* keyframe's
 *   easing (the segment's outgoing easing), matching common editor semantics.
 *
 * Returns `undefined` when no keyframes exist for the property.
 */
export function interpolateKeyframes(
  keyframes: readonly Keyframe[],
  property: string,
  time: number,
): number | undefined {
  const kfs = keyframes
    .filter((k) => k.property === property)
    .sort((a, b) => a.time - b.time);

  if (kfs.length === 0) return undefined;
  const first = kfs[0]!;
  const last = kfs[kfs.length - 1]!;
  if (time <= first.time) return first.value;
  if (time >= last.time) return last.value;

  // Find the bracketing segment.
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]!;
    const b = kfs[i + 1]!;
    if (time >= a.time && time <= b.time) {
      const span = b.time - a.time;
      const frac = span === 0 ? 0 : (time - a.time) / span;
      const eased = applyEasing(b.easing, frac);
      return a.value + (b.value - a.value) * eased;
    }
  }
  return last.value;
}

/**
 * Interpolate an animated mask contour (`Mask.pointTrack`) at `time`.
 *
 * Semantics deliberately mirror `interpolateKeyframes`:
 * - `undefined`/empty track => `undefined` (caller falls back to `mask.points`).
 * - Before the first sample: holds the first sample's points.
 * - After the last sample: holds the last sample's points.
 * - Between two samples: `applyEasing(b.easing, frac)` then pairwise lerp of
 *   index i (samples are produced with a fixed point count and consistent
 *   winding/anchor upstream — see the engine's contour-resample.ts — so index
 *   i means the same thing on every sample).
 *
 * Unlike `interpolateKeyframes`, this runs per masked item per rendered
 * frame, so it does a single linear scan with NO `.filter()`/`.sort()`
 * prologue (samples are required to already be time-sorted; `setMask`
 * validates that on write) and allocates exactly one output array.
 */
export function interpolateMaskPoints(
  track: MaskPointSample[] | undefined,
  time: number,
): { x: number; y: number }[] | undefined {
  if (!track || track.length === 0) return undefined;

  const first = track[0]!;
  if (track.length === 1 || time <= first.time) return first.points;

  const last = track[track.length - 1]!;
  if (time >= last.time) return last.points;

  for (let i = 0; i < track.length - 1; i++) {
    const a = track[i]!;
    const b = track[i + 1]!;
    if (time >= a.time && time <= b.time) {
      const span = b.time - a.time;
      const frac = span === 0 ? 0 : (time - a.time) / span;
      const eased = applyEasing(b.easing, frac);
      const out = new Array<{ x: number; y: number }>(a.points.length);
      for (let j = 0; j < a.points.length; j++) {
        const pa = a.points[j]!;
        const pb = b.points[j]!;
        out[j] = { x: pa.x + (pb.x - pa.x) * eased, y: pa.y + (pb.y - pa.y) * eased };
      }
      return out;
    }
  }
  return last.points;
}
