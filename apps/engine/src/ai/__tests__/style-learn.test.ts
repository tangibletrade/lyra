import { describe, it, expect } from "vitest";
import { Project, getCaptionTemplate } from "@lyra/timeline";
import { learnStyle, toPersonaPatch, type LearnSample } from "../style-learn.js";

/**
 * `learnStyle`/`toPersonaPatch` are pure (no DB, no I/O) so these tests build
 * `Project` docs directly through `Project.parse` — no LYRA_DATA_DIR bootstrap
 * needed, unlike house-style.test.ts which touches the real personas store.
 */

type AssetStub = { id: string; filename: string; kind: "video" | "audio" | "image" };

function buildProject(opts: {
  id: string;
  width: number;
  height: number;
  captionTemplateName: "karaoke-highlight" | "clean-bottom";
  totalSeconds: number;
  clipCount?: number;
}): LearnSample {
  const clipCount = opts.clipCount ?? 5;
  const clipLen = opts.totalSeconds / clipCount;

  const videoAssets: AssetStub[] = Array.from({ length: clipCount }, (_, i) => ({
    id: `${opts.id}_va_${i}`,
    filename: `${opts.id}-clip${i}.mp4`,
    kind: "video",
  }));
  const videoItems = videoAssets.map((a, i) => ({
    id: `${opts.id}_vi_${i}`,
    type: "video" as const,
    start: i * clipLen,
    end: (i + 1) * clipLen,
    trackId: "main",
    assetId: a.id,
    trimStart: 0,
    trimEnd: clipLen,
  }));

  const capStyle = getCaptionTemplate(opts.captionTemplateName)!.style;
  const captionItems = [0, 1, 2].map((i) => ({
    id: `${opts.id}_cap_${i}`,
    type: "caption" as const,
    start: i * (opts.totalSeconds / 3),
    end: (i + 1) * (opts.totalSeconds / 3),
    trackId: "captions",
    words: [],
    style: capStyle,
  }));

  // 6 SFX drops: two each of click / ding / whoosh.
  const sfxNames = ["click", "ding", "whoosh"];
  const sfxAssets: AssetStub[] = sfxNames.flatMap((name, ni) =>
    [0, 1].map((k) => ({ id: `${opts.id}_sfx_${ni}_${k}`, filename: name, kind: "audio" as const })),
  );
  const sfxItems = sfxAssets.map((a, i) => ({
    id: `${opts.id}_sfxi_${i}`,
    type: "audio" as const,
    start: i * 2,
    end: i * 2 + 0.3,
    trackId: "sfx",
    assetId: a.id,
    trimStart: 0,
    trimEnd: 0.3,
    volume: 0.6,
  }));

  const bedAsset: AssetStub = { id: `${opts.id}_bed`, filename: "bed.mp3", kind: "audio" };
  const bedItem = {
    id: `${opts.id}_bedi`,
    type: "audio" as const,
    start: 0,
    end: opts.totalSeconds,
    trackId: "music",
    assetId: bedAsset.id,
    trimStart: 0,
    trimEnd: opts.totalSeconds,
    volume: 0.22,
  };

  const project = Project.parse({
    id: opts.id,
    name: opts.id,
    fps: 30,
    width: opts.width,
    height: opts.height,
    tracks: [
      { id: "main", index: 1, kind: "video", items: videoItems },
      { id: "captions", index: 2, kind: "overlay", items: captionItems },
      { id: "sfx", index: 3, kind: "audio", items: sfxItems },
      { id: "music", index: 4, kind: "audio", items: [bedItem] },
    ],
    assets: [],
  });

  return {
    project,
    assets: [...videoAssets, ...sfxAssets, bedAsset],
  };
}

describe("learnStyle", () => {
  it("returns an empty, non-throwing result for no samples", () => {
    const learned = learnStyle([]);
    expect(learned.sampleSize).toBe(0);
    expect(learned.platforms).toEqual([]);
    expect(learned.sfxPalette).toEqual([]);
    expect(learned.evidence).toEqual([]);
    expect(toPersonaPatch(learned)).toEqual({});
  });

  it("measures caption template, per-aspect length, meme intensity, SFX palette and music volume across finished vlogs", () => {
    const p1 = buildProject({
      id: "p1",
      width: 1080,
      height: 1920,
      captionTemplateName: "karaoke-highlight",
      totalSeconds: 30,
    });
    const p2 = buildProject({
      id: "p2",
      width: 1080,
      height: 1920,
      captionTemplateName: "clean-bottom",
      totalSeconds: 30,
    });
    const p3 = buildProject({
      id: "p3",
      width: 1920,
      height: 1080,
      captionTemplateName: "karaoke-highlight",
      totalSeconds: 60,
    });

    const learned = learnStyle([p1, p2, p3]);

    expect(learned.sampleSize).toBe(3);

    // Caption template: karaoke-highlight wins 2-to-1 over clean-bottom.
    expect(learned.captionTemplate).toBe("karaoke-highlight");
    expect(learned.captionStyle).toBeUndefined();

    // Per-aspect duration targets, median video-track length rounded to 5s.
    expect(learned.platforms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ aspect: "9:16", durationTargetSec: 30, samples: 2 }),
        expect.objectContaining({ aspect: "16:9", durationTargetSec: 60, samples: 1 }),
      ]),
    );

    // 6 sfx / 30s = 12/min on the two vertical vlogs, 6 sfx / 60s = 6/min on
    // the horizontal one; median density 12/min => top meme intensity.
    expect(learned.memeIntensity).toBe(3);

    // All three sounds appear in all three samples, so all qualify (>=2 needed).
    expect(learned.sfxPalette).toEqual(expect.arrayContaining(["click", "ding", "whoosh"]));
    expect(learned.sfxPalette.length).toBeLessThanOrEqual(8);

    // Every project's music bed sits at 0.22.
    expect(learned.musicVolume).toBeCloseTo(0.22);

    expect(learned.evidence.length).toBeGreaterThan(0);
    expect(learned.evidence.some((line) => line.includes("karaoke-highlight"))).toBe(true);

    const patch = toPersonaPatch(learned);
    // Only fields that were actually learned AND representable on a Persona.
    expect(Object.keys(patch).sort()).toEqual(
      ["captionTemplate", "memeIntensity", "platforms", "sfxPalette"].sort(),
    );
    expect(patch.captionTemplate).toBe("karaoke-highlight");
    expect(patch.memeIntensity).toBe(3);
    expect(patch.sfxPalette).toEqual(expect.arrayContaining(["click", "ding", "whoosh"]));
    expect(patch.platforms).toHaveLength(2);
    expect(patch.platforms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ aspect: "9:16", durationTargetSec: 30 }),
        expect.objectContaining({ aspect: "16:9", durationTargetSec: 60 }),
      ]),
    );
  });

  it("never throws on a project with no video items and skips it", () => {
    const noVideo = Project.parse({
      id: "empty",
      name: "empty",
      width: 1080,
      height: 1920,
      tracks: [{ id: "captions", index: 1, kind: "overlay", items: [] }],
      assets: [],
    });
    const learned = learnStyle([{ project: noVideo, assets: [] }]);
    expect(learned.sampleSize).toBe(0);
    expect(toPersonaPatch(learned)).toEqual({});
  });
});
