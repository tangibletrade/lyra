import { it } from "vitest";
/**
 * resolvePresetAccent must never hand an unparseable string to CSS.
 *
 * An invalid `color` declaration is dropped silently by the browser, so the
 * element keeps its inherited color — black on these presets' dark canvas.
 * The content is in the DOM, correctly timed and laid out, and completely
 * invisible. A progressBar seeded with accentColor "Progress Bar" rendered an
 * empty track with no fill and no percentage readout; the same item with
 * "#7C5CFF" rendered both. Confirmed on captured frames from the running
 * engine, not in the abstract.
 */
import { resolvePresetAccent } from "../style-apply.js";

function assert(cond: unknown, message: string): void {
  if (!cond) throw new Error(`FAIL: ${message}`);
}

const STYLE = {
  headingFont: "Inter",
  bodyFont: "Inter",
  colors: {
    accent: "#7C5CFF",
    text: "#ffffff",
    captionHighlight: "#ffe600",
  },
} as unknown as Parameters<typeof resolvePresetAccent>[1];

export function run(): { passed: number; name: string }[] {
  const results: { passed: number; name: string }[] = [];
  let passed = 0;
  let total = 0;
  const check = (name: string, fn: () => void) => {
    total++;
    try {
      fn();
      passed++;
      results.push({ passed: 1, name });
    } catch (e) {
      results.push({ passed: 0, name: `${name}: ${(e as Error).message}` });
    }
  };

  // The exact values the seeded scratch project produced, which is how the bug
  // was found: every prop the seeder could not fill got the preset's title.
  check("preset-title placeholders fall back to the theme accent", () => {
    for (const junk of [
      "Progress Bar",
      "Title Card",
      "Stat Counter",
      "Callout Box",
      "End Card",
      "Circle PiP",
    ]) {
      const got = resolvePresetAccent(junk, STYLE);
      assert(
        got === "#7C5CFF",
        `expected theme accent for ${JSON.stringify(junk)}, got ${JSON.stringify(got)}`,
      );
    }
  });

  check("genuine colors are passed through untouched", () => {
    for (const ok of [
      "#fff",
      "#7C5CFF",
      "#7C5CFFAA",
      "rgb(124, 92, 255)",
      "rgba(124,92,255,0.5)",
      "hsl(255 100% 68%)",
      "red",
      "rebeccapurple",
      "transparent",
    ]) {
      const got = resolvePresetAccent(ok, STYLE);
      assert(got === ok, `expected ${ok} passed through, got ${got}`);
    }
  });

  check("empty and whitespace-only values fall back", () => {
    for (const empty of ["", "   "]) {
      assert(
        resolvePresetAccent(empty, STYLE) === "#7C5CFF",
        `expected fallback for ${JSON.stringify(empty)}`,
      );
    }
  });

  check("undefined still resolves through the existing precedence", () => {
    assert(
      resolvePresetAccent(undefined, STYLE) === "#7C5CFF",
      "undefined + style should give the style accent",
    );
    const noStyle = resolvePresetAccent(undefined, undefined);
    assert(
      typeof noStyle === "string" && noStyle.length > 0,
      "undefined + no style should still give a usable default",
    );
  });

  check("a junk value with no style available still yields a real color", () => {
    const got = resolvePresetAccent("Progress Bar", undefined);
    assert(
      /^#[0-9a-f]{3,8}$/i.test(got),
      `expected a hex default, got ${JSON.stringify(got)}`,
    );
  });

  if (results.some((r) => r.passed === 0)) {
    for (const r of results) if (!r.passed) console.error(r.name);
    throw new Error(`${total - passed}/${total} preset-accent checks failed`);
  }
  return results;
}

it("preset accent colour validation", () => {
  const results = run();
  if (results.length === 0) throw new Error("no checks ran");
});
