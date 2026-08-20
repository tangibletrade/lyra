import { describe, it, expect } from "vitest";
import { resolveLoadedFamily, VIDEO_FONTS, anton, nunito } from "../fonts.js";
import { STYLE_PRESETS } from "@lyra/timeline";

/**
 * Only three families are actually loaded for video (fonts.ts). Every other
 * name in a font stack is a system font that exists on the machine you preview
 * on and may not exist on the machine that renders — and when it doesn't,
 * Chromium substitutes silently and the export comes back in the wrong face.
 * A condensed heading turning into a wide generic is the specific failure this
 * covers, because nothing about it looks like an error.
 *
 * These assertions run in milliseconds and catch the drift that the pixel-level
 * render-safety check can only catch after a render.
 */
describe("resolveLoadedFamily", () => {
  it("leaves a stack that already names a loaded family untouched", () => {
    for (const f of VIDEO_FONTS) {
      expect(resolveLoadedFamily(f)).toBe(f);
      expect(resolveLoadedFamily(`${f}, sans-serif`)).toBe(`${f}, sans-serif`);
    }
  });

  it("is idempotent", () => {
    const once = resolveLoadedFamily("Impact, 'Arial Black', sans-serif");
    expect(resolveLoadedFamily(once)).toBe(once);
  });

  it("backstops a condensed stack with Anton, not a wide generic", () => {
    const out = resolveLoadedFamily("Impact, 'Arial Black', 'Haettenschweiler', sans-serif");
    expect(out.endsWith(anton.fontFamily)).toBe(true);
    // The author's own choice still comes first — a host that has Impact uses it.
    expect(out.startsWith("Impact")).toBe(true);
  });

  it("backstops a plain sans stack with a loaded sans", () => {
    const out = resolveLoadedFamily("Inter, system-ui, -apple-system, Segoe UI, sans-serif");
    expect(out.endsWith(nunito.fontFamily)).toBe(true);
  });

  it("leaves serif, script and mono stacks alone", () => {
    // We have no loaded face in these genres; the generic keyword is a better
    // answer than substituting a condensed display face.
    for (const stack of [
      "Georgia, 'Times New Roman', Times, serif",
      "'Brush Script MT', 'Segoe Script', cursive",
      "'Courier New', Courier, monospace",
      "Consolas, 'SF Mono', 'Courier New', monospace",
    ]) {
      expect(resolveLoadedFamily(stack)).toBe(stack);
    }
  });

  it("never returns empty", () => {
    expect(resolveLoadedFamily("")).toBe(anton.fontFamily);
    expect(resolveLoadedFamily("   ")).toBe(anton.fontFamily);
  });
});

describe("every shipped ProjectStyle font resolves to something guaranteed", () => {
  it("resolves each preset's heading and body stack", () => {
    const unresolved: string[] = [];
    for (const preset of STYLE_PRESETS) {
      for (const which of ["headingFont", "bodyFont"] as const) {
        const stack = preset[which];
        const out = resolveLoadedFamily(stack);
        const lower = out.toLowerCase();
        const guaranteed =
          VIDEO_FONTS.some((f) => lower.includes(f.toLowerCase())) ||
          /\b(serif|sans-serif|cursive|monospace|system-ui)\b/.test(lower);
        if (!guaranteed) unresolved.push(`${preset.name}.${which}: ${out}`);
      }
    }
    expect(unresolved).toEqual([]);
  });
});
