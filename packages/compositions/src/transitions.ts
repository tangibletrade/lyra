import type React from "react";
import type { Item, Transition, TransitionKind } from "@lyra/timeline";

/**
 * Wave 16-Q1 boundary-transition rendering.
 *
 * Each item may carry `transitionIn` (head edge) / `transitionOut` (tail edge)
 * of {kind, duration}. The compositions layer turns those into per-frame CSS on
 * the item wrapper (opacity / clip-path / transform / filter) around the item's
 * Sequence edges.
 *
 * Neighbour overlap: a `crossfade` needs BOTH the outgoing and the incoming
 * clip on screen at once. Timeline items normally abut (no overlap), so the
 * outgoing item's Sequence window is EXTENDED by the crossfade duration (see
 * `crossfadeExtendSeconds`) so it lingers over the incoming clip, and the
 * incoming clip ramps its opacity up over its `transitionIn`. During the
 * overlap the outgoing clip fades its opacity DOWN, giving a true cross-dissolve.
 * fade-black/wipe/push/blur are self-contained (they animate against the black
 * canvas backdrop) and need no window extension.
 */

const EASE = (t: number): number => {
  // smoothstep — gentle ease-in-out, deterministic, no deps.
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
};

/** How many extra seconds the item's Sequence must linger for its OUT edge. */
export function outExtendSeconds(item: Item): number {
  const t = itemTransition(item, "out");
  // Only crossfade lingers over the neighbour; others fade within the own window.
  return t && t.kind === "crossfade" ? t.duration : 0;
}

/** The transition on a given edge, if the item type carries one. */
export function itemTransition(
  item: Item,
  edge: "in" | "out",
): Transition | undefined {
  const key = edge === "in" ? "transitionIn" : "transitionOut";
  const t = (item as unknown as Record<string, unknown>)[key];
  return t as Transition | undefined;
}

export interface TransitionStyle {
  /** CSS to merge onto the item wrapper. */
  style: React.CSSProperties;
  /** Multiplier applied to the wrapper opacity (composes with keyframed opacity). */
  opacityFactor: number;
}

/**
 * Compute the transition-driven wrapper style at `localTime` (item-local
 * seconds, 0 = the item's own start). `contentDuration` is the item's ORIGINAL
 * on-timeline length in seconds (end-start), i.e. NOT including any crossfade
 * window extension — the OUT ramp is measured from that original tail so the
 * dissolve lands exactly on the cut.
 */
export function transitionStyleAt(
  item: Item,
  localTime: number,
  contentDuration: number,
  dims: { width: number; height: number },
): TransitionStyle {
  const inT = itemTransition(item, "in");
  const outT = itemTransition(item, "out");

  let opacityFactor = 1;
  const style: React.CSSProperties = {};

  // ---- IN edge: progress 0→1 over [0, dur] from the item start. ----
  if (inT) {
    const dur = Math.min(inT.duration, contentDuration);
    if (dur > 0 && localTime < dur) {
      const p = EASE(localTime / dur); // 0 at start → 1 when in-transition done
      applyEdge(inT.kind, p, "in", style, dims, (f) => (opacityFactor *= f));
    }
  }

  // ---- OUT edge ----
  if (outT) {
    if (outT.kind === "crossfade") {
      // Crossfade lingers PAST the cut: the item's Sequence window is extended
      // by `duration` (see outExtendSeconds), and A fades 1→0 across that
      // extension [contentDuration, contentDuration+duration] while the next
      // clip (which starts at the cut) fades 0→1 — both visible = true dissolve.
      const dur = outT.duration;
      if (dur > 0 && localTime > contentDuration) {
        const p = EASE(Math.min(1, (localTime - contentDuration) / dur));
        applyEdge("crossfade", p, "out", style, dims, (f) => (opacityFactor *= f));
      }
    } else {
      // Self-contained OUT: ramp over the item's own last `duration` seconds.
      const dur = Math.min(outT.duration, contentDuration);
      const startAt = contentDuration - dur;
      if (dur > 0 && localTime > startAt) {
        const p = EASE(Math.min(1, (localTime - startAt) / dur));
        applyEdge(outT.kind, p, "out", style, dims, (f) => (opacityFactor *= f));
      }
    }
  }

  return { style, opacityFactor };
}

/**
 * Apply one edge's transition at progress `p` (0 = fully "away", 1 = fully
 * "present" for IN; 0 = fully present, 1 = fully "gone" for OUT).
 */
function applyEdge(
  kind: TransitionKind,
  p: number,
  edge: "in" | "out",
  style: React.CSSProperties,
  dims: { width: number; height: number },
  mulOpacity: (f: number) => void,
): void {
  // Normalize to a "visibility" v: 1 = fully visible, 0 = fully hidden/away.
  const v = edge === "in" ? p : 1 - p;

  switch (kind) {
    case "crossfade":
    case "fade-black": {
      // Both dip opacity; fade-black reads as a dip to the black backdrop, and
      // crossfade dissolves against the lingering neighbour underneath.
      mulOpacity(v);
      break;
    }
    case "blur": {
      mulOpacity(v < 1 ? 0.35 + 0.65 * v : 1); // slight opacity dip too
      const px = Math.round((1 - v) * 24);
      style.filter = `${style.filter ? style.filter + " " : ""}blur(${px}px)`;
      break;
    }
    case "wipe-left": {
      // Reveal from the right edge inward (content enters from the right).
      const hiddenPct = (1 - v) * 100;
      style.clipPath = `inset(0 0 0 ${hiddenPct}%)`;
      break;
    }
    case "wipe-right": {
      // Reveal from the left edge inward.
      const hiddenPct = (1 - v) * 100;
      style.clipPath = `inset(0 ${hiddenPct}% 0 0)`;
      break;
    }
    case "push-up": {
      // Slide up into place: hidden state sits below by one canvas height.
      const dy = (1 - v) * dims.height;
      style.transform = `${style.transform ? style.transform + " " : ""}translateY(${Math.round(dy)}px)`;
      break;
    }
    default:
      mulOpacity(v);
  }
}
