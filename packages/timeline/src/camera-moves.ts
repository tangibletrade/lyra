/**
 * Eased camera gestures — the CapCut-style zooms.
 *
 * Deliberately NOT the same thing as `meme/punch-ins.ts`, which hard-snaps
 * between two framings with no ease and no return. That is a retention device:
 * the discontinuity is the point. These are gestures — they accelerate, they
 * settle, some of them overshoot — and they read as camera work rather than as
 * a cut. Both are useful; they are not interchangeable, and a snap where a
 * push was wanted looks like a glitch.
 *
 * Two rules everything here obeys:
 *
 *   - Scale is relative to the item's OWN base. A clip cover-fitted onto a
 *     vertical canvas already sits above 1, so animating to an absolute 1 would
 *     letterbox it mid-shot. (The same trap punch-ins documents.)
 *   - The move ends where the preset says it ends, never mid-gesture. A zoom
 *     cut off part-way reads as a mistake, so durations are clamped into the
 *     item rather than allowed to overrun it.
 */
import type { Easing, Keyframe } from "./schema.js";

/**
 * CapCut's default ease, near enough: a hard front-loaded deceleration. Most of
 * the distance is covered in the first third, which is what makes a push feel
 * driven rather than floaty. A symmetric easeInOut feels sleepy by comparison.
 */
const SNAP_OUT: Easing = [0.22, 1, 0.36, 1];
/** Gentler, for moves that run the whole shot and must not draw attention. */
const DRIFT: Easing = [0.4, 0, 0.6, 1];
/** Used before an overshoot so the approach has some weight behind it. */
const SNAP_IN: Easing = [0.5, 0, 0.75, 0];

export type CameraMove =
  | "punchIn"
  | "slowPush"
  | "pullBack"
  | "pulse"
  | "snapZoom"
  | "driftOut";

export interface CameraMoveOptions {
  /** Item length in seconds. The gesture is fitted inside it. */
  durationSeconds: number;
  /** The item's existing transform.scale. Everything is relative to this. */
  baseScale?: number;
  /** 0..2, where 1 is the house default. Scales how far the move travels. */
  intensity?: number;
  /** Seconds into the item to start. Clamped so the move still fits. */
  atSeconds?: number;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
const kf = (time: number, value: number, easing: Easing): Keyframe =>
  ({ property: "transform.scale", time: +time.toFixed(3), value: +value.toFixed(4), easing }) as Keyframe;

/**
 * Keyframes for one gesture, ready to hand to `writeKeyframes`.
 *
 * Returns an empty array rather than throwing when the item is too short for
 * the move to read — a 0.1s punch-in is a flicker, and silently doing nothing
 * is better than emitting a gesture nobody can see.
 */
export function cameraMoveKeyframes(
  move: CameraMove,
  opts: CameraMoveOptions,
): Keyframe[] {
  const dur = opts.durationSeconds;
  const base = opts.baseScale ?? 1;
  const k = clamp(opts.intensity ?? 1, 0, 2);
  if (!(dur > 0) || k === 0) return [];

  const at = clamp(opts.atSeconds ?? 0, 0, Math.max(0, dur));
  const rest = dur - at;

  switch (move) {
    case "punchIn": {
      // Fast in, then hold. The hold is what makes it read as a decision.
      const t = Math.min(0.28, rest * 0.45);
      if (t < 0.08) return [];
      return [kf(at, base, SNAP_OUT), kf(at + t, base * (1 + 0.18 * k), SNAP_OUT)];
    }
    case "slowPush": {
      // Runs the whole shot. Small enough that nobody clocks it moving.
      if (dur < 0.6) return [];
      return [kf(0, base, DRIFT), kf(dur, base * (1 + 0.09 * k), DRIFT)];
    }
    case "pullBack": {
      // Starts tight and opens up — a reveal.
      const t = Math.min(0.9, dur * 0.7);
      if (t < 0.2) return [];
      return [kf(0, base * (1 + 0.22 * k), SNAP_OUT), kf(t, base, SNAP_OUT)];
    }
    case "pulse": {
      // In and back on an impact. Short by definition.
      const up = Math.min(0.12, rest * 0.3);
      const down = Math.min(0.22, rest * 0.5);
      if (up < 0.04 || down < 0.06) return [];
      return [
        kf(at, base, SNAP_IN),
        kf(at + up, base * (1 + 0.14 * k), SNAP_OUT),
        kf(at + up + down, base, SNAP_OUT),
      ];
    }
    case "snapZoom": {
      // The aura-farming hit: drive in, overshoot, settle back. The overshoot
      // is the whole character — without it this is just a fast punchIn.
      const up = Math.min(0.16, rest * 0.34);
      const settle = Math.min(0.26, rest * 0.4);
      if (up < 0.05 || settle < 0.08) return [];
      const peak = base * (1 + 0.30 * k);
      const land = base * (1 + 0.20 * k);
      return [
        kf(at, base, SNAP_IN),
        kf(at + up, peak, SNAP_OUT),
        kf(at + up + settle, land, SNAP_OUT),
      ];
    }
    case "driftOut": {
      if (dur < 0.6) return [];
      return [kf(0, base * (1 + 0.09 * k), DRIFT), kf(dur, base, DRIFT)];
    }
  }
}

/** Human-facing catalogue, for a menu or an MCP tool. */
export const CAMERA_MOVES: Array<{ name: CameraMove; label: string; description: string }> = [
  { name: "punchIn",  label: "Punch in",  description: "Drives in fast and holds. Lands on a beat or a word." },
  { name: "slowPush", label: "Slow push", description: "Creeps in across the whole shot. Keeps a static frame alive." },
  { name: "pullBack", label: "Pull back", description: "Opens from tight to full — a reveal." },
  { name: "pulse",    label: "Pulse",     description: "In and straight back out, on an impact." },
  { name: "snapZoom", label: "Snap zoom", description: "Drives in, overshoots, settles. The showy one." },
  { name: "driftOut", label: "Drift out", description: "Eases gently outward. Calm, for an ending." },
];
