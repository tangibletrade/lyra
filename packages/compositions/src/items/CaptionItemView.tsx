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
 */
export const CaptionItemView: React.FC<{ item: CaptionItem }> = ({ item }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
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

  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        // Captions sit in the lower third by default (subtitle convention;
        // matches the clean-bottom/subtle-lower template names). An explicit
        // item transform.y still shifts the whole block from here.
        alignItems: "flex-end",
        justifyContent: justify,
        padding: "0 6% 8%",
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
          return (
            <span
              key={i}
              style={{
                color: active ? resolved.activeFill : resolved.fill,
                fontWeight: active ? 800 : 600,
                WebkitTextStrokeWidth: s.stroke?.width,
                WebkitTextStrokeColor: s.stroke?.color,
                paintOrder:
                  "stroke fill" as unknown as React.CSSProperties["paintOrder"],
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
