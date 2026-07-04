import { CaptionStyle } from "./schema.js";

/**
 * Built-in caption style presets (Wave 3). Each is a full {@link CaptionStyle}
 * matching the schema so it can be dropped onto a CaptionItem directly. The
 * MCP `listCaptionTemplates` tool exposes these by name, and `addCaptions`
 * accepts a template name in its `style` param.
 *
 * Keep this list to the 4 named presets called out in AI-SPEC:
 *   clean-bottom, karaoke-highlight, bold-center-word, subtle-lower.
 */

export interface CaptionTemplate {
  name: string;
  label: string;
  description: string;
  style: CaptionStyle;
}

/** Parse a partial style through the schema so defaults fill in. */
function style(partial: Record<string, unknown>): CaptionStyle {
  return CaptionStyle.parse(partial);
}

export const CAPTION_TEMPLATES: CaptionTemplate[] = [
  {
    name: "clean-bottom",
    label: "Clean Bottom",
    description:
      "Neutral white subtitles with a soft dark backing near the bottom — the safe default for talking-head footage.",
    style: style({
      fontFamily: "Inter",
      fontSize: 48,
      fill: "#ffffff",
      activeFill: "#ffffff",
      stroke: { color: "#000000", width: 2 },
      background: "rgba(0,0,0,0.55)",
      align: "center",
      maxWords: 0,
      uppercase: false,
    }),
  },
  {
    name: "karaoke-highlight",
    label: "Karaoke Highlight",
    description:
      "Full line shown at once; the currently-spoken word lights up in yellow (karaoke follow-along). Great for music and hype edits.",
    style: style({
      fontFamily: "Inter",
      fontSize: 52,
      fill: "#ffffff",
      activeFill: "#ffe600",
      stroke: { color: "#000000", width: 3 },
      align: "center",
      maxWords: 0,
      uppercase: false,
    }),
  },
  {
    name: "bold-center-word",
    label: "Bold Center Word",
    description:
      "One or two big uppercase words at a time, centered — the punchy TikTok/Reels look. Words swap as they are spoken.",
    style: style({
      fontFamily: "Inter",
      fontSize: 84,
      fill: "#ffffff",
      activeFill: "#ffe600",
      stroke: { color: "#000000", width: 6 },
      align: "center",
      maxWords: 2,
      uppercase: true,
    }),
  },
  {
    name: "subtle-lower",
    label: "Subtle Lower",
    description:
      "Small, understated lower-third captions with no background — for documentary / vlog styles where captions should not dominate.",
    style: style({
      fontFamily: "Inter",
      fontSize: 36,
      fill: "#f2f2f2",
      activeFill: "#f2f2f2",
      stroke: { color: "#000000", width: 1 },
      align: "center",
      maxWords: 0,
      uppercase: false,
    }),
  },
];

const BY_NAME = new Map(CAPTION_TEMPLATES.map((t) => [t.name, t]));

/** Look up a caption template by name (undefined if unknown). */
export function getCaptionTemplate(name: string): CaptionTemplate | undefined {
  return BY_NAME.get(name);
}

/** All template names. */
export const CAPTION_TEMPLATE_NAMES: string[] = CAPTION_TEMPLATES.map(
  (t) => t.name,
);

/**
 * Resolve a caption `style` argument that may be a template name (string), an
 * inline partial style object, or undefined. Returns a full parsed CaptionStyle
 * (or undefined to let the item schema default apply). Unknown template names
 * fall through to the schema default rather than throwing.
 */
export function resolveCaptionStyle(
  input: string | Record<string, unknown> | undefined,
): CaptionStyle | undefined {
  if (input == null) return undefined;
  if (typeof input === "string") {
    const tmpl = getCaptionTemplate(input);
    return tmpl ? tmpl.style : undefined;
  }
  // Inline object: parse through the schema (fills defaults, validates).
  return CaptionStyle.parse(input);
}
