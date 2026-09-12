import { describe, it, expect } from "vitest";
import { applyStressedEmphasis, type StressedCue } from "../caption-ops.js";
import { resolveEmphasis } from "@lyra/timeline";

/**
 * Loudness-aware caption emphasis: the highlighted word should be the one the
 * speaker actually hit. The rule under test is small and pure — at most ONE
 * word per chunk, the one containing (or within 0.15s of) the loudest stressed
 * instant that falls in the chunk; chunks with no stressed instant get no
 * flags, so the text heuristic keeps applying to them.
 */

const chunk = () => [
  { text: "we", start: 10.0, end: 10.2 },
  { text: "got", start: 10.25, end: 10.5 },
  { text: "the", start: 10.55, end: 10.7 },
  { text: "last", start: 10.75, end: 11.1 },
  { text: "tickets", start: 11.15, end: 11.6 },
];

describe("applyStressedEmphasis", () => {
  it("flags exactly the word containing the loudest stressed instant", () => {
    const stressed: StressedCue[] = [
      { t: 10.3, rms: 0.4 }, // "got"
      { t: 10.9, rms: 0.9 }, // "last" — louder, wins
    ];
    const out = applyStressedEmphasis(chunk(), stressed);
    expect(out.map((w) => w.emphasis)).toEqual([false, false, false, true, false]);
    // And the renderer honours the flags verbatim.
    expect(resolveEmphasis(out)).toEqual([false, false, false, true, false]);
  });

  it("snaps a stressed instant that lands in the gap between words to the nearest edge", () => {
    const out = applyStressedEmphasis(chunk(), [{ t: 11.12, rms: 0.5 }]); // 0.02s after "last" ends
    expect(out.map((w) => w.emphasis)).toEqual([false, false, false, true, false]);
  });

  it("leaves a chunk with no stressed instant untouched so the text rule applies", () => {
    const out = applyStressedEmphasis(chunk(), [{ t: 42, rms: 0.9 }]);
    expect(out.every((w) => w.emphasis === undefined)).toBe(true);
    // Fallback path: text-only heuristic decides, not the absent flags.
    expect(resolveEmphasis(out)).toEqual(resolveEmphasis(chunk()));
  });

  it("is a no-op for an empty stressed list", () => {
    const c = chunk();
    expect(applyStressedEmphasis(c, [])).toBe(c);
  });
});
