import React from "react";
import {
  interpolate,
  useCurrentFrame,
  useVideoConfig,
  spring,
  random,
} from "remotion";
import { useProjectStyle } from "../lyra-context.js";
import {
  resolvePresetAccent,
  resolvePresetFont,
} from "../style-apply.js";
import type { LyraProjectStyle } from "../lyra-context.js";
import {
  type Props,
  str,
  num,
  bool,
  optStr,
  strList,
  assetId,
  assetIdAt,
  useEnter,
  useCountUp,
  ease,
  d,
  FONT,
  SHADOW,
  accentGlow,
  capsTracking,
  hexA,
  luminance,
  DrawRule,
  Kicker,
  Card,
  PresetImg,
  PresetVideo,
  AssetSlab,
  makeParticles,
  type Palette,
} from "./preset-kit.js";

/**
 * The designed preset library (Wave 6, Agent C). Each component takes a loose
 * `props` bag and is spring-animated on entrance, deterministic (Remotion
 * `random` only), fractional-fps safe (timing via fps), and style-aware — it
 * pulls fonts/colors from the active project style as defaults; explicit props
 * always win.
 *
 * Quality bar = the Vyra preset screenshots: clear typographic hierarchy, an 8px
 * spacing rhythm, restrained accent use, soft layered shadows. The reusable
 * animation/typography/asset primitives live in `preset-kit`.
 */

/* -------------------------------------------------------------------------- */
/* Style resolution                                                           */
/* -------------------------------------------------------------------------- */

/** Resolve a full palette from props + the active project style. */
function usePalette(props: Props): Palette {
  const style = useProjectStyle();
  return resolvePalette(props, style);
}

function resolvePalette(props: Props, style: LyraProjectStyle | undefined): Palette {
  const accent = resolvePresetAccent(optStr(props, "accentColor"), style);
  const heading = optStr(props, "headingFont") ?? resolvePresetFont(style, true);
  const body = optStr(props, "bodyFont") ?? resolvePresetFont(style, false);
  // Motion-graphic presets composite over the *video*, which reads dark far more
  // often than not, so their headline text defaults to white for legibility —
  // the style's own `text` color is meant for text on the style's background,
  // not an overlay on footage. A caller can still force it via `textColor`.
  // Fonts + accent are the style-driven surface (proven in verification).
  const text = optStr(props, "textColor") ?? "#ffffff";
  const muted = "rgba(255,255,255,0.66)";
  const lightBg = luminance(style?.colors.background ?? "#0b0b12") > 0.55;
  return { accent, heading, body, text, muted, lightBg };
}

/** The dark card surface most presets sit content on, regardless of bg style. */
const ON_CARD = "#f4f4f8";
const ON_CARD_MUTED = "rgba(244,244,248,0.62)";

/* -------------------------------------------------------------------------- */
/* Layout scaffolds                                                           */
/* -------------------------------------------------------------------------- */

const Center: React.FC<{ children: React.ReactNode; pad?: number | string }> = ({
  children,
  pad = 0,
}) => (
  <div
    style={{
      position: "absolute",
      inset: 0,
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      padding: pad,
      textAlign: "center",
    }}
  >
    {children}
  </div>
);

/* ========================================================================== */
/* TEXT                                                                       */
/* ========================================================================== */

/** boldStatement — huge word + small sub, staggered slam-in. */
const BoldStatement: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const word = str(props, "text", str(props, "title", "IMPACT"));
  const sub = str(props, "subtitle", "");
  const kicker = optStr(props, "kicker");
  const eWord = useEnter(0, "slam");
  const eSub = useEnter(d(0.18, fps), "slide");
  const eKick = useEnter(d(0.05, fps), "pop");
  return (
    <Center pad="8%">
      {kicker && (
        <div style={{ opacity: eKick, marginBottom: 18, transform: `translateY(${ease(eKick, [0, 1], [14, 0])}px)` }}>
          <Kicker label={kicker} color={p.accent} fontFamily={p.body} />
        </div>
      )}
      <div
        style={{
          fontFamily: p.heading,
          fontWeight: 900,
          fontSize: "clamp(64px, calc(15 * var(--vw)), 260px)",
          lineHeight: 0.94,
          color: p.text,
          letterSpacing: -2,
          textTransform: "uppercase",
          transform: `translateY(${ease(eWord, [0, 1], [70, 0])}px) scale(${ease(eWord, [0, 1], [1.12, 1])})`,
          opacity: ease(eWord, [0, 0.35], [0, 1]),
          textShadow: SHADOW.text,
        }}
      >
        {word}
      </div>
      {sub && (
        <div
          style={{
            marginTop: 22,
            fontFamily: p.body,
            fontSize: "clamp(20px, calc(3 * var(--vw)), 42px)",
            fontWeight: 500,
            color: p.muted,
            opacity: eSub,
            transform: `translateY(${ease(eSub, [0, 1], [24, 0])}px)`,
            letterSpacing: 0.4,
          }}
        >
          {sub}
        </div>
      )}
    </Center>
  );
};

/** titleDuo — two headings slide from opposite edges to meet. */
const TitleDuo: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const top = str(props, "title", "MAKE IT");
  const bottom = str(props, "subtitle", "MOVE");
  const e1 = useEnter(0, "slide");
  const e2 = useEnter(d(0.12, fps), "slide");
  const rule = useEnter(d(0.28, fps), "smooth");
  return (
    <Center pad="8%">
      <div
        style={{
          fontFamily: p.heading,
          fontWeight: 800,
          fontSize: "clamp(48px, calc(9 * var(--vw)), 150px)",
          lineHeight: 1.0,
          color: p.text,
          textTransform: "uppercase",
          letterSpacing: -1,
          transform: `translateX(${ease(e1, [0, 1], [-140, 0])}px)`,
          // Full opacity within the first quarter of the spring: the words are
          // READABLE immediately and the slide is decoration, not a gate. On a
          // hook the first seconds decide everything and nobody waits out an
          // entrance animation.
          opacity: ease(e1, [0, 0.25], [0, 1]),
          textShadow: SHADOW.text,
        }}
      >
        {top}
      </div>
      <div style={{ margin: "18px 0" }}>
        <DrawRule progress={rule} color={p.accent} width={200} height={4} align="center" />
      </div>
      <div
        style={{
          fontFamily: p.heading,
          fontWeight: 800,
          fontSize: "clamp(48px, calc(9 * var(--vw)), 150px)",
          lineHeight: 1.0,
          color: p.accent,
          textTransform: "uppercase",
          letterSpacing: -1,
          transform: `translateX(${ease(e2, [0, 1], [140, 0])}px)`,
          opacity: ease(e2, [0, 0.25], [0, 1]),
          textShadow: SHADOW.text,
        }}
      >
        {bottom}
      </div>
    </Center>
  );
};

/** boldItalicDuo — serif italic pair with an offset reveal. */
const BoldItalicDuo: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const a = str(props, "title", "Crafted");
  const b = str(props, "subtitle", "with care");
  const e1 = useEnter(0, "smooth");
  const e2 = useEnter(d(0.22, fps), "smooth");
  const serif = FONT.serifDisplay;
  return (
    <Center pad="10%">
      <div
        style={{
          fontFamily: serif,
          fontStyle: "italic",
          fontWeight: 700,
          fontSize: "clamp(52px, calc(10 * var(--vw)), 168px)",
          lineHeight: 0.98,
          color: p.text,
          transform: `translateY(${ease(e1, [0, 1], [40, 0])}px)`,
          opacity: e1,
          textShadow: SHADOW.text,
        }}
      >
        {a}
      </div>
      <div
        style={{
          fontFamily: serif,
          fontStyle: "italic",
          fontWeight: 700,
          fontSize: "clamp(52px, calc(10 * var(--vw)), 168px)",
          lineHeight: 0.98,
          color: p.accent,
          alignSelf: "center",
          marginLeft: "18%",
          transform: `translateY(${ease(e2, [0, 1], [40, 0])}px)`,
          opacity: e2,
          textShadow: SHADOW.text,
        }}
      >
        {b}
      </div>
    </Center>
  );
};

/** elegantTitleSplit — script heading, small-caps sub, hairline rule draws in. */
const ElegantTitleSplit: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const title = str(props, "title", "Aurora");
  const sub = str(props, "subtitle", "a nightly ritual");
  const eT = useEnter(0, "smooth");
  const eRule = useEnter(d(0.22, fps), "smooth");
  const eSub = useEnter(d(0.34, fps), "smooth");
  return (
    <Center pad="10%">
      <div
        style={{
          fontFamily: FONT.script,
          fontSize: "clamp(64px, calc(12 * var(--vw)), 190px)",
          lineHeight: 1.0,
          color: p.text,
          opacity: eT,
          transform: `translateY(${ease(eT, [0, 1], [26, 0])}px)`,
          textShadow: SHADOW.text,
        }}
      >
        {title}
      </div>
      <div style={{ margin: "26px 0 20px" }}>
        <DrawRule progress={eRule} color={hexA(p.accent, 0.9)} width={140} height={1.5} align="center" />
      </div>
      <div
        style={{
          fontFamily: p.body,
          fontSize: "clamp(16px, calc(2.4 * var(--vw)), 32px)",
          fontWeight: 500,
          letterSpacing: capsTracking(26),
          textTransform: "uppercase",
          color: p.muted,
          opacity: eSub,
        }}
      >
        {sub}
      </div>
    </Center>
  );
};

/** kineticWords — words pop in sequentially. */
const KineticWords: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const phrase = str(props, "text", str(props, "title", "one word at a time"));
  const highlightIdx = num(props, "highlight", -1);
  const words = phrase.split(/\s+/).filter(Boolean);
  return (
    <Center pad="8%">
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          columnGap: "min(calc(4 * var(--vw)), 40px)",
          rowGap: "0.1em",
          justifyContent: "center",
          alignItems: "baseline",
          maxWidth: "88%",
        }}
      >
        {words.map((w, i) => (
          <KineticWord
            key={`${w}-${i}`}
            word={w}
            index={i}
            fps={fps}
            palette={p}
            highlight={i === highlightIdx}
          />
        ))}
      </div>
    </Center>
  );
};

const KineticWord: React.FC<{
  word: string;
  index: number;
  fps: number;
  palette: Palette;
  highlight: boolean;
}> = ({ word, index, fps, palette, highlight }) => {
  const e = useEnter(d(index * 0.11, fps), "pop");
  return (
    <span
      style={{
        fontFamily: palette.heading,
        fontWeight: 800,
        fontSize: "clamp(40px, calc(7.5 * var(--vw)), 120px)",
        lineHeight: 1.02,
        color: highlight ? palette.accent : palette.text,
        display: "inline-block",
        transform: `translateY(${ease(e, [0, 1], [40, 0])}px) scale(${ease(e, [0, 1], [0.7, 1])})`,
        opacity: ease(e, [0, 0.5], [0, 1]),
        textShadow: SHADOW.text,
      }}
    >
      {word}
    </span>
  );
};

/** quoteBlock — big quotation mark, quote, fading attribution. */
const QuoteBlock: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const quote = str(props, "text", str(props, "quote", "Design is intelligence made visible."));
  const author = str(props, "author", str(props, "subtitle", "Alina Wheeler"));
  const eMark = useEnter(0, "smooth");
  const eQuote = useEnter(d(0.14, fps), "smooth");
  const eAuthor = useEnter(d(0.4, fps), "smooth");
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        padding: "0 12%",
      }}
    >
      <div
        style={{
          fontFamily: FONT.serifDisplay,
          fontSize: "clamp(120px, calc(20 * var(--vw)), 300px)",
          lineHeight: 0.6,
          height: "0.5em",
          color: hexA(p.accent, 0.9),
          opacity: eMark,
          transform: `translateY(${ease(eMark, [0, 1], [30, 0])}px)`,
        }}
      >
        &ldquo;
      </div>
      <div
        style={{
          fontFamily: FONT.serifDisplay,
          fontStyle: "italic",
          fontWeight: 500,
          fontSize: "clamp(30px, calc(5 * var(--vw)), 76px)",
          lineHeight: 1.22,
          color: p.text,
          opacity: eQuote,
          transform: `translateY(${ease(eQuote, [0, 1], [24, 0])}px)`,
          maxWidth: "90%",
          textShadow: SHADOW.text,
        }}
      >
        {quote}
      </div>
      <div
        style={{
          marginTop: 34,
          display: "flex",
          alignItems: "center",
          gap: 16,
          opacity: eAuthor,
        }}
      >
        <div style={{ width: 40, height: 2, background: p.accent }} />
        <div
          style={{
            fontFamily: p.body,
            fontSize: "clamp(16px, calc(2 * var(--vw)), 28px)",
            fontWeight: 600,
            letterSpacing: 1.5,
            textTransform: "uppercase",
            color: p.muted,
          }}
        >
          {author}
        </div>
      </div>
    </div>
  );
};

/** titleCard (migrated) — centered big title + accent subtitle. */
const TitleCard: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const title = str(props, "title", "Title Card");
  const subtitle = str(props, "subtitle", "");
  const e = useEnter(0, "smooth");
  const e2 = useEnter(d(0.16, fps), "slide");
  return (
    <Center pad="8%">
      <div
        style={{
          fontFamily: p.heading,
          fontWeight: 900,
          fontSize: "clamp(56px, calc(11 * var(--vw)), 170px)",
          lineHeight: 0.98,
          color: p.text,
          letterSpacing: -1.5,
          opacity: e,
          transform: `translateY(${ease(e, [0, 1], [34, 0])}px)`,
          textShadow: SHADOW.text,
        }}
      >
        {title}
      </div>
      {subtitle && (
        <div
          style={{
            marginTop: 20,
            fontFamily: p.body,
            fontWeight: 600,
            fontSize: "clamp(20px, calc(3.2 * var(--vw)), 44px)",
            color: p.accent,
            opacity: e2,
            transform: `translateY(${ease(e2, [0, 1], [18, 0])}px)`,
            letterSpacing: 0.5,
          }}
        >
          {subtitle}
        </div>
      )}
    </Center>
  );
};

/* ========================================================================== */
/* LOWER THIRDS                                                               */
/* ========================================================================== */

/** lowerThird (restyled) — accent bar + frosted name/role slab. */
const LowerThird: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const title = str(props, "title", "Jordan Reeves");
  const subtitle = str(props, "subtitle", "Creative Director");
  const e = useEnter(0, "slide");
  const eBar = useEnter(d(0.08, fps), "smooth");
  return (
    <div
      style={{
        position: "absolute",
        left: "7%",
        bottom: "12%",
        display: "flex",
        alignItems: "stretch",
        gap: 0,
        opacity: e,
        transform: `translateX(${ease(e, [0, 1], [-50, 0])}px)`,
      }}
    >
      <div
        style={{
          width: 6,
          borderRadius: 3,
          background: p.accent,
          transform: `scaleY(${ease(eBar, [0, 1], [0, 1])})`,
          transformOrigin: "bottom",
          boxShadow: `0 0 18px ${hexA(p.accent, 0.6)}`,
        }}
      />
      <div
        style={{
          background: "linear-gradient(180deg, rgba(20,20,28,0.9), rgba(12,12,18,0.92))",
          backdropFilter: "blur(8px)",
          padding: "16px 30px",
          borderTopRightRadius: 12,
          borderBottomRightRadius: 12,
          boxShadow: SHADOW.card,
          borderTop: `1px solid ${hexA("#ffffff", 0.08)}`,
        }}
      >
        <div style={{ color: ON_CARD, fontSize: 46, fontWeight: 800, fontFamily: p.heading, lineHeight: 1.05 }}>
          {title}
        </div>
        {subtitle && (
          <div
            style={{
              color: p.accent,
              fontSize: 24,
              fontWeight: 600,
              fontFamily: p.body,
              letterSpacing: 1.5,
              textTransform: "uppercase",
              marginTop: 4,
            }}
          >
            {subtitle}
          </div>
        )}
      </div>
    </div>
  );
};

/** lowerThirdMinimal — name over a hairline that draws in, no box. */
const LowerThirdMinimal: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const title = str(props, "title", "Sasha Lin");
  const subtitle = str(props, "subtitle", "Photographer");
  const e = useEnter(0, "slide");
  const rule = useEnter(d(0.12, fps), "smooth");
  return (
    <div
      style={{
        position: "absolute",
        left: "7%",
        bottom: "13%",
        opacity: e,
        transform: `translateY(${ease(e, [0, 1], [18, 0])}px)`,
      }}
    >
      <div style={{ marginBottom: 12 }}>
        <DrawRule progress={rule} color={p.accent} width={64} height={3} />
      </div>
      <div style={{ color: "#ffffff", fontSize: 52, fontWeight: 800, fontFamily: p.heading, textShadow: SHADOW.text, lineHeight: 1 }}>
        {title}
      </div>
      {subtitle && (
        <div
          style={{
            color: "rgba(255,255,255,0.78)",
            fontSize: 24,
            fontWeight: 500,
            fontFamily: p.body,
            letterSpacing: 2,
            textTransform: "uppercase",
            marginTop: 8,
            textShadow: SHADOW.text,
          }}
        >
          {subtitle}
        </div>
      )}
    </div>
  );
};

/** lowerThirdBadge — accent chip + name slide in together. */
const LowerThirdBadge: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const badge = str(props, "badge", str(props, "kicker", "LIVE"));
  const title = str(props, "title", "Breaking Story");
  const subtitle = str(props, "subtitle", "");
  const eChip = useEnter(0, "pop");
  const e = useEnter(d(0.1, fps), "slide");
  const onAccent = luminance(p.accent) > 0.6 ? "#0a0a0e" : "#ffffff";
  return (
    <div
      style={{
        position: "absolute",
        left: "7%",
        bottom: "12%",
        display: "flex",
        alignItems: "center",
        gap: 16,
      }}
    >
      <div
        style={{
          background: p.accent,
          color: onAccent,
          fontFamily: p.body,
          fontWeight: 800,
          fontSize: 24,
          letterSpacing: capsTracking(24),
          textTransform: "uppercase",
          padding: "10px 18px",
          borderRadius: 8,
          boxShadow: `0 8px 24px ${hexA(p.accent, 0.4)}`,
          transform: `scale(${ease(eChip, [0, 1], [0.6, 1])})`,
          opacity: eChip,
        }}
      >
        {badge}
      </div>
      <div
        style={{
          background: "rgba(14,14,20,0.86)",
          backdropFilter: "blur(8px)",
          padding: "12px 24px",
          borderRadius: 10,
          boxShadow: SHADOW.card,
          opacity: e,
          transform: `translateX(${ease(e, [0, 1], [-40, 0])}px)`,
          borderTop: `1px solid ${hexA("#ffffff", 0.08)}`,
        }}
      >
        <div style={{ color: ON_CARD, fontSize: 40, fontWeight: 800, fontFamily: p.heading, lineHeight: 1.1 }}>
          {title}
        </div>
        {subtitle && (
          <div style={{ color: ON_CARD_MUTED, fontSize: 22, fontFamily: p.body, marginTop: 2 }}>{subtitle}</div>
        )}
      </div>
    </div>
  );
};

/** lowerThirdSocial — @handle with a glyph avatar chip. */
const LowerThirdSocial: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const handle = str(props, "handle", str(props, "title", "@lyra.studio"));
  const name = str(props, "name", str(props, "subtitle", "Lyra Studio"));
  const initial = (name.replace(/^@/, "").trim()[0] ?? "L").toUpperCase();
  const e = useEnter(0, "slide");
  const eAv = useEnter(d(0.06, fps), "pop");
  const onAccent = luminance(p.accent) > 0.6 ? "#0a0a0e" : "#ffffff";
  return (
    <div
      style={{
        position: "absolute",
        left: "7%",
        bottom: "12%",
        display: "flex",
        alignItems: "center",
        gap: 16,
        background: "rgba(14,14,20,0.84)",
        backdropFilter: "blur(8px)",
        padding: "12px 22px 12px 12px",
        borderRadius: 999,
        boxShadow: SHADOW.card,
        opacity: e,
        transform: `translateX(${ease(e, [0, 1], [-46, 0])}px)`,
        borderTop: `1px solid ${hexA("#ffffff", 0.08)}`,
      }}
    >
      <div
        style={{
          width: 58,
          height: 58,
          borderRadius: 999,
          background: `linear-gradient(135deg, ${p.accent}, ${hexA(p.accent, 0.6)})`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: onAccent,
          fontFamily: p.heading,
          fontWeight: 800,
          fontSize: 30,
          transform: `scale(${ease(eAv, [0, 1], [0.5, 1])})`,
          boxShadow: `0 6px 18px ${hexA(p.accent, 0.5)}`,
        }}
      >
        {initial}
      </div>
      <div>
        <div style={{ color: ON_CARD, fontSize: 34, fontWeight: 800, fontFamily: p.heading, lineHeight: 1.05 }}>
          {handle}
        </div>
        <div style={{ color: p.accent, fontSize: 20, fontWeight: 600, fontFamily: p.body, letterSpacing: 1 }}>
          {name}
        </div>
      </div>
    </div>
  );
};


/**
 * nameTag — the cast-intro nametag (freeze-frame cast intro).
 *
 * Designed to be read in well under a second while the picture is frozen, so
 * everything about it is loud: an all-caps heavy name on a solid accent slab
 * that SLAMS in from the side (`useEnter(0, "slam")` — the overshoot spring) and
 * settles under a hairline rule. During the hold nothing else on screen moves,
 * so the slam has to carry the whole beat.
 *
 * Placement is canvas-agnostic and derived from the live `useVideoConfig()`
 * aspect rather than a baked-in 16:9 assumption, because one planned cast intro
 * gets rendered into 9:16, 1:1 and 16:9 drafts alike:
 *   - portrait (aspect < 1): lower third, 22% up from the bottom
 *   - landscape/square (aspect >= 1): lower-LEFT, 12% up from the bottom
 *
 * `index`/`total` let several tags coexist during one hold: each tag stacks a
 * slot higher than the last and the type shrinks once there are three or more
 * people, so a three-hander never collides or overflows the safe area.
 */
const NameTag: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps, width, height } = useVideoConfig();
  const name = str(props, "name", str(props, "title", "THE HOST"));
  const role = str(props, "role", str(props, "subtitle", ""));
  const total = Math.max(1, Math.min(8, Math.round(num(props, "total", 1))));
  const index = Math.max(0, Math.min(total - 1, Math.round(num(props, "index", 0))));

  const e = useEnter(0, "slam");
  const eRule = useEnter(d(0.12, fps), "smooth");
  const eRole = useEnter(d(0.18, fps), "slide");

  const portrait = width / height < 1;
  // Shrink once the cast is a crowd so three stacked tags still fit.
  const k = total >= 3 ? 0.78 : total === 2 ? 0.9 : 1;
  const nameSize = Math.round((portrait ? 74 : 92) * k);
  const roleSize = Math.round((portrait ? 26 : 30) * k);
  // One stacked slot per person, measured off the name so it scales with `k`.
  const slot = Math.round(nameSize * 1.85);
  const onAccent = luminance(p.accent) > 0.55 ? "#0a0a0e" : "#ffffff";

  return (
    <div
      style={{
        position: "absolute",
        left: portrait ? "7%" : "8%",
        bottom: `calc(${portrait ? 22 : 12}% + ${index * slot}px)`,
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        // The slam: in from the left, past the mark, back. The skew unwinds with it.
        transform: `translateX(${ease(e, [0, 1], [-140, 0])}px) skewX(${ease(e, [0, 1], [-14, 0])}deg)`,
        opacity: ease(e, [0, 0.28], [0, 1]),
      }}
    >
      <div
        style={{
          background: p.accent,
          padding: `${Math.round(nameSize * 0.14)}px ${Math.round(nameSize * 0.3)}px`,
          borderRadius: 8,
          boxShadow: accentGlow(p.accent),
          transform: `scale(${ease(e, [0, 1], [1.1, 1])})`,
          transformOrigin: "left center",
        }}
      >
        <div
          style={{
            fontFamily: p.heading,
            fontWeight: 900,
            fontSize: nameSize,
            lineHeight: 1,
            letterSpacing: -Math.max(1, nameSize * 0.02),
            textTransform: "uppercase",
            // Punch out of the accent slab — the slab is the loud surface here.
            color: onAccent,
            whiteSpace: "nowrap",
            textShadow: SHADOW.text,
          }}
        >
          {name}
        </div>
      </div>
      <div style={{ marginTop: 10 }}>
        <DrawRule progress={eRule} color={p.text} width={Math.round(nameSize * 2.2)} height={3} />
      </div>
      {role && (
        <div
          style={{
            marginTop: 10,
            fontFamily: p.body,
            fontSize: roleSize,
            fontWeight: 700,
            letterSpacing: capsTracking(roleSize),
            textTransform: "uppercase",
            color: p.text,
            opacity: eRole,
            transform: `translateY(${ease(eRole, [0, 1], [12, 0])}px)`,
            textShadow: SHADOW.text,
            whiteSpace: "nowrap",
          }}
        >
          {role}
        </div>
      )}
    </div>
  );
};

/* ========================================================================== */
/* INFO CARDS                                                                 */
/* ========================================================================== */

/** slideUpPanel — numbered bullet points (01/02/03) sliding up on a card. */
const SlideUpPanel: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const title = str(props, "title", "How it works");
  const items = strList(props, "items", [
    "Connect your footage",
    "Pick a preset & style",
    "Export in one click",
  ]);
  const eCard = useEnter(0, "slide");
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "6%",
      }}
    >
      <Card
        accent={p.accent}
        glow
        style={{
          width: "min(760px, 84%)",
          padding: "44px 48px",
          opacity: eCard,
          transform: `translateY(${ease(eCard, [0, 1], [50, 0])}px)`,
        }}
      >
        <div
          style={{
            fontFamily: p.heading,
            fontWeight: 800,
            fontSize: 46,
            color: ON_CARD,
            marginBottom: 28,
          }}
        >
          {title}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          {items.slice(0, 6).map((it, i) => (
            <NumberedRow key={`${it}-${i}`} text={it} index={i} fps={fps} palette={p} />
          ))}
        </div>
      </Card>
    </div>
  );
};

const NumberedRow: React.FC<{
  text: string;
  index: number;
  fps: number;
  palette: Palette;
}> = ({ text, index, fps, palette }) => {
  const e = useEnter(d(0.18 + index * 0.12, fps), "slide");
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 20,
        opacity: e,
        transform: `translateY(${ease(e, [0, 1], [26, 0])}px)`,
      }}
    >
      <div
        style={{
          fontFamily: palette.heading,
          fontWeight: 800,
          fontSize: 30,
          color: palette.accent,
          minWidth: 52,
          letterSpacing: 1,
        }}
      >
        {String(index + 1).padStart(2, "0")}
      </div>
      <div style={{ fontFamily: palette.body, fontSize: 30, fontWeight: 500, color: ON_CARD }}>
        {text}
      </div>
    </div>
  );
};

/**
 * statCounter (restyled) — one big count-up number + label, with an optional
 * `source` citation beneath. A number on screen with no provenance reads as
 * invented; the line is small and low-contrast on purpose so it substantiates
 * the stat without competing with it.
 */
const StatCounter: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const target = num(props, "value", 100);
  const prefix = str(props, "prefix", "");
  const suffix = str(props, "suffix", "");
  const label = str(props, "label", "customers");
  const source = str(props, "source", "");
  const e = useEnter(0, "smooth");
  // Trails the headline so the eye lands on the number first.
  const eSource = useEnter(d(0.35, fps), "smooth");
  const current = useCountUp(target);
  return (
    <Center pad="8%">
      <div
        style={{
          fontFamily: p.heading,
          fontWeight: 900,
          fontSize: "clamp(96px, calc(20 * var(--vw)), 340px)",
          lineHeight: 0.9,
          color: p.accent,
          letterSpacing: -3,
          opacity: e,
          transform: `scale(${ease(e, [0, 1], [0.86, 1])})`,
          textShadow: `0 0 60px ${hexA(p.accent, 0.35)}`,
        }}
      >
        {prefix}
        {current.toLocaleString()}
        {suffix}
      </div>
      {/* The label is the thing being priced — it has to survive compositing
          over footage. At 66% white with no shadow it disappeared entirely on
          a busy plate, leaving a number floating with nothing to name it. */}
      {label && (
        <div
          style={{
            marginTop: 10,
            fontFamily: p.body,
            fontSize: "clamp(34px, calc(5 * var(--vw)), 78px)",
            fontWeight: 800,
            letterSpacing: capsTracking(18),
            textTransform: "uppercase",
            color: p.text,
            opacity: e,
            textShadow: SHADOW.text,
          }}
        >
          {label}
        </div>
      )}
      {source && (
        <div
          style={{
            marginTop: 14,
            fontFamily: p.body,
            fontSize: "clamp(20px, calc(2.4 * var(--vw)), 38px)",
            fontWeight: 600,
            letterSpacing: capsTracking(8),
            color: hexA(p.text, 0.88),
            opacity: eSource,
            textShadow: SHADOW.text,
          }}
        >
          {source}
        </div>
      )}
    </Center>
  );
};

/** statRow — 3 KPI numbers count up together on a card. */
const StatRow: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const values = [num(props, "value1", 128), num(props, "value2", 94), num(props, "value3", 12)];
  const labels = [
    str(props, "label1", "Projects"),
    str(props, "label2", "% Faster"),
    str(props, "label3", "Awards"),
  ];
  const suffixes = [str(props, "suffix1", ""), str(props, "suffix2", "%"), str(props, "suffix3", "")];
  const source = str(props, "source", "");
  const eCard = useEnter(0, "slide");
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "6%",
      }}
    >
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          width: "min(940px, 92%)",
        }}
      >
        <Card
          accent={p.accent}
          glow
          style={{
            display: "flex",
            width: "100%",
            opacity: eCard,
            transform: `translateY(${ease(eCard, [0, 1], [40, 0])}px)`,
          }}
        >
          {values.map((v, i) => (
            <StatCell
              key={i}
              value={v}
              suffix={suffixes[i] ?? ""}
              label={labels[i] ?? ""}
              palette={p}
              index={i}
              divider={i > 0}
            />
          ))}
        </Card>
        {source && (
          <div
            style={{
              marginTop: 14,
              fontFamily: p.body,
              fontSize: "clamp(12px, calc(1.3 * var(--vw)), 20px)",
              fontWeight: 500,
              letterSpacing: capsTracking(8),
              color: hexA(p.muted, 0.75),
              opacity: eCard,
            }}
          >
            {source}
          </div>
        )}
      </div>
    </div>
  );
};

const StatCell: React.FC<{
  value: number;
  suffix: string;
  label: string;
  palette: Palette;
  index: number;
  divider: boolean;
}> = ({ value, suffix, label, palette, index, divider }) => {
  const { fps } = useVideoConfig();
  const current = useCountUp(value, d(0.15 + index * 0.1, fps));
  const e = useEnter(d(0.15 + index * 0.1, fps), "smooth");
  return (
    <div
      style={{
        flex: 1,
        padding: "40px 24px",
        textAlign: "center",
        borderLeft: divider ? `1px solid ${hexA("#ffffff", 0.1)}` : "none",
        opacity: e,
        transform: `translateY(${ease(e, [0, 1], [18, 0])}px)`,
      }}
    >
      <div style={{ fontFamily: palette.heading, fontWeight: 900, fontSize: 82, color: palette.accent, lineHeight: 1 }}>
        {current.toLocaleString()}
        {suffix}
      </div>
      <div
        style={{
          marginTop: 10,
          fontFamily: palette.body,
          fontSize: 22,
          fontWeight: 600,
          letterSpacing: 1.5,
          textTransform: "uppercase",
          color: ON_CARD_MUTED,
        }}
      >
        {label}
      </div>
    </div>
  );
};

/** checklistCard — items tick in sequentially with a check glyph. */
const ChecklistCard: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const title = str(props, "title", "What's included");
  const items = strList(props, "items", [
    "4K export, no watermark",
    "Unlimited projects",
    "AI captions & style presets",
    "Priority rendering",
  ]);
  const eCard = useEnter(0, "slide");
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "6%",
      }}
    >
      <Card
        accent={p.accent}
        glow
        style={{
          width: "min(720px, 86%)",
          padding: "42px 46px",
          opacity: eCard,
          transform: `translateY(${ease(eCard, [0, 1], [44, 0])}px)`,
        }}
      >
        <div style={{ fontFamily: p.heading, fontWeight: 800, fontSize: 42, color: ON_CARD, marginBottom: 26 }}>
          {title}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          {items.slice(0, 6).map((it, i) => (
            <CheckRow key={`${it}-${i}`} text={it} index={i} fps={fps} palette={p} />
          ))}
        </div>
      </Card>
    </div>
  );
};

const CheckRow: React.FC<{
  text: string;
  index: number;
  fps: number;
  palette: Palette;
}> = ({ text, index, fps, palette }) => {
  const e = useEnter(d(0.2 + index * 0.14, fps), "pop");
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 18, opacity: ease(e, [0, 0.4], [0, 1]) }}>
      <div
        style={{
          width: 40,
          height: 40,
          borderRadius: 999,
          background: hexA(palette.accent, 0.16),
          border: `2px solid ${palette.accent}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: palette.accent,
          fontSize: 22,
          fontWeight: 900,
          transform: `scale(${ease(e, [0, 1], [0.3, 1])})`,
          flexShrink: 0,
        }}
      >
        ✓
      </div>
      <div style={{ fontFamily: palette.body, fontSize: 28, fontWeight: 500, color: ON_CARD }}>{text}</div>
    </div>
  );
};

/* ========================================================================== */
/* PANELS                                                                     */
/* ========================================================================== */

/** sidePanel — third-width card slides in with title + body + optional media. */
const SidePanel: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const kicker = optStr(props, "kicker");
  const title = str(props, "title", "The details");
  const body = str(props, "body", str(props, "subtitle", "A focused panel for context, quotes, or a caption that needs room to breathe."));
  const side = str(props, "side", "left") === "right" ? "right" : "left";
  const media = assetId(props);
  const showMedia = bool(props, "showMedia", media !== undefined);
  const e = useEnter(0, "slide");
  const eBody = useEnter(d(0.16, fps), "smooth");
  const dir = side === "left" ? -1 : 1;
  return (
    <div
      style={{
        position: "absolute",
        top: "8%",
        bottom: "8%",
        [side]: "6%",
        width: "34%",
        opacity: e,
        transform: `translateX(${ease(e, [0, 1], [dir * 90, 0])}px)`,
      }}
    >
      <Card accent={p.accent} glow style={{ height: "100%", display: "flex", flexDirection: "column" }}>
        {showMedia && (
          <div style={{ height: "42%", position: "relative", flexShrink: 0 }}>
            <PresetImg assetId={media} accent={p.accent} label="Pick media" />
            <div
              style={{
                position: "absolute",
                inset: 0,
                background: "linear-gradient(180deg, transparent 55%, rgba(16,16,22,0.95))",
              }}
            />
          </div>
        )}
        <div style={{ padding: "30px 32px", display: "flex", flexDirection: "column", gap: 14 }}>
          {kicker && <Kicker label={kicker} color={p.accent} fontFamily={p.body} fontSize={18} />}
          <div style={{ fontFamily: p.heading, fontWeight: 800, fontSize: 40, color: ON_CARD, lineHeight: 1.08 }}>
            {title}
          </div>
          <div
            style={{
              fontFamily: p.body,
              fontSize: 24,
              lineHeight: 1.5,
              color: ON_CARD_MUTED,
              opacity: eBody,
              transform: `translateY(${ease(eBody, [0, 1], [14, 0])}px)`,
            }}
          >
            {body}
          </div>
        </div>
      </Card>
    </div>
  );
};

/** framedMedia — user video in a rounded frame with a caption bar. */
const FramedMedia: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const caption = str(props, "caption", str(props, "title", "On location — behind the scenes"));
  const media = assetId(props);
  const isVideo = str(props, "mediaKind", "video") !== "image";
  const e = useEnter(0, "slide");
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "7%",
      }}
    >
      <div
        style={{
          width: "min(1100px, 86%)",
          opacity: e,
          transform: `translateY(${ease(e, [0, 1], [40, 0])}px) scale(${ease(e, [0, 1], [0.94, 1])})`,
          borderRadius: 24,
          overflow: "hidden",
          boxShadow: accentGlow(p.accent),
          border: `1px solid ${hexA("#ffffff", 0.1)}`,
        }}
      >
        <div style={{ aspectRatio: "16 / 9", position: "relative", background: "#0d0d12" }}>
          {isVideo ? (
            <PresetVideo assetId={media} accent={p.accent} label="Pick a clip" />
          ) : (
            <PresetImg assetId={media} accent={p.accent} label="Pick an image" />
          )}
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 14,
            padding: "18px 26px",
            background: "linear-gradient(180deg, rgba(24,24,32,0.96), rgba(14,14,20,0.98))",
          }}
        >
          <div style={{ width: 10, height: 10, borderRadius: 999, background: p.accent, boxShadow: `0 0 12px ${p.accent}` }} />
          <div style={{ fontFamily: p.body, fontSize: 26, fontWeight: 600, color: ON_CARD, letterSpacing: 0.3 }}>
            {caption}
          </div>
        </div>
      </div>
    </div>
  );
};

/** pipCircle — circular picture-in-picture of a user video. */
const PipCircle: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const media = assetId(props);
  const label = str(props, "label", str(props, "title", ""));
  const corner = str(props, "corner", "bottom-right");
  const size = num(props, "size", 320);
  const isVideo = str(props, "mediaKind", "video") !== "image";
  const e = useEnter(0, "pop");
  const vert = corner.startsWith("top") ? { top: "8%" } : { bottom: "8%" };
  const horiz = corner.endsWith("left") ? { left: "6%" } : { right: "6%" };
  return (
    <div
      style={{
        position: "absolute",
        ...vert,
        ...horiz,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 14,
        opacity: e,
        transform: `scale(${ease(e, [0, 1], [0.4, 1])})`,
      }}
    >
      <div
        style={{
          width: size,
          height: size,
          borderRadius: 999,
          overflow: "hidden",
          border: `4px solid ${p.accent}`,
          boxShadow: `0 12px 40px rgba(0,0,0,0.45), 0 0 0 6px ${hexA(p.accent, 0.18)}`,
          background: "#0d0d12",
        }}
      >
        {isVideo ? (
          <PresetVideo assetId={media} accent={p.accent} radius={999} label="Clip" />
        ) : (
          <PresetImg assetId={media} accent={p.accent} radius={999} label="Image" />
        )}
      </div>
      {label && (
        <div
          style={{
            fontFamily: p.body,
            fontSize: 24,
            fontWeight: 700,
            color: "#ffffff",
            background: hexA("#0a0a0e", 0.7),
            padding: "6px 18px",
            borderRadius: 999,
            textShadow: SHADOW.text,
          }}
        >
          {label}
        </div>
      )}
    </div>
  );
};

/* ========================================================================== */
/* COLLAGES                                                                   */
/* ========================================================================== */

/** photoGrid — 2x2 of user images with a staggered scale-in. */
const PhotoGrid: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const cells = [0, 1, 2, 3];
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "5%",
      }}
    >
      <div
        style={{
          width: "min(1000px, 88%)",
          aspectRatio: "1 / 1",
          maxHeight: "88%",
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gridTemplateRows: "1fr 1fr",
          gap: 16,
        }}
      >
        {cells.map((i) => (
          <GridCell key={i} index={i} fps={fps} accent={p.accent} assetId={assetIdAt(props, i)} />
        ))}
      </div>
    </div>
  );
};

const GridCell: React.FC<{
  index: number;
  fps: number;
  accent: string;
  assetId?: string;
}> = ({ index, fps, accent, assetId: id }) => {
  const e = useEnter(d(index * 0.1, fps), "pop");
  return (
    <div
      style={{
        borderRadius: 18,
        overflow: "hidden",
        boxShadow: SHADOW.card,
        border: `1px solid ${hexA("#ffffff", 0.08)}`,
        opacity: ease(e, [0, 0.5], [0, 1]),
        transform: `scale(${ease(e, [0, 1], [0.82, 1])})`,
      }}
    >
      <PresetImg assetId={id} accent={accent} radius={18} label={`Image ${index + 1}`} />
    </div>
  );
};

/** filmstripRow — 3 user media in a row sliding across. */
const FilmstripRow: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const cells = [0, 1, 2];
  const isVideo = str(props, "mediaKind", "image") !== "image";
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "6%",
        gap: 18,
      }}
    >
      {cells.map((i) => (
        <FilmCell
          key={i}
          index={i}
          fps={fps}
          accent={p.accent}
          assetId={assetIdAt(props, i)}
          isVideo={isVideo}
        />
      ))}
    </div>
  );
};

const FilmCell: React.FC<{
  index: number;
  fps: number;
  accent: string;
  assetId?: string;
  isVideo: boolean;
}> = ({ index, fps, accent, assetId: id, isVideo }) => {
  const e = useEnter(d(index * 0.12, fps), "slide");
  return (
    <div
      style={{
        flex: 1,
        maxWidth: 380,
        aspectRatio: "3 / 4",
        borderRadius: 16,
        overflow: "hidden",
        boxShadow: SHADOW.card,
        border: `1px solid ${hexA("#ffffff", 0.08)}`,
        opacity: e,
        transform: `translateX(${ease(e, [0, 1], [(index - 1) * 60 + 40, 0])}px) translateY(${ease(e, [0, 1], [20, 0])}px)`,
      }}
    >
      {isVideo ? (
        <PresetVideo assetId={id} accent={accent} radius={16} label={`Clip ${index + 1}`} />
      ) : (
        <PresetImg assetId={id} accent={accent} radius={16} label={`Image ${index + 1}`} />
      )}
    </div>
  );
};

/** splitDuo — two user videos side-by-side with a diagonal divider. */
const SplitDuo: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const left = assetIdAt(props, 0);
  const right = assetIdAt(props, 1);
  const labelL = str(props, "labelLeft", "");
  const labelR = str(props, "labelRight", "");
  const isVideo = str(props, "mediaKind", "video") !== "image";
  const eL = useEnter(0, "slide");
  const eR = useEnter(d(0.08, fps), "slide");
  const eSeam = useEnter(d(0.16, fps), "smooth");
  const Media = isVideo ? PresetVideo : PresetImg;
  return (
    <div style={{ position: "absolute", inset: 0, overflow: "hidden", background: "#08080c" }}>
      {/* left */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          clipPath: "polygon(0 0, 54% 0, 46% 100%, 0 100%)",
          transform: `translateX(${ease(eL, [0, 1], [-80, 0])}px)`,
          opacity: eL,
        }}
      >
        <Media assetId={left} accent={p.accent} label="Left clip" />
      </div>
      {/* right */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          clipPath: "polygon(54% 0, 100% 0, 100% 100%, 46% 100%)",
          transform: `translateX(${ease(eR, [0, 1], [80, 0])}px)`,
          opacity: eR,
        }}
      >
        <Media assetId={right} accent={p.accent} label="Right clip" />
      </div>
      {/* diagonal accent seam */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `linear-gradient(105deg, transparent 45.6%, ${p.accent} 46%, ${p.accent} 46.6%, transparent 47%)`,
          boxShadow: `0 0 30px ${hexA(p.accent, 0.5)}`,
          opacity: ease(eSeam, [0, 1], [0, 1]),
        }}
      />
      {labelL && <SplitLabel text={labelL} palette={p} side="left" />}
      {labelR && <SplitLabel text={labelR} palette={p} side="right" />}
    </div>
  );
};

const SplitLabel: React.FC<{ text: string; palette: Palette; side: "left" | "right" }> = ({
  text,
  palette,
  side,
}) => (
  <div
    style={{
      position: "absolute",
      bottom: "10%",
      [side]: "8%",
      fontFamily: palette.heading,
      fontWeight: 800,
      fontSize: 40,
      color: "#ffffff",
      textShadow: SHADOW.text,
      background: hexA("#0a0a0e", 0.55),
      padding: "8px 20px",
      borderRadius: 8,
      borderBottom: `3px solid ${palette.accent}`,
    }}
  >
    {text}
  </div>
);

/* ========================================================================== */
/* MISC                                                                       */
/* ========================================================================== */

/** progressBar (restyled) — labeled bar that grows to a target %. */
const ProgressBar: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const label = str(props, "label", "Loading assets");
  const pct = Math.max(0, Math.min(100, num(props, "value", 72)));
  const grow = spring({ frame: useCurrentFrame(), fps, config: { damping: 26, stiffness: 80 } });
  const filled = interpolate(grow, [0, 1], [0, pct]);
  return (
    <div
      style={{
        position: "absolute",
        left: "10%",
        right: "10%",
        top: "50%",
        transform: "translateY(-50%)",
        display: "flex",
        flexDirection: "column",
        gap: 16,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
        <div style={{ color: "#ffffff", fontSize: 34, fontWeight: 700, fontFamily: p.body, textShadow: SHADOW.text }}>
          {label}
        </div>
        <div style={{ color: p.accent, fontSize: 40, fontWeight: 900, fontFamily: p.heading }}>
          {Math.round(filled)}%
        </div>
      </div>
      <div
        style={{
          height: 16,
          background: hexA("#ffffff", 0.12),
          borderRadius: 999,
          overflow: "hidden",
          boxShadow: "inset 0 1px 3px rgba(0,0,0,0.4)",
        }}
      >
        <div
          style={{
            width: `${filled}%`,
            height: "100%",
            background: `linear-gradient(90deg, ${hexA(p.accent, 0.8)}, ${p.accent})`,
            borderRadius: 999,
            boxShadow: `0 0 18px ${hexA(p.accent, 0.7)}`,
          }}
        />
      </div>
    </div>
  );
};

/** endCard (restyled) — dim scrim, big thanks + CTA pill. */
const EndCard: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps } = useVideoConfig();
  const title = str(props, "title", "Thanks for watching");
  const cta = str(props, "cta", str(props, "subtitle", "Subscribe for more"));
  const handle = optStr(props, "handle");
  const e = useEnter(0, "smooth");
  const eCta = useEnter(d(0.2, fps), "pop");
  const onAccent = luminance(p.accent) > 0.6 ? "#0a0a0e" : "#ffffff";
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 30,
        background: "radial-gradient(ellipse at center, rgba(8,8,12,0.5), rgba(8,8,12,0.82))",
      }}
    >
      <div
        style={{
          color: "#ffffff",
          fontSize: "clamp(52px, calc(9 * var(--vw)), 120px)",
          fontWeight: 900,
          fontFamily: p.heading,
          textAlign: "center",
          letterSpacing: -1.5,
          opacity: e,
          transform: `translateY(${ease(e, [0, 1], [30, 0])}px)`,
          textShadow: SHADOW.text,
        }}
      >
        {title}
      </div>
      {cta && (
        <div
          style={{
            padding: "16px 42px",
            background: p.accent,
            color: onAccent,
            fontSize: 36,
            fontWeight: 800,
            borderRadius: 999,
            fontFamily: p.body,
            opacity: eCta,
            transform: `scale(${ease(eCta, [0, 1], [0.7, 1])})`,
            boxShadow: `0 12px 40px ${hexA(p.accent, 0.5)}`,
          }}
        >
          {cta}
        </div>
      )}
      {handle && (
        <div style={{ color: "rgba(255,255,255,0.7)", fontSize: 28, fontFamily: p.body, letterSpacing: 1, opacity: e }}>
          {handle}
        </div>
      )}
    </div>
  );
};

/** calloutBox (migrated) — accent-bordered card in the corner. */
const CalloutBox: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const title = str(props, "title", "Pro tip");
  const body = str(props, "body", str(props, "subtitle", "Hold Shift while dragging to snap to the grid."));
  const e = useEnter(0, "pop");
  return (
    <div
      style={{
        position: "absolute",
        top: "16%",
        right: "7%",
        maxWidth: "38%",
        opacity: e,
        transform: `scale(${ease(e, [0, 1], [0.86, 1])}) translateY(${ease(e, [0, 1], [-16, 0])}px)`,
      }}
    >
      <Card accent={p.accent} glow style={{ padding: "26px 30px", borderLeft: `4px solid ${p.accent}` }}>
        <div
          style={{
            fontFamily: p.body,
            fontSize: 18,
            fontWeight: 800,
            letterSpacing: 2,
            textTransform: "uppercase",
            color: p.accent,
            marginBottom: 10,
          }}
        >
          {title}
        </div>
        <div style={{ fontFamily: p.body, fontSize: 27, lineHeight: 1.4, color: ON_CARD, fontWeight: 500 }}>
          {body}
        </div>
      </Card>
    </div>
  );
};

/** countdownRing — SVG progress ring counting down to a number. */
const CountdownRing: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps, durationInFrames } = useVideoConfig();
  const frame = useCurrentFrame();
  const from = Math.max(1, Math.round(num(props, "from", 3)));
  const label = str(props, "label", "");
  // Progress 0..1 across the item's own duration (fps-safe).
  const total = Math.max(1, durationInFrames);
  const t = Math.min(1, frame / total);
  const remaining = Math.max(0, Math.ceil(from * (1 - t)));
  const shown = remaining === 0 ? (str(props, "endText", "GO") || "GO") : String(remaining);
  const size = 420;
  const stroke = 16;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const dash = circ * (1 - t);
  const pulse = useEnter((Math.floor(t * from) * fps) / from, "pop");
  return (
    <Center>
      <div style={{ position: "relative", width: size, height: size }}>
        <svg width={size} height={size} style={{ transform: "rotate(-90deg)" }}>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={hexA("#ffffff", 0.12)} strokeWidth={stroke} />
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={p.accent}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={circ}
            strokeDashoffset={dash}
            style={{ filter: `drop-shadow(0 0 10px ${hexA(p.accent, 0.7)})` }}
          />
        </svg>
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontFamily: p.heading,
            fontWeight: 900,
            fontSize: remaining === 0 ? 120 : 190,
            color: "#ffffff",
            textShadow: SHADOW.text,
            transform: `scale(${ease(pulse, [0, 1], [0.7, 1])})`,
          }}
        >
          {shown}
        </div>
      </div>
      {label && (
        <div
          style={{
            marginTop: 24,
            fontFamily: p.body,
            fontSize: 30,
            fontWeight: 600,
            letterSpacing: capsTracking(30),
            textTransform: "uppercase",
            color: p.muted,
          }}
        >
          {label}
        </div>
      )}
    </Center>
  );
};

/** confettiBurst — deterministic pseudo-random particle burst behind a title. */
const ConfettiBurst: React.FC<{ props: Props }> = ({ props }) => {
  const p = usePalette(props);
  const { fps, durationInFrames } = useVideoConfig();
  const frame = useCurrentFrame();
  const title = str(props, "title", "🎉  Congrats!");
  const count = Math.max(10, Math.min(160, num(props, "count", 90)));
  const palette = [p.accent, "#ffffff", hexA(p.accent, 0.6), "#ffd54a", "#4ade80"];
  const particles = makeParticles(str(props, "seed", "confetti"), count, palette);
  const t = frame / Math.max(1, durationInFrames);
  const e = useEnter(0, "pop");
  return (
    <div style={{ position: "absolute", inset: 0, overflow: "hidden" }}>
      {particles.map((pt, i) => {
        const local = Math.max(0, t - pt.delay);
        const y = pt.y0 + local * 140; // fall down the canvas (% units)
        const x = pt.x + Math.sin((local + pt.delay) * 6) * pt.drift * 0.1 + pt.drift * local;
        const rot = pt.rot + local * 720;
        const fade = interpolate(local, [0, 0.1, 0.85, 1], [0, 1, 1, 0], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        });
        return (
          <div
            key={i}
            style={{
              position: "absolute",
              left: `${x}%`,
              top: `${y}%`,
              width: pt.size,
              height: pt.size * 0.6,
              background: pt.color,
              borderRadius: 2,
              opacity: fade,
              transform: `rotate(${rot}deg)`,
            }}
          />
        );
      })}
      <Center>
        <div
          style={{
            fontFamily: p.heading,
            fontWeight: 900,
            fontSize: "clamp(56px, calc(11 * var(--vw)), 170px)",
            color: "#ffffff",
            textShadow: SHADOW.text,
            letterSpacing: -1,
            opacity: e,
            transform: `scale(${ease(e, [0, 1], [0.8, 1])})`,
          }}
        >
          {title}
        </div>
      </Center>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* Component map                                                              */
/* -------------------------------------------------------------------------- */

export type PresetComponent = React.FC<{ props: Props }>;

/** Every preset component keyed by its registry name. */
export const PRESET_COMPONENTS: Record<string, PresetComponent> = {
  // text
  boldStatement: BoldStatement,
  titleDuo: TitleDuo,
  boldItalicDuo: BoldItalicDuo,
  elegantTitleSplit: ElegantTitleSplit,
  kineticWords: KineticWords,
  quoteBlock: QuoteBlock,
  titleCard: TitleCard,
  // lower-thirds
  lowerThird: LowerThird,
  lowerThirdMinimal: LowerThirdMinimal,
  lowerThirdBadge: LowerThirdBadge,
  lowerThirdSocial: LowerThirdSocial,
  nameTag: NameTag,
  // info-cards
  slideUpPanel: SlideUpPanel,
  statCounter: StatCounter,
  statRow: StatRow,
  checklistCard: ChecklistCard,
  // panels
  sidePanel: SidePanel,
  framedMedia: FramedMedia,
  pipCircle: PipCircle,
  // collages
  photoGrid: PhotoGrid,
  filmstripRow: FilmstripRow,
  splitDuo: SplitDuo,
  // misc
  progressBar: ProgressBar,
  endCard: EndCard,
  calloutBox: CalloutBox,
  countdownRing: CountdownRing,
  confettiBurst: ConfettiBurst,
};

// Re-export for the placeholder path.
export { AssetSlab };
