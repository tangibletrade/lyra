import { describe, it, expect } from "vitest";
import {
  parseSilences,
  speechFromSilences,
  packRegions,
  unpackTime,
} from "../speech-regions.js";
import { packSpeech } from "../whisper.js";

/**
 * Speech triage is what turns "transcribe an hour" into "transcribe the six
 * minutes someone talked". These pin the parts that, if wrong, produce a
 * transcript with the right words at the wrong times — which is worse than
 * no transcript, because every planner downstream would trust it.
 */

const LOG = `
[silencedetect @ 0x55] silence_start: 0
[silencedetect @ 0x55] silence_end: 4.2 | silence_duration: 4.2
size=N/A time=00:00:10.00 bitrate=N/A
[silencedetect @ 0x55] silence_start: 9.5
[silencedetect @ 0x55] silence_end: 30.0 | silence_duration: 20.5
[silencedetect @ 0x55] silence_start: 33.1
`;

describe("parseSilences", () => {
  it("reads start/end pairs and closes a trailing silence at EOF", () => {
    expect(parseSilences(LOG, 40)).toEqual([
      { start: 0, end: 4.2 },
      { start: 9.5, end: 30 },
      { start: 33.1, end: 40 },
    ]);
  });
  it("returns nothing for a log with no silences", () => {
    expect(parseSilences("frame=1 fps=0", 40)).toEqual([]);
  });
});

describe("speechFromSilences", () => {
  it("is the padded complement, merged and filtered", () => {
    const regions = speechFromSilences(parseSilences(LOG, 40), 40);
    // speech at [4.2, 9.5] and [30, 33.1], each padded by 0.3s
    expect(regions).toEqual([
      { start: 3.9, end: 9.8 },
      { start: 29.7, end: 33.4 },
    ]);
  });
  it("treats a file with no detected silence as one region", () => {
    expect(speechFromSilences([], 12)).toEqual([{ start: 0, end: 12 }]);
  });
  it("drops slivers and merges near-touching regions", () => {
    const silences = [
      { start: 0, end: 5 },
      { start: 5.2, end: 5.5 }, // 0.2s blip between silences → a sliver, gets dropped
      { start: 5.9, end: 10 }, // 0.4s of speech at 5.5–5.9, padded to 5.2–6.2 (1.0s) → kept
      { start: 10.2, end: 20 },
    ];
    const regions = speechFromSilences(silences, 20);
    // 5.0–5.2 padded → 4.7–5.5; 5.5–5.9 padded → 5.2–6.2; gap 0 → merged: 4.7–6.2
    // 10.0–10.2 padded → 9.7–10.5 (0.8s) → kept
    expect(regions).toEqual([
      { start: 4.7, end: 6.2 },
      { start: 9.7, end: 10.5 },
    ]);
  });
  it("returns nothing for a fully silent file", () => {
    expect(speechFromSilences([{ start: 0, end: 30 }], 30)).toEqual([]);
  });
});

describe("packRegions / unpackTime", () => {
  const regions = [
    { start: 10, end: 14 },
    { start: 100, end: 103 },
  ];
  it("lays regions end to end with a gap", () => {
    const { packed, totalSeconds } = packRegions(regions, 0.5);
    expect(packed.map((p) => p.packedStart)).toEqual([0, 4.5]);
    expect(totalSeconds).toBe(7.5);
  });
  it("maps packed times back to source times", () => {
    const { packed } = packRegions(regions, 0.5);
    expect(unpackTime(0, packed)).toBe(10);
    expect(unpackTime(2.5, packed)).toBe(12.5);
    expect(unpackTime(4.5, packed)).toBe(100);
    expect(unpackTime(7.5, packed)).toBe(103);
  });
  it("clamps a time inside the inserted gap to the nearest region edge", () => {
    const { packed } = packRegions(regions, 0.5);
    expect(unpackTime(4.1, packed)).toBe(14); // just after region 1
    expect(unpackTime(4.4, packed)).toBe(100); // just before region 2
    expect(unpackTime(99, packed)).toBe(103); // past the end
  });
});

describe("packSpeech", () => {
  it("copies only the speech samples, in order, separated by silence", () => {
    const SR = 16000;
    const audio = new Float32Array(SR * 10); // 10s
    for (let i = 0; i < audio.length; i++) audio[i] = i / SR; // value == time
    const { packed, map } = packSpeech(audio, [
      { start: 1, end: 2 },
      { start: 8, end: 9 },
    ]);
    expect(packed.length).toBe(Math.ceil(2.5 * SR)); // 1 + 0.5 gap + 1
    expect(packed[0]).toBeCloseTo(1, 4);
    expect(packed[SR - 1]).toBeCloseTo(2, 3);
    expect(packed[SR + Math.floor(0.25 * SR)]).toBe(0); // the gap is silence
    expect(packed[Math.floor(1.5 * SR)]).toBeCloseTo(8, 4);
    expect(map.map((m) => m.packedStart)).toEqual([0, 1.5]);
  });
});
