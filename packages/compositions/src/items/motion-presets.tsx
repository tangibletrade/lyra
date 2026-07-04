import React from "react";
import { spring, useCurrentFrame, useVideoConfig, interpolate } from "remotion";
import { useProjectStyle } from "../lyra-context.js";
import { resolvePresetAccent, resolvePresetFont } from "../style-apply.js";

/**
 * Built-in motion-graphic presets. Each takes a loose `props` bag and is
 * spring-animated on entrance. The dynamic `code` path is handled elsewhere
 * (dynamic-mg); unknown presets render a labeled placeholder.
 *
 * Style application: `accentColor` prop wins; otherwise falls back to the
 * project style's accent (or the built-in violet). Fonts come from the project
 * style when present.
 */

type Props = Record<string, unknown>;

function str(p: Props, key: string, fb: string): string {
  const v = p[key];
  return typeof v === "string" ? v : fb;
}
function num(p: Props, key: string, fb: number): number {
  const v = p[key];
  return typeof v === "number" ? v : fb;
}

/** Optional explicit string prop (undefined when unset), for style fallback. */
function optStr(p: Props, key: string): string | undefined {
  const v = p[key];
  return typeof v === "string" ? v : undefined;
}

function useEntrance(delay = 0) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({
    frame: frame - delay,
    fps,
    config: { damping: 18, stiffness: 120, mass: 0.8 },
  });
}

const LowerThird: React.FC<{ props: Props }> = ({ props }) => {
  const e = useEntrance();
  const style = useProjectStyle();
  const accent = resolvePresetAccent(optStr(props, "accentColor"), style);
  const font = resolvePresetFont(style);
  const headingFont = resolvePresetFont(style, true);
  const title = str(props, "title", "Title");
  const subtitle = str(props, "subtitle", "");
  const x = interpolate(e, [0, 1], [-60, 0]);
  return (
    <div
      style={{
        position: "absolute",
        left: "8%",
        bottom: "12%",
        transform: `translateX(${x}px)`,
        opacity: e,
        display: "flex",
        flexDirection: "column",
        gap: 4,
      }}
    >
      <div style={{ height: 6, width: 80, background: accent, borderRadius: 3 }} />
      <div
        style={{
          background: "rgba(10,10,14,0.82)",
          padding: "14px 22px",
          borderRadius: 8,
          borderLeft: `4px solid ${accent}`,
        }}
      >
        <div style={{ color: "#fff", fontSize: 44, fontWeight: 800, fontFamily: headingFont }}>
          {title}
        </div>
        {subtitle && (
          <div style={{ color: "#c9c9d4", fontSize: 26, fontFamily: font }}>
            {subtitle}
          </div>
        )}
      </div>
    </div>
  );
};

const TitleCard: React.FC<{ props: Props }> = ({ props }) => {
  const e = useEntrance();
  const e2 = useEntrance(10);
  const style = useProjectStyle();
  const title = str(props, "title", "Title Card");
  const subtitle = str(props, "subtitle", "");
  const accent = resolvePresetAccent(optStr(props, "accentColor"), style);
  const font = resolvePresetFont(style);
  const headingFont = resolvePresetFont(style, true);
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
      }}
    >
      <div
        style={{
          opacity: e,
          transform: `translateY(${interpolate(e, [0, 1], [30, 0])}px)`,
          color: "#fff",
          fontSize: 96,
          fontWeight: 900,
          fontFamily: headingFont,
          textAlign: "center",
        }}
      >
        {title}
      </div>
      {subtitle && (
        <div
          style={{
            opacity: e2,
            color: accent,
            fontSize: 38,
            fontWeight: 600,
            fontFamily: font,
          }}
        >
          {subtitle}
        </div>
      )}
    </div>
  );
};

const StatCounter: React.FC<{ props: Props }> = ({ props }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const e = useEntrance();
  const style = useProjectStyle();
  const target = num(props, "value", 100);
  const prefix = str(props, "prefix", "");
  const suffix = str(props, "suffix", "");
  const label = str(props, "label", "");
  const accent = resolvePresetAccent(optStr(props, "accentColor"), style);
  const font = resolvePresetFont(style);
  const headingFont = resolvePresetFont(style, true);
  const countProgress = spring({ frame, fps, config: { damping: 30, stiffness: 60 } });
  const current = Math.round(interpolate(countProgress, [0, 1], [0, target]));
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        opacity: e,
      }}
    >
      <div style={{ color: accent, fontSize: 140, fontWeight: 900, fontFamily: headingFont }}>
        {prefix}
        {current.toLocaleString()}
        {suffix}
      </div>
      {label && (
        <div style={{ color: "#c9c9d4", fontSize: 40, fontFamily: font }}>{label}</div>
      )}
    </div>
  );
};

const CalloutBox: React.FC<{ props: Props }> = ({ props }) => {
  const e = useEntrance();
  const style = useProjectStyle();
  const accent = resolvePresetAccent(optStr(props, "accentColor"), style);
  const font = resolvePresetFont(style);
  const headingFont = resolvePresetFont(style, true);
  const title = str(props, "title", "Callout");
  const body = str(props, "body", str(props, "subtitle", ""));
  return (
    <div
      style={{
        position: "absolute",
        top: "18%",
        right: "8%",
        maxWidth: "36%",
        transform: `scale(${interpolate(e, [0, 1], [0.85, 1])})`,
        opacity: e,
        background: "rgba(20,20,26,0.9)",
        border: `2px solid ${accent}`,
        borderRadius: 14,
        padding: "20px 24px",
      }}
    >
      <div style={{ color: accent, fontSize: 30, fontWeight: 800, fontFamily: headingFont }}>
        {title}
      </div>
      {body && (
        <div style={{ color: "#e4e4ee", fontSize: 24, marginTop: 8, fontFamily: font }}>
          {body}
        </div>
      )}
    </div>
  );
};

const ProgressBar: React.FC<{ props: Props }> = ({ props }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const style = useProjectStyle();
  const accent = resolvePresetAccent(optStr(props, "accentColor"), style);
  const font = resolvePresetFont(style);
  const label = str(props, "label", "");
  const pct = Math.max(0, Math.min(100, num(props, "value", 75)));
  const grow = spring({ frame, fps, config: { damping: 26, stiffness: 80 } });
  const filled = interpolate(grow, [0, 1], [0, pct]);
  return (
    <div
      style={{
        position: "absolute",
        left: "10%",
        right: "10%",
        bottom: "18%",
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      {label && (
        <div style={{ color: "#fff", fontSize: 30, fontWeight: 700, fontFamily: font }}>
          {label} {Math.round(filled)}%
        </div>
      )}
      <div style={{ height: 18, background: "rgba(255,255,255,0.15)", borderRadius: 9 }}>
        <div
          style={{
            width: `${filled}%`,
            height: "100%",
            background: accent,
            borderRadius: 9,
          }}
        />
      </div>
    </div>
  );
};

const EndCard: React.FC<{ props: Props }> = ({ props }) => {
  const e = useEntrance();
  const style = useProjectStyle();
  const title = str(props, "title", "Thanks for watching");
  const cta = str(props, "cta", str(props, "subtitle", ""));
  const accent = resolvePresetAccent(optStr(props, "accentColor"), style);
  const font = resolvePresetFont(style);
  const headingFont = resolvePresetFont(style, true);
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 24,
        background: "rgba(8,8,12,0.55)",
        opacity: e,
      }}
    >
      <div style={{ color: "#fff", fontSize: 84, fontWeight: 900, fontFamily: headingFont, textAlign: "center" }}>
        {title}
      </div>
      {cta && (
        <div
          style={{
            padding: "14px 34px",
            background: accent,
            color: "#fff",
            fontSize: 34,
            fontWeight: 700,
            borderRadius: 999,
            fontFamily: font,
          }}
        >
          {cta}
        </div>
      )}
    </div>
  );
};

export const MOTION_PRESETS: Record<
  string,
  React.FC<{ props: Props }>
> = {
  lowerThird: LowerThird,
  titleCard: TitleCard,
  statCounter: StatCounter,
  calloutBox: CalloutBox,
  progressBar: ProgressBar,
  endCard: EndCard,
};

export const PRESET_NAMES = Object.keys(MOTION_PRESETS);
