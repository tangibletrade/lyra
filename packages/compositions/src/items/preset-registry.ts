import React from "react";
import type { ProjectStyle } from "@lyra/timeline";
import { LyraProvider, type LyraRuntime } from "../lyra-context.js";
import { PRESET_COMPONENTS } from "./preset-library.js";

/**
 * Preset registry (Wave 6, Agent C).
 *
 * The registry is the single source of truth for the designed preset library:
 * the compositions renderer dispatches on it, the MCP `browsePresets` tool reads
 * it, and the web preset browser renders a thumbnail per entry (composition =
 * `renderPreset(name, defaultProps)` at `previewFrame`).
 *
 * Every entry maps 1:1 to a component in {@link PRESET_COMPONENTS}. Adding a
 * preset means adding both a component (preset-library) and a def here.
 */

export type PresetCategory =
  | "text"
  | "lower-thirds"
  | "info-cards"
  | "panels"
  | "collages"
  | "misc";

export interface PresetDef {
  /** Stable id used as `props.preset` and the component-map key. */
  name: string;
  /** Human-facing title (browser cards, tooltips). */
  title: string;
  category: PresetCategory;
  /** One-liner for the MCP tool + card tooltip. */
  description: string;
  /** Seed props the browser adds the preset with (also drives thumbnails). */
  defaultProps: Record<string, unknown>;
  /** Suggested clip length in seconds (browser adds at this duration). */
  durationHint: number;
  /** Frame to thumbnail at — a representative, fully-entered moment. */
  previewFrame: number;
  /** True when the preset embeds user media (image/video) via assetIds/assetId. */
  usesAssets?: boolean;
}

/* -------------------------------------------------------------------------- */
/* The registry                                                               */
/* -------------------------------------------------------------------------- */

export const PRESET_REGISTRY: PresetDef[] = [
  /* ---- text ---- */
  {
    name: "boldStatement",
    title: "Bold Statement",
    category: "text",
    description: "One huge word slams in over a small kicker and subtitle.",
    defaultProps: { preset: "boldStatement", kicker: "Introducing", text: "IMPACT", subtitle: "a statement that lands" },
    durationHint: 3,
    previewFrame: 30,
  },
  {
    name: "titleDuo",
    title: "Title Duo",
    category: "text",
    description: "Two headings slide in from opposite edges with a rule between.",
    defaultProps: { preset: "titleDuo", title: "MAKE IT", subtitle: "MOVE" },
    durationHint: 3,
    previewFrame: 34,
  },
  {
    name: "boldItalicDuo",
    title: "Bold Italic Duo",
    category: "text",
    description: "A serif italic pair reveals with an elegant vertical offset.",
    defaultProps: { preset: "boldItalicDuo", title: "Crafted", subtitle: "with care" },
    durationHint: 3,
    previewFrame: 36,
  },
  {
    name: "elegantTitleSplit",
    title: "Elegant Title Split",
    category: "text",
    description: "Script heading, hairline rule draws in, small-caps subtitle.",
    defaultProps: { preset: "elegantTitleSplit", title: "Aurora", subtitle: "a nightly ritual" },
    durationHint: 3.5,
    previewFrame: 40,
  },
  {
    name: "kineticWords",
    title: "Kinetic Words",
    category: "text",
    description: "Words pop in one after another; highlight any word in accent.",
    defaultProps: { preset: "kineticWords", text: "one word at a time", highlight: 2 },
    durationHint: 3,
    previewFrame: 44,
  },
  {
    name: "quoteBlock",
    title: "Quote Block",
    category: "text",
    description: "A big quotation mark, italic quote, and fading attribution.",
    defaultProps: {
      preset: "quoteBlock",
      quote: "Design is intelligence made visible.",
      author: "Alina Wheeler",
    },
    durationHint: 4,
    previewFrame: 40,
  },
  {
    name: "titleCard",
    title: "Title Card",
    category: "text",
    description: "A centered heavy title with an accent subtitle beneath.",
    defaultProps: { preset: "titleCard", title: "Title Card", subtitle: "a clean opener" },
    durationHint: 3,
    previewFrame: 30,
  },

  /* ---- lower-thirds ---- */
  {
    name: "lowerThird",
    title: "Lower Third",
    category: "lower-thirds",
    description: "A frosted name/role slab with a glowing accent bar slides in.",
    defaultProps: { preset: "lowerThird", title: "Jordan Reeves", subtitle: "Creative Director" },
    durationHint: 4,
    previewFrame: 26,
  },
  {
    name: "lowerThirdMinimal",
    title: "Lower Third — Minimal",
    category: "lower-thirds",
    description: "Just a name over a hairline that draws in — no box.",
    defaultProps: { preset: "lowerThirdMinimal", title: "Sasha Lin", subtitle: "Photographer" },
    durationHint: 4,
    previewFrame: 26,
  },
  {
    name: "lowerThirdBadge",
    title: "Lower Third — Badge",
    category: "lower-thirds",
    description: "An accent chip pops, then the title card slides beside it.",
    defaultProps: { preset: "lowerThirdBadge", badge: "LIVE", title: "Breaking Story", subtitle: "" },
    durationHint: 4,
    previewFrame: 26,
  },
  {
    name: "lowerThirdSocial",
    title: "Lower Third — Social",
    category: "lower-thirds",
    description: "A pill with an initial avatar, @handle and display name.",
    defaultProps: { preset: "lowerThirdSocial", handle: "@lyra.studio", name: "Lyra Studio" },
    durationHint: 4,
    previewFrame: 24,
  },
  {
    name: "nameTag",
    title: "Name Tag",
    category: "lower-thirds",
    description: "A heavy all-caps nametag slams onto an accent slab — built for freeze-frame cast intros.",
    defaultProps: { preset: "nameTag", name: "THE HOST", role: "", index: 0, total: 1 },
    durationHint: 2,
    previewFrame: 14,
  },

  /* ---- info-cards ---- */
  {
    name: "slideUpPanel",
    title: "Slide-Up Panel",
    category: "info-cards",
    description: "Numbered points (01/02/03) slide up on a frosted card.",
    defaultProps: {
      preset: "slideUpPanel",
      title: "How it works",
      items: ["Connect your footage", "Pick a preset & style", "Export in one click"],
    },
    durationHint: 5,
    previewFrame: 60,
  },
  {
    name: "statCounter",
    title: "Stat Counter",
    category: "info-cards",
    description: "One large number counts up above an all-caps label, with an optional source line.",
    defaultProps: {
      preset: "statCounter",
      value: 1200,
      suffix: "+",
      label: "creators",
      source: "Source: internal data, 2026",
    },
    durationHint: 3,
    previewFrame: 50,
  },
  {
    name: "statRow",
    title: "Stat Row",
    category: "info-cards",
    description: "Three KPI numbers count up together across one card, with an optional source line.",
    defaultProps: {
      preset: "statRow",
      value1: 128, label1: "Projects",
      value2: 94, suffix2: "%", label2: "Faster",
      value3: 12, label3: "Awards",
      source: "Source: internal data, 2026",
    },
    durationHint: 4,
    previewFrame: 55,
  },
  {
    name: "checklistCard",
    title: "Checklist Card",
    category: "info-cards",
    description: "Items tick in one by one with an accent check glyph.",
    defaultProps: {
      preset: "checklistCard",
      title: "What's included",
      items: ["4K export, no watermark", "Unlimited projects", "AI captions & styles", "Priority rendering"],
    },
    durationHint: 5,
    previewFrame: 65,
  },

  /* ---- panels ---- */
  {
    name: "sidePanel",
    title: "Side Panel",
    category: "panels",
    description: "A third-width card slides in with title, body and optional media.",
    defaultProps: {
      preset: "sidePanel",
      kicker: "Context",
      title: "The details",
      body: "A focused panel for context, a quote, or a caption that needs room to breathe.",
      side: "left",
    },
    durationHint: 5,
    previewFrame: 30,
    usesAssets: true,
  },
  {
    name: "framedMedia",
    title: "Framed Media",
    category: "panels",
    description: "User media in a rounded 16:9 frame with an accent caption bar.",
    defaultProps: { preset: "framedMedia", caption: "On location — behind the scenes", mediaKind: "video" },
    durationHint: 5,
    previewFrame: 30,
    usesAssets: true,
  },
  {
    name: "pipCircle",
    title: "Circle PiP",
    category: "panels",
    description: "A circular picture-in-picture of a user clip in any corner.",
    defaultProps: { preset: "pipCircle", corner: "bottom-right", label: "", mediaKind: "video" },
    durationHint: 6,
    previewFrame: 20,
    usesAssets: true,
  },

  /* ---- collages ---- */
  {
    name: "photoGrid",
    title: "Photo Grid",
    category: "collages",
    description: "A 2×2 grid of user images scales in with a stagger.",
    defaultProps: { preset: "photoGrid" },
    durationHint: 4,
    previewFrame: 40,
    usesAssets: true,
  },
  {
    name: "filmstripRow",
    title: "Filmstrip Row",
    category: "collages",
    description: "Three tall media tiles slide across in a row.",
    defaultProps: { preset: "filmstripRow", mediaKind: "image" },
    durationHint: 4,
    previewFrame: 40,
    usesAssets: true,
  },
  {
    name: "splitDuo",
    title: "Split Duo",
    category: "collages",
    description: "Two clips side-by-side split by a glowing diagonal seam.",
    defaultProps: { preset: "splitDuo", labelLeft: "", labelRight: "", mediaKind: "video" },
    durationHint: 5,
    previewFrame: 30,
    usesAssets: true,
  },

  /* ---- misc ---- */
  {
    name: "progressBar",
    title: "Progress Bar",
    category: "misc",
    description: "A labeled bar grows to a target percentage with a glow.",
    defaultProps: { preset: "progressBar", label: "Loading assets", value: 72 },
    durationHint: 3,
    previewFrame: 40,
  },
  {
    name: "endCard",
    title: "End Card",
    category: "misc",
    description: "A dimming scrim, big sign-off and an accent CTA pill.",
    defaultProps: { preset: "endCard", title: "Thanks for watching", cta: "Subscribe for more" },
    durationHint: 4,
    previewFrame: 30,
  },
  {
    name: "calloutBox",
    title: "Callout Box",
    category: "misc",
    description: "A small accent-bordered card for a tip or note in the corner.",
    defaultProps: { preset: "calloutBox", title: "Pro tip", body: "Hold Shift while dragging to snap to the grid." },
    durationHint: 4,
    previewFrame: 24,
  },
  {
    name: "countdownRing",
    title: "Countdown Ring",
    category: "misc",
    description: "An SVG progress ring drains as a number counts down to GO.",
    defaultProps: { preset: "countdownRing", from: 3, endText: "GO", label: "" },
    durationHint: 3,
    previewFrame: 30,
  },
  {
    name: "confettiBurst",
    title: "Confetti Burst",
    category: "misc",
    description: "Deterministic confetti rains behind a celebratory title.",
    defaultProps: { preset: "confettiBurst", title: "🎉  Congrats!", count: 90 },
    durationHint: 4,
    previewFrame: 45,
  },
];

/* -------------------------------------------------------------------------- */
/* Derived lookups                                                            */
/* -------------------------------------------------------------------------- */

const REGISTRY_BY_NAME = new Map(PRESET_REGISTRY.map((d) => [d.name, d]));

/** All preset names (kept in sync with the registry). */
export const PRESET_NAMES: string[] = PRESET_REGISTRY.map((d) => d.name);

/** Look up a preset def by name. */
export function getPresetDef(name: string): PresetDef | undefined {
  return REGISTRY_BY_NAME.get(name);
}

/** Presets grouped by category, in registry order. */
export function presetsByCategory(): Record<PresetCategory, PresetDef[]> {
  const out: Record<PresetCategory, PresetDef[]> = {
    text: [],
    "lower-thirds": [],
    "info-cards": [],
    panels: [],
    collages: [],
    misc: [],
  };
  for (const def of PRESET_REGISTRY) out[def.category].push(def);
  return out;
}

/* -------------------------------------------------------------------------- */
/* Dispatch                                                                   */
/* -------------------------------------------------------------------------- */

/** Optional render context: the project style used for style-aware defaults. */
export interface PresetRenderCtx {
  style?: ProjectStyle;
}

/**
 * Render a preset by name. Returns `null` for an unknown preset so the caller
 * (MotionGraphicItemView) can fall back to its placeholder — preserving the
 * existing item.code → dynamic → preset → placeholder priority.
 *
 * When a `ctx.style` is passed and there is no surrounding `<LyraProvider>` (e.g.
 * an isolated thumbnail render), we wrap the preset in a minimal provider so its
 * style-aware defaults resolve. Inside the timeline the provider already exists,
 * so no ctx is needed and the ambient style wins.
 */
export function renderPreset(
  name: string,
  props: Record<string, unknown>,
  ctx?: PresetRenderCtx,
): React.ReactNode {
  const Comp = PRESET_COMPONENTS[name];
  if (!Comp) return null;
  const mergedProps = { ...props, preset: name };
  const node = React.createElement(
    "div",
    { style: { position: "absolute", inset: 0 } },
    React.createElement(Comp, { props: mergedProps }),
  );
  if (ctx?.style) {
    const runtime: LyraRuntime = {
      assets: {},
      project: { id: "preview", name: "Preview", fps: 30, width: 1920, height: 1080, style: ctx.style },
      style: ctx.style,
    };
    return React.createElement(LyraProvider, { value: runtime, children: node });
  }
  return node;
}
