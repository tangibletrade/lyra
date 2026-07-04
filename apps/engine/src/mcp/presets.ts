/**
 * Motion-graphic preset names, mirrored from @lyra/compositions
 * `items/motion-presets.tsx` (`PRESET_NAMES`). We keep a local copy rather than
 * importing the compositions package here — it pulls in React + Remotion, which
 * the Node engine must not load just to name presets. The composition renderer
 * resolves a motion graphic by `props.preset`, so `addMotionGraphic` writes the
 * chosen preset into `props.preset`.
 */

export interface PresetDef {
  name: string;
  description: string;
  /** Common props the preset reads (all optional). */
  props: string[];
}

export const MOTION_PRESETS: PresetDef[] = [
  {
    name: "lowerThird",
    description:
      "Lower-third name/title bar that slides in from the left. Good for speaker labels.",
    props: ["title", "subtitle", "accentColor"],
  },
  {
    name: "titleCard",
    description: "Full-screen centered title + subtitle, spring fade-up.",
    props: ["title", "subtitle", "accentColor"],
  },
  {
    name: "statCounter",
    description:
      "Large animated number that counts up to a target value with a label.",
    props: ["value", "prefix", "suffix", "label", "accentColor"],
  },
  {
    name: "calloutBox",
    description:
      "Boxed callout in the top-right with a title and body, scales in.",
    props: ["title", "body", "accentColor"],
  },
  {
    name: "progressBar",
    description: "Animated horizontal progress bar that grows to a percentage.",
    props: ["value", "label", "accentColor"],
  },
  {
    name: "endCard",
    description:
      "Full-screen outro with a headline and a pill CTA over a dim scrim.",
    props: ["title", "cta", "accentColor"],
  },
];

export const PRESET_NAMES = MOTION_PRESETS.map((p) => p.name);

export function isKnownPreset(name: string): boolean {
  return PRESET_NAMES.includes(name);
}
