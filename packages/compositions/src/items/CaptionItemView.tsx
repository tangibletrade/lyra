import React from "react";
import { useCurrentFrame, useVideoConfig } from "remotion";
import { resolveEmphasis, type CaptionItem } from "@lyra/timeline";
import { useProjectStyle } from "../lyra-context.js";
import { resolveCaptionStyle } from "../style-apply.js";
import { resolveLoadedFamily } from "../fonts.js";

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
/** Entrance-animation window for slide-* modes, in seconds (see slideProgress below). */
const SLIDE_MAX_DURATION = 0.25;

/**
 * Progress (0..1, eased) of a word's slide-in entrance at `nowAbs`. Capped to
 * 40% of the word's own span so a short word still fully settles well before
 * its midpoint, and to `SLIDE_MAX_DURATION` so a long word doesn't take
 * forever to arrive. Like `rand01` above, this is a pure function of
 * (nowAbs, word.start, word.end) — no live timers, so it renders identically
 * in preview and export.
 */
function slideProgress(nowAbs: number, wordStart: number, wordEnd: number): number {
  const wordDur = Math.max(0.001, wordEnd - wordStart);
  const dur = Math.min(SLIDE_MAX_DURATION, wordDur * 0.4);
  const t = Math.max(0, Math.min(1, (nowAbs - wordStart) / dur));
  return 1 - Math.pow(1 - t, 3); // ease-out cubic
}

export const CaptionItemView: React.FC<{ item: CaptionItem }> = ({ item }) => {
  const frame = useCurrentFrame();
  const { fps, width: frameWidth, height: frameHeight } = useVideoConfig();
  const s = item.style;
  const projectStyle = useProjectStyle();
  // Style fallback: use project fonts/colors when caption fields are defaults.
  const resolved = resolveCaptionStyle(s, projectStyle);
  // frame counts from item.start; convert to absolute timeline seconds.
  const nowAbs = item.start + frame / fps;

  // "default" is the pre-existing look and MUST stay byte-identical for
  // projects that never set this; "highlight" is Vyra's name for that same
  // karaoke-active-word look, so it shares the exact same code path. Only the
  // three animated modes below branch differently.
  const renderMode = s.renderMode ?? "default";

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

  // Emphasis prefers the engine's explicit per-word vocal-stress flags and
  // falls back to the text-only heuristic when none are set
  // (packages/timeline/caption-emphasis.ts, shared with apps/engine). Gated
  // to the new entrance modes so `default` and `highlight` stay
  // pixel-identical to the pre-emphasis renderer.
  const emphasisModes = renderMode === "word-by-word" || renderMode === "slide-up" || renderMode === "slide-left";
  const emphasis = emphasisModes ? resolveEmphasis(words) : undefined;

  let visible = words.map((w, i) => ({ w, i }));
  if (renderMode === "accumulate") {
    // Reveal the phrase one word at a time and hold what has been said, so the
    // line grows on the beat instead of appearing whole. Before the first word
    // starts, effectiveActive is -1 and nothing shows yet.
    visible =
      effectiveActive >= 0
        ? words.slice(0, effectiveActive + 1).map((w, i) => ({ w, i }))
        : [];
  } else if (renderMode === "word-by-word") {
    // Word-by-word REPLACES maxWords windowing rather than composing with it:
    // maxWords windows a multi-word line around the active word, but
    // word-by-word only ever wants that one word. Composing the two — window
    // to maxWords, then to 1 — is redundant when it works and produces an
    // empty frame whenever effectiveActive falls outside a maxWords window
    // that was centered before this override existed.
    visible =
      effectiveActive >= 0
        ? [{ w: words[effectiveActive]!, i: effectiveActive }]
        : [];
  } else if (s.maxWords > 0 && words.length > s.maxWords) {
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
          // Guarded: a stack naming only system fonts (the schema default
          // is "Inter", which is not loaded) would silently rasterise in
          // whatever the render host substitutes — see fonts.ts.
          fontFamily: resolveLoadedFamily(resolved.fontFamily),
          fontSize: s.fontSize,
          textAlign: s.align,
          background: s.background ?? undefined,
          padding: s.background ? "0.2em 0.5em" : 0,
          borderRadius: s.background ? "0.2em" : 0,
          lineHeight: 1.25,
        }}
      >
        {visible.map(({ w, i }) => {
          // word-by-word only ever shows the spoken (or most-recently-spoken)
          // word, so it should read as "active" even in the inter-word gaps
          // where `activeIdx` is -1 — otherwise every gap would render it in
          // the unhighlighted colour despite it being the only word visible.
          const active =
            i === activeIdx ||
            (renderMode === "word-by-word" && i === effectiveActive);
          const text = s.uppercase ? w.text.toUpperCase() : w.text;
          const isEmphasized = emphasis?.[i] ?? false;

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

          // Slide entrance: only the word that just became active animates —
          // everything else in the window is already settled. Gated to
          // slide-up/slide-left so default/highlight/word-by-word are
          // untouched (word-by-word swaps hard, on purpose — a fade there
          // would blur the "one word at a time" read).
          const sliding =
            (renderMode === "slide-up" || renderMode === "slide-left") &&
            i === effectiveActive;
          const slideT = sliding ? slideProgress(nowAbs, w.start, w.end) : 1;
          const slideOffset = sliding
            ? (1 - slideT) *
              (renderMode === "slide-up" ? frameHeight * 0.06 : frameWidth * 0.1)
            : 0;
          const slideTransform = sliding
            ? renderMode === "slide-up"
              ? `translateY(${slideOffset}px)`
              : `translateX(${slideOffset}px)`
            : undefined;

          // Accumulate pops each word in as it lands rather than hard-cutting:
          // over ~130ms it scales 0.74 -> 1 on an ease-out. Without this the
          // phrase grows but nothing MOVES, which reads as static text that
          // happens to get longer. Driven off the word's own start time, so it
          // is frame-exact and identical in preview and export.
          const popping = renderMode === "accumulate" && i === effectiveActive;
          let popScale = 1;
          if (popping) {
            const t = Math.max(0, Math.min(1, (nowAbs - w.start) / 0.13));
            const eased = 1 - Math.pow(1 - t, 3);
            popScale = 0.74 + 0.26 * eased;
          }

          const baseTransform =
            rotate || driftY
              ? `translateY(${driftY}px) rotate(${rotate}deg)`
              : undefined;
          const popTransform =
            popScale !== 1 ? `scale(${popScale.toFixed(4)})` : undefined;
          const transform =
            [slideTransform, baseTransform, popTransform]
              .filter(Boolean)
              .join(" ") || undefined;

          return (
            <span
              key={i}
              style={{
                color,
                fontFamily: wordFont ? resolveLoadedFamily(wordFont) : undefined,
                fontSize: v
                  ? `${sizeMul}em`
                  : isEmphasized
                    ? "1.18em"
                    : undefined,
                fontWeight: isEmphasized ? 900 : active ? 800 : 600,
                fontStyle: s.italic ? "italic" : undefined,
                WebkitTextStrokeWidth: s.stroke?.width,
                WebkitTextStrokeColor: s.stroke?.color,
                textShadow: s.shadow
                  ? `${s.shadow.x}px ${s.shadow.y}px ${s.shadow.blur}px ${s.shadow.color}`
                  : undefined,
                paintOrder:
                  "stroke fill" as unknown as React.CSSProperties["paintOrder"],
                transform,
                opacity: sliding ? slideT : undefined,
                // a transform needs a block-ish box; popping counts
                display: v || sliding || popping ? "inline-block" : undefined,
                // No CSS transition here (was `transition: "color 80ms linear"`).
                // Remotion's server renderer paints each export frame in
                // isolation with no previous frame to ease from, so the
                // transition was a silent no-op in export while the browser
                // preview eased color over 80ms — preview and export
                // disagreed. Reimplementing the ease as per-frame
                // interpolation was the other option, but activeIdx flips
                // discretely per word with no continuous "time since this
                // word became active" easing window worth adding (the word
                // is either the active one or it isn't, for its whole span);
                // dropping the transition instead makes preview snap exactly
                // like export always did, with zero export-visible change.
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
