import { describe, expect, it } from "vitest";
import { thinPlacements, type SoundPlacement } from "../sound-design.js";

/**
 * `thinPlacements` is the pure density pass extracted from `planSoundDesign`.
 * These tests exercise it directly — no DB, no ffmpeg, no SFX library — so
 * the density behaviour is verified independent of everything `planSoundDesign`
 * needs to wire up around it.
 */

function click(at: number): SoundPlacement {
  return { name: "click_soft", at, volume: 0.4, reason: "captionCut" };
}

function climax(at: number): SoundPlacement {
  return { name: "ding_bright", at, volume: 1.0, reason: "climax" };
}

function punchIn(at: number): SoundPlacement {
  return { name: "click", at, volume: 0.6, reason: "punchIn" };
}

describe("thinPlacements", () => {
  it("caps caption-cut density and always keeps the climax, at level 1", () => {
    // 13 clicks 1s apart (mechanical: one per caption cut) + a climax near the
    // end, in a 28s piece — the motivating "21 sounds on a 28s vlog" case.
    const placements: SoundPlacement[] = [
      ...Array.from({ length: 13 }, (_, i) => click(i)),
      climax(12.4),
    ];

    const { kept, dropped } = thinPlacements(placements, 1, 28);

    // Climax must survive: it's a singular beat, never dropped for spacing.
    expect(kept.some((p) => p.reason === "climax")).toBe(true);

    // No two caption-cut clicks closer than 2.5s, regardless of level.
    const captionCutTimes = kept
      .filter((p) => p.reason === "captionCut")
      .map((p) => p.at)
      .sort((a, b) => a - b);
    for (let i = 1; i < captionCutTimes.length; i++) {
      expect(captionCutTimes[i]! - captionCutTimes[i - 1]!).toBeGreaterThanOrEqual(2.5);
    }

    expect(kept.length).toBeLessThanOrEqual(13);
    expect(dropped).toBe(placements.length - kept.length);
    expect(dropped).toBeGreaterThan(0);
  });

  it("thins more aggressively at a lower level than at the default", () => {
    const placements: SoundPlacement[] = [
      ...Array.from({ length: 13 }, (_, i) => click(i)),
      climax(12.4),
    ];

    const atFull = thinPlacements(placements, 1, 28);
    const atHalf = thinPlacements(placements, 0.5, 28);

    expect(atHalf.kept.length).toBeLessThan(atFull.kept.length);
    // The climax is a singular beat and must survive at every level.
    expect(atHalf.kept.some((p) => p.reason === "climax")).toBe(true);
  });

  it("prefers a punch-in over a caption cut 0.3s away, since punchIn outranks captionCut", () => {
    // PRIORITY in sound-design.ts orders CUE_SOUNDS as:
    // castIntro, climax, statCard, punchIn, captionCut — a lower index means
    // higher priority, so punchIn (index 3) strictly outranks captionCut
    // (index 4). If that ordering were ever reversed, this assertion should
    // flip along with it.
    const placements: SoundPlacement[] = [click(5), punchIn(5.3)];

    const { kept, dropped } = thinPlacements(placements, 1, 28);

    expect(kept).toHaveLength(1);
    expect(kept[0]!.reason).toBe("punchIn");
    expect(dropped).toBe(1);
  });

  it("returns nothing dropped for an empty input", () => {
    const { kept, dropped } = thinPlacements([], 1, 28);
    expect(kept).toEqual([]);
    expect(dropped).toBe(0);
  });
});
