import type { LyraProjectStyle } from "./lyra-context.js";

/**
 * Project-style application rules (WAVE5-SPEC.md "How style is APPLIED").
 *
 * Items carry schema DEFAULTS for font/color fields. When a field is still at
 * its schema default, we treat it as "unset" and fall back to the project
 * style; an explicit non-default value on the item always wins. This keeps
 * agent-authored items that set colors explicitly untouched, while unstyled
 * items pick up the project's look.
 *
 * These default constants MUST mirror packages/timeline/src/schema.ts. If those
 * defaults change, update here (documented, intentionally duplicated to avoid a
 * runtime import of zod defaults).
 */

/** TextItem schema defaults. */
export const TEXT_DEFAULT_FONT = "Inter";
export const TEXT_DEFAULT_FILL = "#ffffff";
/** fontSize >= this is treated as a "title" and uses the heading font. */
export const TITLE_FONT_SIZE = 64;

/** CaptionStyle schema defaults. */
export const CAPTION_DEFAULT_FONT = "Inter";
export const CAPTION_DEFAULT_FILL = "#ffffff";
export const CAPTION_DEFAULT_ACTIVE_FILL = "#ffe600";

/** Default motion-preset accent when no style is present. */
export const PRESET_DEFAULT_ACCENT = "#8b5cf6";
export const PRESET_DEFAULT_FONT = "Inter, sans-serif";

/**
 * Resolve the effective font/fill for a TextItem given the optional project
 * style. `fontSize` decides heading vs body font.
 */
export function resolveTextStyle(
  item: { fontFamily: string; fontSize: number; fill: string },
  style: LyraProjectStyle | undefined,
): { fontFamily: string; fill: string } {
  if (!style) {
    return { fontFamily: item.fontFamily, fill: item.fill };
  }
  const isTitle = item.fontSize >= TITLE_FONT_SIZE;
  const fontFamily =
    item.fontFamily === TEXT_DEFAULT_FONT
      ? isTitle
        ? style.headingFont
        : style.bodyFont
      : item.fontFamily;
  const fill = item.fill === TEXT_DEFAULT_FILL ? style.colors.text : item.fill;
  return { fontFamily, fill };
}

/**
 * Resolve caption font/fill/highlight from the project style when the caption's
 * own style fields are at schema defaults.
 */
export function resolveCaptionStyle(
  s: { fontFamily: string; fill: string; activeFill: string },
  style: LyraProjectStyle | undefined,
): { fontFamily: string; fill: string; activeFill: string } {
  if (!style) {
    return { fontFamily: s.fontFamily, fill: s.fill, activeFill: s.activeFill };
  }
  return {
    fontFamily:
      s.fontFamily === CAPTION_DEFAULT_FONT ? style.bodyFont : s.fontFamily,
    fill: s.fill === CAPTION_DEFAULT_FILL ? style.colors.text : s.fill,
    activeFill:
      s.activeFill === CAPTION_DEFAULT_ACTIVE_FILL
        ? style.colors.captionHighlight
        : s.activeFill,
  };
}

/** Accent color for motion presets: explicit prop > style.accent > default. */
export function resolvePresetAccent(
  explicit: string | undefined,
  style: LyraProjectStyle | undefined,
): string {
  if (explicit) return explicit;
  if (style) return style.colors.accent;
  return PRESET_DEFAULT_ACCENT;
}

/** Body/heading font for motion presets, from style if present. */
export function resolvePresetFont(
  style: LyraProjectStyle | undefined,
  heading = false,
): string {
  if (!style) return PRESET_DEFAULT_FONT;
  return heading ? style.headingFont : style.bodyFont;
}
