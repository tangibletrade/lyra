/**
 * The dynamic-MG code contract + example presets, embedded verbatim in the
 * scout's generation prompt. Mirrors the contract in tools.ts' addMotionGraphic
 * description and the runtime rules in dynamic-mg.tsx (require whitelist,
 * default-export, Lyra scope, determinism). Kept here as a constant so the
 * prompt is versioned with the engine and easy to tweak.
 */

export const CODE_CONTRACT = `A Lyra motion-graphic is a TSX source string rendered as a LIVE React/Remotion
component, both in the browser preview and the server export.

RULES:
- DEFAULT-EXPORT a React component: \`export default function MG(props){ ... }\`.
  It receives the item's \`props\` object as its single argument.
- IMPORTS are whitelisted to TWO modules ONLY:
    import React from "react";
    import { useCurrentFrame, useVideoConfig, interpolate, spring, Sequence,
             AbsoluteFill, random } from "remotion";
  No other import resolves — no CSS files, no icon packs, no fetch libs.
- A global \`Lyra\` object is injected: { assets, project, style, AssetVideo,
  AssetImg }. Read \`Lyra.project\` (fps/width/height) and \`Lyra.style\`
  (colors/fonts) to match the canvas. Do NOT reference user media (these presets
  are text/graphic only) — leave assets alone.
- DETERMINISM: renders must be identical every time. Use Remotion's
  \`random(seed)\` (seed is a string/number) for any randomness. NEVER use
  Math.random, Date.now, or performance.now.
- NO fetch(, XMLHttpRequest, import(, eval(, document., or window. — they are
  blocked and will fail validation.
- Animate over the WHOLE duration (use useCurrentFrame + useVideoConfig().fps +
  interpolate/spring). Don't just fade in and freeze.
- Keep it under 20KB of source. Prefer inline style objects.
- Errors show a red placeholder — they never crash the composition — but a
  preset that errors is REJECTED, so make it robust.`;

export const EXAMPLE_PRESETS = `EXAMPLE 1 — a "text pop" kinetic hook card:
\`\`\`tsx
import React from "react";
import { useCurrentFrame, useVideoConfig, interpolate, spring, AbsoluteFill } from "remotion";

export default function HookCard(props) {
  const { text = "WAIT FOR IT", accent = "#ffe600" } = props;
  const frame = useCurrentFrame();
  const { fps, width } = useVideoConfig();
  const pop = spring({ frame, fps, config: { damping: 12, stiffness: 180 } });
  const scale = interpolate(pop, [0, 1], [0.6, 1]);
  const wobble = Math.sin(frame / 6) * 2;
  return (
    <AbsoluteFill style={{ justifyContent: "center", alignItems: "center", background: "transparent" }}>
      <div style={{
        transform: \`scale(\${scale}) rotate(\${wobble}deg)\`,
        background: accent,
        color: "#111",
        fontFamily: "Inter, system-ui, sans-serif",
        fontWeight: 900,
        fontSize: Math.round(width * 0.09),
        padding: "0.4em 0.7em",
        borderRadius: 18,
        boxShadow: "0 12px 40px rgba(0,0,0,0.35)",
        textTransform: "uppercase",
        letterSpacing: 1,
      }}>{text}</div>
    </AbsoluteFill>
  );
}
\`\`\`

EXAMPLE 2 — a stat/number count-up reveal:
\`\`\`tsx
import React from "react";
import { useCurrentFrame, useVideoConfig, interpolate, AbsoluteFill } from "remotion";

export default function StatReveal(props) {
  const { value = 1200000, label = "VIEWS", accent = "#00e0a4" } = props;
  const frame = useCurrentFrame();
  const { fps, height } = useVideoConfig();
  const t = interpolate(frame, [0, fps * 1.2], [0, 1], { extrapolateRight: "clamp" });
  const eased = 1 - Math.pow(1 - t, 3);
  const shown = Math.round(value * eased);
  const rise = interpolate(t, [0, 1], [40, 0]);
  return (
    <AbsoluteFill style={{ justifyContent: "center", alignItems: "center", flexDirection: "column", background: "transparent" }}>
      <div style={{
        color: accent, fontFamily: "Inter, system-ui, sans-serif", fontWeight: 900,
        fontSize: Math.round(height * 0.11), transform: \`translateY(\${rise}px)\`,
        fontVariantNumeric: "tabular-nums",
      }}>{shown.toLocaleString()}</div>
      <div style={{ color: "#fff", opacity: t, fontFamily: "Inter, sans-serif", fontWeight: 700, letterSpacing: 4, fontSize: Math.round(height * 0.03), marginTop: 12 }}>{label}</div>
    </AbsoluteFill>
  );
}
\`\`\``;
