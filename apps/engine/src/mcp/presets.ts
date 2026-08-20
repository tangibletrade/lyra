/**
 * Motion-graphic preset metadata, mirrored (data-only) from
 * `@lyra/compositions` `items/preset-registry.ts` (`PRESET_REGISTRY`). We keep a
 * local copy rather than importing the compositions package here — it pulls in
 * React + Remotion, which the Node engine must not load just to name presets.
 * The composition renderer resolves a motion graphic by `props.preset`, so
 * `addMotionGraphic` writes the chosen preset into `props.preset`.
 *
 * SYNC CONTRACT: this list must stay 1:1 (name/category/description/
 * durationHint/usesAssets) with the compositions `PRESET_REGISTRY`. When Agent C
 * adds/renames a preset, update this file to match. `browsePresets` reads this;
 * `addMotionGraphic`'s whitelist derives from `PRESET_NAMES` below.
 */

export type PresetCategory =
  | "text"
  | "lower-thirds"
  | "info-cards"
  | "panels"
  | "collages"
  | "misc";

export interface PresetDef {
  name: string;
  /** Human-facing title. */
  title: string;
  category: PresetCategory;
  description: string;
  /** Suggested clip length in seconds. */
  durationHint: number;
  /** True when the preset embeds user media (image/video) via assetId/assetIds. */
  usesAssets?: boolean;
  /** Common props the preset reads (all optional). */
  props: string[];
}

export const MOTION_PRESETS: PresetDef[] = [
  /* ---- text ---- */
  {
    name: "boldStatement",
    title: "Bold Statement",
    category: "text",
    description: "One huge word slams in over a small kicker and subtitle.",
    durationHint: 3,
    props: ["kicker", "text", "subtitle"],
  },
  {
    name: "titleDuo",
    title: "Title Duo",
    category: "text",
    description: "Two headings slide in from opposite edges with a rule between.",
    durationHint: 3,
    props: ["title", "subtitle"],
  },
  {
    name: "boldItalicDuo",
    title: "Bold Italic Duo",
    category: "text",
    description: "A serif italic pair reveals with an elegant vertical offset.",
    durationHint: 3,
    props: ["title", "subtitle"],
  },
  {
    name: "elegantTitleSplit",
    title: "Elegant Title Split",
    category: "text",
    description: "Script heading, hairline rule draws in, small-caps subtitle.",
    durationHint: 3.5,
    props: ["title", "subtitle"],
  },
  {
    name: "kineticWords",
    title: "Kinetic Words",
    category: "text",
    description: "Words pop in one after another; highlight any word in accent.",
    durationHint: 3,
    props: ["text", "highlight"],
  },
  {
    name: "quoteBlock",
    title: "Quote Block",
    category: "text",
    description: "A big quotation mark, italic quote, and fading attribution.",
    durationHint: 4,
    props: ["quote", "author"],
  },
  {
    name: "titleCard",
    title: "Title Card",
    category: "text",
    description: "A centered heavy title with an accent subtitle beneath.",
    durationHint: 3,
    props: ["title", "subtitle", "accentColor"],
  },

  /* ---- lower-thirds ---- */
  {
    name: "lowerThird",
    title: "Lower Third",
    category: "lower-thirds",
    description: "A frosted name/role slab with a glowing accent bar slides in.",
    durationHint: 4,
    props: ["title", "subtitle", "accentColor"],
  },
  {
    name: "lowerThirdMinimal",
    title: "Lower Third — Minimal",
    category: "lower-thirds",
    description: "Just a name over a hairline that draws in — no box.",
    durationHint: 4,
    props: ["title", "subtitle"],
  },
  {
    name: "lowerThirdBadge",
    title: "Lower Third — Badge",
    category: "lower-thirds",
    description: "An accent chip pops, then the title card slides beside it.",
    durationHint: 4,
    props: ["badge", "title", "subtitle"],
  },
  {
    name: "lowerThirdSocial",
    title: "Lower Third — Social",
    category: "lower-thirds",
    description: "A pill with an initial avatar, @handle and display name.",
    durationHint: 4,
    props: ["handle", "name"],
  },
  {
    name: "nameTag",
    title: "Name Tag",
    category: "lower-thirds",
    description: "A heavy all-caps nametag slams onto an accent slab — built for freeze-frame cast intros.",
    durationHint: 2,
    props: ["name", "role", "index", "total", "accentColor"],
  },

  /* ---- info-cards ---- */
  {
    name: "slideUpPanel",
    title: "Slide-Up Panel",
    category: "info-cards",
    description: "Numbered points (01/02/03) slide up on a frosted card.",
    durationHint: 5,
    props: ["title", "items"],
  },
  {
    name: "statCounter",
    title: "Stat Counter",
    category: "info-cards",
    description: "One large number counts up above an all-caps label, with an optional source line.",
    durationHint: 3,
    props: ["value", "prefix", "suffix", "label", "source", "accentColor"],
  },
  {
    name: "statRow",
    title: "Stat Row",
    category: "info-cards",
    description: "Three KPI numbers count up together across one card, with an optional source line.",
    durationHint: 4,
    props: [
      "value1", "label1",
      "value2", "suffix2", "label2",
      "value3", "label3",
      "source",
    ],
  },
  {
    name: "checklistCard",
    title: "Checklist Card",
    category: "info-cards",
    description: "Items tick in one by one with an accent check glyph.",
    durationHint: 5,
    props: ["title", "items"],
  },

  /* ---- panels ---- */
  {
    name: "sidePanel",
    title: "Side Panel",
    category: "panels",
    description: "A third-width card slides in with title, body and optional media.",
    durationHint: 5,
    usesAssets: true,
    props: ["kicker", "title", "body", "side", "assetId"],
  },
  {
    name: "framedMedia",
    title: "Framed Media",
    category: "panels",
    description: "User media in a rounded 16:9 frame with an accent caption bar.",
    durationHint: 5,
    usesAssets: true,
    props: ["caption", "mediaKind", "assetId"],
  },
  {
    name: "pipCircle",
    title: "Circle PiP",
    category: "panels",
    description: "A circular picture-in-picture of a user clip in any corner.",
    durationHint: 6,
    usesAssets: true,
    props: ["corner", "label", "mediaKind", "assetId"],
  },

  /* ---- collages ---- */
  {
    name: "photoGrid",
    title: "Photo Grid",
    category: "collages",
    description: "A 2×2 grid of user images scales in with a stagger.",
    durationHint: 4,
    usesAssets: true,
    props: ["assetIds"],
  },
  {
    name: "filmstripRow",
    title: "Filmstrip Row",
    category: "collages",
    description: "Three tall media tiles slide across in a row.",
    durationHint: 4,
    usesAssets: true,
    props: ["mediaKind", "assetIds"],
  },
  {
    name: "splitDuo",
    title: "Split Duo",
    category: "collages",
    description: "Two clips side-by-side split by a glowing diagonal seam.",
    durationHint: 5,
    usesAssets: true,
    props: ["labelLeft", "labelRight", "mediaKind", "assetIds"],
  },

  /* ---- misc ---- */
  {
    name: "progressBar",
    title: "Progress Bar",
    category: "misc",
    description: "A labeled bar grows to a target percentage with a glow.",
    durationHint: 3,
    props: ["label", "value", "accentColor"],
  },
  {
    name: "endCard",
    title: "End Card",
    category: "misc",
    description: "A dimming scrim, big sign-off and an accent CTA pill.",
    durationHint: 4,
    props: ["title", "cta", "accentColor"],
  },
  {
    name: "calloutBox",
    title: "Callout Box",
    category: "misc",
    description: "A small accent-bordered card for a tip or note in the corner.",
    durationHint: 4,
    props: ["title", "body", "accentColor"],
  },
  {
    name: "countdownRing",
    title: "Countdown Ring",
    category: "misc",
    description: "An SVG progress ring drains as a number counts down to GO.",
    durationHint: 3,
    props: ["from", "endText", "label"],
  },
  {
    name: "confettiBurst",
    title: "Confetti Burst",
    category: "misc",
    description: "Deterministic confetti rains behind a celebratory title.",
    durationHint: 4,
    props: ["title", "count"],
  },
];

export const PRESET_NAMES = MOTION_PRESETS.map((p) => p.name);

export function isKnownPreset(name: string): boolean {
  return PRESET_NAMES.includes(name);
}

/** Presets grouped by category (in registry order). */
export function presetsByCategory(): Record<PresetCategory, PresetDef[]> {
  const out: Record<PresetCategory, PresetDef[]> = {
    text: [],
    "lower-thirds": [],
    "info-cards": [],
    panels: [],
    collages: [],
    misc: [],
  };
  for (const def of MOTION_PRESETS) out[def.category].push(def);
  return out;
}
