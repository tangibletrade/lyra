import { describe, it, expect } from "vitest";
import { resolveEmphasis, detectCaptionEmphasis } from "../caption-emphasis.js";

/**
 * `resolveEmphasis` prefers explicit per-word `emphasis` flags (as set by
 * the engine from vocal stress in ai/caption-ops.ts) over the text-only
 * `detectCaptionEmphasis` heuristic, falling back to the latter only when no
 * word in the caption carries a flag at all. See CaptionWord in schema.ts.
 */
describe("resolveEmphasis", () => {
  it("uses explicit flags verbatim when any word has one, even over text that would otherwise score high", () => {
    // "AMAZING" would score highly under detectCaptionEmphasis (all-caps,
    // long, rare) but the engine measured the stress elsewhere.
    const words = [
      { text: "AMAZING", emphasis: false },
      { text: "ok", emphasis: true },
    ];
    expect(resolveEmphasis(words)).toEqual([false, true]);
  });

  it("falls back to the text rule when no word carries an emphasis flag", () => {
    const words = [{ text: "hello" }, { text: "12345678" }];
    expect(resolveEmphasis(words)).toEqual(detectCaptionEmphasis(words));
  });

  it("renders no emphasis when every word's flag is explicitly false, even if the text rule would have picked one", () => {
    const words = [
      { text: "AMAZING", emphasis: false },
      { text: "ok", emphasis: false },
    ];
    // Sanity: the text rule alone WOULD flag "AMAZING" — confirms this test
    // is exercising the override, not a case where both rules agree.
    expect(detectCaptionEmphasis(words).some(Boolean)).toBe(true);
    expect(resolveEmphasis(words)).toEqual([false, false]);
  });
});
