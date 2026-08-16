import React from "react";
import { useCurrentFrame, useVideoConfig } from "remotion";
import type { CaptionItem } from "@lyra/timeline";
import { useProjectStyle } from "../lyra-context.js";
import { resolveCaptionStyle } from "../style-apply.js";

/**
 * Karaoke-style caption renderer. Word times in CaptionWord are absolute
 * timeline seconds; we convert the current frame to timeline seconds using the
 * item's start (frames here count from the Sequence `from`, i.e. item.start).
 *
 * The currently-spoken word is highlighted with `activeFill`. `maxWords`
 * windows the visible words around the active one (0 = show all).
 *
 * `style.variation` adds the per-word "big word chaos" look — see rand01 below
 * for why the variation is hashed rather than randomised.
 */

/**
 * Deterministic 0..1 from (seed, word index, channel).
 *
 * This component re-renders every frame. A live `Math.random()` would give each
 * word a new size/colour ~30×/sec (strobing), and the render pass would draw
 * something different from the preview. Hashing the word's *index* instead
 * means word 3 looks identical on every frame and in every render, while still
 * looking arbitrary across words. `channel` decorrelates the properties so size
 * and colour don't move together.
 */
function rand01(seed: number, index: number, channel: number): number {
  let h = (seed | 0) ^ Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(channel + 1, 0x85ebca6b);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2545f491);
  h ^= h >>> 13;
  h = Math.imul(h, 0x27d4eb2f);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Hashed value in ±spread. */
function jitter(seed: number, index: number, channel: number, spread: number): number {
  return (rand01(seed, index, channel) * 2 - 1) * spread;
}
export const CaptionItemView: React.FC<{ item: CaptionItem }> = ({ item }) => {
  const frame = useCurrentFrame();
  const { fps, height: frameHeight } = useVideoConfig();
  const s = item.style;
  const projectStyle = useProjectStyle();
  // Style fallback: use project fonts/colors when caption fields are defaults.
  const resolved = resolveCaptionStyle(s, projectStyle);
  // frame counts from item.start; convert to absolute timeline seconds.
  const nowAbs = item.start + frame / fps;

  const words = item.words;
  const activeIdx = words.findIndex((w) => nowAbs >= w.start && nowAbs < w.end);
  // If between words, keep the last spoken as "active" for stability.
  let effectiveActive = activeIdx;
  if (effectiveActive === -1) {
    for (let i = words.length - 1; i >= 0; i--) {
      if (nowAbs >= words[i]!.start) {
        effectiveActive = i;
        break;
      }
    }
  }

  let visible = words.map((w, i) => ({ w, i }));
  if (s.maxWords > 0 && words.length > s.maxWords) {
    const center = Math.max(0, effectiveActive);
    const half = Math.floor(s.maxWords / 2);
    let start = Math.max(0, center - half);
    let end = Math.min(words.length, start + s.maxWords);
    start = Math.max(0, end - s.maxWords);
    visible = words.slice(start, end).map((w, k) => ({ w, i: start + k }));
  }

  const justify =
    s.align === "left"
      ? "flex-start"
      : s.align === "right"
        ? "flex-end"
        : "center";

  const v = s.variation;

  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        // Captions sit in the lower third by default (subtitle convention;
        // matches the clean-bottom/subtle-lower template names). An explicit
        // item transform.y still shifts the whole block from here.
        // With variation the words drift vertically by design, so centre the
        // block and let positionJitter place them instead of pinning to the
        // bottom edge (which would clip upward drift).
        alignItems: v ? "center" : "flex-end",
        justifyContent: justify,
        padding: v ? "0 4%" : "0 6% 8%",
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "0.35em",
          justifyContent: justify,
          fontFamily: resolved.fontFamily,
          fontSize: s.fontSize,
          textAlign: s.align,
          background: s.background ?? undefined,
          padding: s.background ? "0.2em 0.5em" : 0,
          borderRadius: s.background ? "0.2em" : 0,
          lineHeight: 1.25,
        }}
      >
        {visible.map(({ w, i }) => {
          const active = i === activeIdx;
          const text = s.uppercase ? w.text.toUpperCase() : w.text;

          // Per-word variation, all hashed off the word's index so it is
          // stable across frames and identical in preview and export.
          const seed = v?.seed ?? 1;
          const sizeMul = v ? 1 + jitter(seed, i, 0, v.sizeJitter) : 1;
          const rotate = v ? jitter(seed, i, 2, v.rotateJitter) : 0;
          const driftY = v
            ? jitter(seed, i, 3, v.positionJitter) * frameHeight
            : 0;
          const paletteColor =
            v && v.palette.length > 0
              ? v.palette[
                  Math.floor(rand01(seed, i, 1) * v.palette.length) %
                    v.palette.length
                ]
              : undefined;
          const wordFont =
            v && v.fontFamilies.length > 0
              ? v.fontFamilies[
                  Math.floor(rand01(seed, i, 4) * v.fontFamilies.length) %
                    v.fontFamilies.length
                ]
              : undefined;

          // activeFill still wins on the spoken word so karaoke sync stays
          // readable; the palette colours the rest.
          const color = active
            ? resolved.activeFill
            : (paletteColor ?? resolved.fill);

          return (
            <span
              key={i}
              style={{
                color,
                fontFamily: wordFont ?? undefined,
                fontSize: v ? `${sizeMul}em` : undefined,
                fontWeight: active ? 800 : 600,
                WebkitTextStrokeWidth: s.stroke?.width,
                WebkitTextStrokeColor: s.stroke?.color,
                paintOrder:
                  "stroke fill" as unknown as React.CSSProperties["paintOrder"],
                transform:
                  rotate || driftY
                    ? `translateY(${driftY}px) rotate(${rotate}deg)`
                    : undefined,
                display: v ? "inline-block" : undefined,
                transition: "color 80ms linear",
              }}
            >
              {text}
            </span>
          );
        })}
      </div>
    </div>
  );
};
