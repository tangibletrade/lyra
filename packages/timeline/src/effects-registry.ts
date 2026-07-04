import type { EffectDef, EffectRegistry, ItemType } from "./schema.js";

/**
 * Registry of built-in effects. This declares metadata only — downstream the
 * compositions package implements each as CSS/SVG filters. Params carry
 * defaults, ranges, and `animatable` flags so keyframing UIs and the MCP
 * `getEffectDetails` tool can introspect them.
 */

const VISUAL: ItemType[] = ["video", "image", "text", "shape", "motionGraphic"];
const VISUAL_MEDIA: ItemType[] = ["video", "image"];
const ALL_VISUAL: ItemType[] = [
  "video",
  "image",
  "text",
  "shape",
  "caption",
  "motionGraphic",
];

const defs: EffectDef[] = [
  {
    name: "brightness",
    label: "Brightness",
    category: "color",
    description: "Linear brightness multiplier (1 = unchanged).",
    supportedTypes: VISUAL,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 1, min: 0, max: 3, step: 0.01, animatable: true },
    ],
  },
  {
    name: "contrast",
    label: "Contrast",
    category: "color",
    description: "Contrast multiplier (1 = unchanged).",
    supportedTypes: VISUAL,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 1, min: 0, max: 3, step: 0.01, animatable: true },
    ],
  },
  {
    name: "saturation",
    label: "Saturation",
    category: "color",
    description: "Color saturation (0 = grayscale, 1 = unchanged).",
    supportedTypes: VISUAL,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 1, min: 0, max: 3, step: 0.01, animatable: true },
    ],
  },
  {
    name: "hue-rotate",
    label: "Hue Rotate",
    category: "color",
    description: "Rotate hue by degrees.",
    supportedTypes: VISUAL,
    params: [
      { key: "degrees", label: "Degrees", type: "number", default: 0, min: -180, max: 180, step: 1, animatable: true },
    ],
  },
  {
    name: "blur",
    label: "Gaussian Blur",
    category: "stylize",
    description: "Gaussian blur radius in pixels.",
    supportedTypes: ALL_VISUAL,
    params: [
      { key: "radius", label: "Radius", type: "number", default: 0, min: 0, max: 100, step: 0.5, animatable: true },
    ],
  },
  {
    name: "sharpen",
    label: "Sharpen",
    category: "stylize",
    description: "Unsharp-style sharpening (approximated via contrast/convolution).",
    supportedTypes: VISUAL_MEDIA,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 0, min: 0, max: 5, step: 0.05, animatable: true },
    ],
  },
  {
    name: "opacity",
    label: "Opacity",
    category: "transform",
    description: "Effect-level opacity (composites over transform.opacity).",
    supportedTypes: ALL_VISUAL,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 1, min: 0, max: 1, step: 0.01, animatable: true },
    ],
  },
  {
    name: "vignette",
    label: "Vignette",
    category: "stylize",
    description: "Darkened edges vignette.",
    supportedTypes: VISUAL_MEDIA,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 0.5, min: 0, max: 1, step: 0.01, animatable: true },
      { key: "size", label: "Size", type: "number", default: 0.5, min: 0, max: 1, step: 0.01, animatable: true },
      { key: "color", label: "Color", type: "color", default: "#000000", animatable: false },
    ],
  },
  {
    name: "grayscale",
    label: "Grayscale",
    category: "color",
    description: "Desaturate toward gray (0 = off, 1 = full).",
    supportedTypes: VISUAL,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 1, min: 0, max: 1, step: 0.01, animatable: true },
    ],
  },
  {
    name: "sepia",
    label: "Sepia",
    category: "color",
    description: "Sepia tone (0 = off, 1 = full).",
    supportedTypes: VISUAL,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 1, min: 0, max: 1, step: 0.01, animatable: true },
    ],
  },
  {
    name: "invert",
    label: "Invert",
    category: "color",
    description: "Invert colors (0 = off, 1 = full).",
    supportedTypes: VISUAL,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 1, min: 0, max: 1, step: 0.01, animatable: true },
    ],
  },
  {
    name: "chromatic-aberration",
    label: "Chromatic Aberration",
    category: "stylize",
    description: "RGB channel offset for a lens-fringe look.",
    supportedTypes: VISUAL_MEDIA,
    params: [
      { key: "offset", label: "Offset", type: "number", default: 2, min: 0, max: 50, step: 0.5, animatable: true },
      { key: "angle", label: "Angle", type: "number", default: 0, min: 0, max: 360, step: 1, animatable: true },
    ],
  },
  {
    name: "noise",
    label: "Noise / Grain",
    category: "stylize",
    description: "Film grain / noise overlay.",
    supportedTypes: VISUAL_MEDIA,
    params: [
      { key: "amount", label: "Amount", type: "number", default: 0.2, min: 0, max: 1, step: 0.01, animatable: true },
      { key: "monochrome", label: "Monochrome", type: "boolean", default: true, animatable: false },
    ],
  },
  {
    name: "lumetri-color-lite",
    label: "Lumetri Color (Lite)",
    category: "color",
    description: "Basic color grade: exposure, temperature, tint, highlights, shadows.",
    supportedTypes: VISUAL_MEDIA,
    params: [
      { key: "exposure", label: "Exposure", type: "number", default: 0, min: -2, max: 2, step: 0.01, animatable: true },
      { key: "temperature", label: "Temperature", type: "number", default: 0, min: -100, max: 100, step: 1, animatable: true },
      { key: "tint", label: "Tint", type: "number", default: 0, min: -100, max: 100, step: 1, animatable: true },
      { key: "highlights", label: "Highlights", type: "number", default: 0, min: -100, max: 100, step: 1, animatable: true },
      { key: "shadows", label: "Shadows", type: "number", default: 0, min: -100, max: 100, step: 1, animatable: true },
    ],
  },
  {
    name: "drop-shadow",
    label: "Drop Shadow",
    category: "stylize",
    description: "Offset drop shadow.",
    supportedTypes: ALL_VISUAL,
    params: [
      { key: "offsetX", label: "Offset X", type: "number", default: 0, min: -200, max: 200, step: 1, animatable: true },
      { key: "offsetY", label: "Offset Y", type: "number", default: 8, min: -200, max: 200, step: 1, animatable: true },
      { key: "blur", label: "Blur", type: "number", default: 12, min: 0, max: 100, step: 0.5, animatable: true },
      { key: "color", label: "Color", type: "color", default: "#000000", animatable: false },
      { key: "opacity", label: "Opacity", type: "number", default: 0.5, min: 0, max: 1, step: 0.01, animatable: true },
    ],
  },
];

export const EFFECT_REGISTRY: EffectRegistry = Object.fromEntries(
  defs.map((d) => [d.name, d]),
);

export function getEffectDef(name: string): EffectDef | undefined {
  return EFFECT_REGISTRY[name];
}

export function listEffects(): EffectDef[] {
  return Object.values(EFFECT_REGISTRY);
}

/** Build a params object filled with an effect's registered defaults. */
export function defaultEffectParams(
  name: string,
): Record<string, number | string | boolean> {
  const def = EFFECT_REGISTRY[name];
  if (!def) return {};
  const out: Record<string, number | string | boolean> = {};
  for (const p of def.params) out[p.key] = p.default;
  return out;
}
