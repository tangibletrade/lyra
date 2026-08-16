import type { Project, BrandKit } from "@lyra/timeline";

/**
 * "Now put my brand on it" — the second half of the reference-then-brand
 * workflow: edit against the reference (which sets pacing, size, position and
 * how captions behave), then recolour and re-typeface to the brand.
 *
 * This is an operation over items that already exist, NOT a style-resolution
 * rule. That distinction is the whole point: a precedence chain would have the
 * brand kit win at caption-creation time, back when the user is still matching
 * the reference. Applied as a later pass, the reference's structure survives and
 * only the brand-owned properties change.
 *
 * Preserved: fontSize, align, maxWords, uppercase, variation, transform,
 * stroke WIDTH, timing. Changed: fill, activeFill, stroke colour, fontFamily.
 *
 * Colour roles are matched by relative luminance against the item's CURRENT
 * colours, so a reference that established light-text-on-dark stays light on
 * dark — it just becomes light-BRAND on dark-BRAND. Forcing the kit's nominal
 * roles instead would flip polarity, because a brand kit's "background" is a
 * web page (Got2eat's is #ffffff) and captions sit over footage.
 */

export interface BrandApplyPlan {
  ops: Array<{ op: string; args: Record<string, unknown> }>;
  captionsRestyled: number;
  textRestyled: number;
  /** The brand colours chosen for each role, for display. */
  mapping: { fill: string; activeFill: string; stroke: string; font: string };
}

interface StyledCaption {
  id: string;
  type: string;
  style?: {
    fill?: string;
    activeFill?: string;
    stroke?: { color?: string; width?: number };
    fontFamily?: string;
  };
}

interface StyledText {
  id: string;
  type: string;
  fill?: string;
  fontFamily?: string;
  stroke?: { color?: string; width?: number };
}

export function planBrandApply(
  project: Project,
  kit: BrandKit,
  opts?: { includeText?: boolean },
): BrandApplyPlan {
  const includeText = opts?.includeText ?? true;

  // Every colour the brand actually owns — the named roles plus the extras, so
  // a kit whose nominal text/background are both near-monochrome can still
  // supply a real highlight from its palette.
  const palette = [
    kit.colors.text,
    kit.colors.accent,
    kit.colors.background,
    kit.colors.primary,
    kit.colors.secondary,
    ...(kit.colors.extra ?? []),
  ].filter((c): c is string => typeof c === "string" && /^#[0-9a-f]{3,8}$/i.test(c));

  const uniq = [...new Set(palette.map((c) => c.toLowerCase()))];
  if (uniq.length === 0) {
    return {
      ops: [],
      captionsRestyled: 0,
      textRestyled: 0,
      mapping: { fill: "", activeFill: "", stroke: "", font: kit.fonts.heading },
    };
  }

  const byLuma = [...uniq].sort((a, b) => luma(a) - luma(b));
  const darkest = byLuma[0]!;
  // "Lightest" is usually #ffffff, which is in most kits but carries no brand
  // identity — captions in plain white read as unbranded. Prefer the lightest
  // colour that actually has some colour in it (Got2eat: #fde68a over #ffffff)
  // and fall back to the true lightest only for genuinely neutral kits.
  const lightHalf = byLuma.filter((c) => luma(c) >= 0.45);
  const chromaticLight = [...lightHalf].sort((a, b) => chroma(b) - chroma(a))[0];
  const lightest =
    chromaticLight && chroma(chromaticLight) >= 0.08
      ? chromaticLight
      : byLuma[byLuma.length - 1]!;
  // The highlight wants colour, not just brightness — and not white, which is
  // technically "most luminous" but reads as absence of brand.
  const mostChromatic = [...uniq].sort((a, b) => chroma(b) - chroma(a))[0]!;

  const font = kit.fonts.heading;
  const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
  let captionsRestyled = 0;
  let textRestyled = 0;
  let mapping = {
    fill: lightest,
    activeFill: mostChromatic,
    stroke: darkest,
    font,
  };

  for (const track of project.tracks) {
    for (const raw of track.items as unknown as Array<StyledCaption & StyledText>) {
      if (raw.type === "caption") {
        const cur = raw.style ?? {};
        // Keep the existing polarity: whichever way round the reference put
        // text vs outline, pick the brand colour on that same side.
        const curFill = cur.fill;
        const curStroke = cur.stroke?.color;
        const fillIsLight =
          curFill && curStroke ? luma(curFill) >= luma(curStroke) : true;
        const fill = fillIsLight ? lightest : darkest;
        const strokeColor = fillIsLight ? darkest : lightest;
        const activeFill =
          mostChromatic === fill ? secondChromatic(uniq, fill) : mostChromatic;

        const stylePatch: Record<string, unknown> = {
          fill,
          activeFill,
          fontFamily: font,
        };
        // Patch only the stroke COLOUR — width is a reference-derived choice.
        if (cur.stroke) stylePatch.stroke = { color: strokeColor };

        ops.push({
          op: "editItemProperties",
          args: { itemId: raw.id, patch: { style: stylePatch } },
        });
        captionsRestyled++;
        mapping = { fill, activeFill, stroke: strokeColor, font };
      } else if (includeText && raw.type === "text") {
        const curFill = raw.fill;
        const curStroke = raw.stroke?.color;
        const fillIsLight =
          curFill && curStroke ? luma(curFill) >= luma(curStroke) : true;
        const patch: Record<string, unknown> = {
          fill: fillIsLight ? lightest : darkest,
          fontFamily: font,
        };
        if (raw.stroke) {
          patch.stroke = { color: fillIsLight ? darkest : lightest };
        }
        ops.push({
          op: "editItemProperties",
          args: { itemId: raw.id, patch },
        });
        textRestyled++;
      }
    }
  }

  return { ops, captionsRestyled, textRestyled, mapping };
}

/** Next most chromatic colour that is not `exclude`. */
function secondChromatic(colors: string[], exclude: string): string {
  const ranked = colors
    .filter((c) => c !== exclude)
    .sort((a, b) => chroma(b) - chroma(a));
  return ranked[0] ?? exclude;
}

/* --------------------------------- colour --------------------------------- */

function rgb(hex: string): [number, number, number] {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  return [
    parseInt(h.slice(0, 2), 16) || 0,
    parseInt(h.slice(2, 4), 16) || 0,
    parseInt(h.slice(4, 6), 16) || 0,
  ];
}

function luma(hex: string): number {
  const [r, g, b] = rgb(hex);
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** Chroma (max−min), 0–1 — see ai/palette.ts for why not HSL saturation. */
function chroma(hex: string): number {
  const [r, g, b] = rgb(hex);
  return (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
}
