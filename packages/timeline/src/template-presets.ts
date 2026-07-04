import { ProjectTemplate } from "./schema.js";

/**
 * Built-in project/canvas template presets (Wave 5). Each fixes a canvas size
 * and fps for a common delivery format, with a description an agent or the
 * setup wizard can surface. Applied via `setTemplate` (which calls resizeCanvas)
 * or at project creation. Purely canvas/format — styling lives in style-presets.
 */

export interface TemplatePreset extends ProjectTemplate {}

function preset(p: TemplatePreset): TemplatePreset {
  ProjectTemplate.parse(p);
  return p;
}

export const TEMPLATE_PRESETS: TemplatePreset[] = [
  preset({
    name: "YouTube (16:9)",
    description:
      "Standard widescreen for YouTube and most horizontal video. 1920×1080 at 30fps — the everyday default.",
    canvas: { width: 1920, height: 1080, fps: 30 },
  }),
  preset({
    name: "Vlog (Short)",
    description:
      "Full-height vertical 9:16 for TikTok, Reels and YouTube Shorts. 1080×1920 at 30fps — thumb-stopping mobile format.",
    canvas: { width: 1080, height: 1920, fps: 30 },
  }),
  preset({
    name: "Square Social",
    description:
      "1:1 square for Instagram/Facebook feed posts that read well without rotation. 1080×1080 at 30fps.",
    canvas: { width: 1080, height: 1080, fps: 30 },
  }),
  preset({
    name: "Podcast Clip",
    description:
      "Vertical 9:16 sized for punchy podcast/interview highlight clips with room for big captions. 1080×1920 at 30fps.",
    canvas: { width: 1080, height: 1920, fps: 30 },
  }),
  preset({
    name: "Cinematic",
    description:
      "Ultra-wide 21:9 at a filmic 24fps for a movie-trailer feel. 2560×1080 — letterboxed, dramatic.",
    canvas: { width: 2560, height: 1080, fps: 24 },
  }),
  preset({
    name: "Presentation",
    description:
      "16:9 slide-deck format for screen recordings, demos and talks. 1920×1080 at 30fps.",
    canvas: { width: 1920, height: 1080, fps: 30 },
  }),
];

const TEMPLATE_BY_NAME = new Map(TEMPLATE_PRESETS.map((t) => [t.name, t]));

/** Look up a template preset by name (undefined if unknown). */
export function getTemplatePreset(name: string): TemplatePreset | undefined {
  return TEMPLATE_BY_NAME.get(name);
}

/** All template preset names. */
export const TEMPLATE_PRESET_NAMES: string[] = TEMPLATE_PRESETS.map(
  (t) => t.name,
);
