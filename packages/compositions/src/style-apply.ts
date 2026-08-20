import type { LyraProjectStyle } from "./lyra-context.js";
import { resolveLoadedFamily } from "./fonts.js";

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

/**
 * True when `v` is something CSS will actually accept as a color.
 *
 * Uses the real parser (CSS.supports) where there is one — preview and export
 * both run in Chromium — and falls back to a conservative pattern for
 * non-browser callers. The fallback only has to be right about *rejecting*
 * junk: a valid color it fails to recognise degrades to the theme accent, which
 * is a visible, sensible color either way.
 */
function isCssColor(v: string): boolean {
  const s = v.trim();
  if (!s) return false;
  const g = globalThis as { CSS?: { supports?: (p: string, v: string) => boolean } };
  if (typeof g.CSS?.supports === "function") {
    try {
      return g.CSS.supports("color", s);
    } catch {
      /* fall through to the pattern check */
    }
  }
  return (
    /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s) ||
    /^(?:rgb|hsl|hwb|lab|lch|oklab|oklch|color)a?\(/i.test(s) ||
    // Named colors and keywords are a single word — never a phrase.
    /^[a-z]+$/i.test(s)
  );
}

/**
 * Accent color for motion presets: explicit prop > style.accent > default.
 *
 * The explicit prop is validated rather than trusted. An unparseable value is
 * not a harmless no-op: the browser silently drops the whole declaration, the
 * element keeps its inherited color, and on these presets' dark canvas that
 * renders the accent-colored content black on black — present in the DOM,
 * invisible on screen, and silent in every log. A progressBar seeded with
 * accentColor "Progress Bar" rendered an empty track with no fill and no
 * percentage; the identical item with "#7C5CFF" rendered both.
 *
 * That matters most for the agent surface: addMotionGraphic takes free-form
 * props, so a model filling accentColor with a label string is an ordinary
 * mistake, and the documented contract is that bad input surfaces visibly
 * rather than vanishing.
 */
export function resolvePresetAccent(
  explicit: string | undefined,
  style: LyraProjectStyle | undefined,
): string {
  if (explicit && isCssColor(explicit)) return explicit;
  if (style) return style.colors.accent;
  return PRESET_DEFAULT_ACCENT;
}

/** Body/heading font for motion presets, from style if present. */
export function resolvePresetFont(
  style: LyraProjectStyle | undefined,
  heading = false,
): string {
  // ProjectStyle fonts are CSS stacks of SYSTEM faces by contract
  // (style-presets.ts). resolveLoadedFamily appends a loaded family of matching
  // character so a host missing Impact lands on Anton rather than a wide
  // generic — see fonts.ts for why that is not merely cosmetic.
  if (!style) return resolveLoadedFamily(PRESET_DEFAULT_FONT);
  return resolveLoadedFamily(heading ? style.headingFont : style.bodyFont);
}
