import { ProjectStyle } from "./schema.js";

/**
 * Built-in project style presets (Wave 5). Each is a full {@link ProjectStyle}
 * with web-safe CSS font stacks (no font loading required — every stack ends in
 * a generic family the renderer always has). Applied project-wide as fallbacks
 * by the compositions renderer: titles use `headingFont`, body/captions use
 * `bodyFont`, colors seed text/background/accent/caption-highlight.
 *
 * The `browseTemplatesAndStyles` MCP tool and the setup wizard expose these by
 * name; `setTemplate` / `setProjectStyle` apply them.
 */

export interface StylePreset extends ProjectStyle {
  /** One-line human/agent-facing description. */
  description: string;
}

/** Parse a preset through the schema so it is guaranteed valid. */
function preset(p: StylePreset): StylePreset {
  ProjectStyle.parse(p);
  return p;
}

export const STYLE_PRESETS: StylePreset[] = [
  preset({
    name: "Lyra Default",
    description:
      "The house style — clean Inter/system-ui type on a dark canvas with a violet accent. A safe, modern default for any edit.",
    headingFont: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
    bodyFont: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
    colors: {
      background: "#0b0b12",
      text: "#ffffff",
      accent: "#8b5cf6",
      captionHighlight: "#a78bfa",
    },
    captionTemplate: "clean-bottom",
  }),
  preset({
    name: "Elegant Editorial",
    description:
      "A refined magazine look — Georgia serif on warm cream, understated gold accent. Great for interviews, docs and thoughtful pieces.",
    headingFont: "Georgia, 'Times New Roman', Times, serif",
    bodyFont: "Georgia, 'Times New Roman', Times, serif",
    colors: {
      background: "#f6f1e7",
      text: "#2b2620",
      accent: "#b8863b",
      captionHighlight: "#b8863b",
    },
    captionTemplate: "subtle-lower",
  }),
  preset({
    name: "Artistic Script",
    description:
      "Expressive hand-lettered headings (Brush Script) over readable Georgia body. Playful, personal, wedding/lifestyle vibe.",
    headingFont: "'Brush Script MT', 'Segoe Script', cursive",
    bodyFont: "Georgia, 'Times New Roman', serif",
    colors: {
      background: "#1a1420",
      text: "#f7efe6",
      accent: "#e08bb0",
      captionHighlight: "#e08bb0",
    },
    captionTemplate: "clean-bottom",
  }),
  preset({
    name: "Bold Impact",
    description:
      "Maximum-contrast poster energy — heavy Impact/Arial Black caps, blazing red accent on black. For hype edits, sports, sales.",
    headingFont: "Impact, 'Arial Black', 'Haettenschweiler', sans-serif",
    bodyFont: "'Arial Black', Arial, sans-serif",
    colors: {
      background: "#000000",
      text: "#ffffff",
      accent: "#ff2d2d",
      captionHighlight: "#ff2d2d",
    },
    captionTemplate: "bold-center-word",
  }),
  preset({
    name: "Clean Light",
    description:
      "Bright, airy and minimal — system-ui on near-white with a calm blue accent. Ideal for tutorials, product and corporate.",
    headingFont: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
    bodyFont: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
    colors: {
      background: "#fbfbfd",
      text: "#1c1c22",
      accent: "#2563eb",
      captionHighlight: "#2563eb",
    },
    captionTemplate: "clean-bottom",
  }),
  preset({
    name: "Retro Terminal",
    description:
      "8-bit hacker vibe — monospaced Courier in amber on near-black, like an old CRT. For tech, coding and lo-fi edits.",
    headingFont: "'Courier New', Courier, monospace",
    bodyFont: "'Courier New', Courier, monospace",
    colors: {
      background: "#0a0a04",
      text: "#ffb000",
      accent: "#ffcf40",
      captionHighlight: "#ffe600",
    },
    captionTemplate: "clean-bottom",
  }),
  preset({
    name: "Neon Glow",
    description:
      "Cyberpunk neon — heavy Arial Black caps glowing cyan/magenta on pure black. High-energy for nightlife, gaming, music.",
    headingFont: "'Arial Black', Arial, sans-serif",
    bodyFont: "Arial, 'Helvetica Neue', sans-serif",
    colors: {
      background: "#04040a",
      text: "#22e1ff",
      accent: "#ff2fd0",
      captionHighlight: "#ff2fd0",
    },
    captionTemplate: "karaoke-highlight",
  }),
  preset({
    name: "Minimal Mono",
    description:
      "Austere grayscale — Consolas monospace, no color at all. Understated and typographic; lets the footage carry the piece.",
    headingFont: "Consolas, 'SF Mono', 'Courier New', monospace",
    bodyFont: "Consolas, 'SF Mono', 'Courier New', monospace",
    colors: {
      background: "#141414",
      text: "#eaeaea",
      accent: "#9a9a9a",
      captionHighlight: "#ffffff",
    },
    captionTemplate: "subtle-lower",
  }),
];

const STYLE_BY_NAME = new Map(STYLE_PRESETS.map((s) => [s.name, s]));

/** Look up a style preset by name (undefined if unknown). */
export function getStylePreset(name: string): StylePreset | undefined {
  return STYLE_BY_NAME.get(name);
}

/** All style preset names. */
export const STYLE_PRESET_NAMES: string[] = STYLE_PRESETS.map((s) => s.name);
