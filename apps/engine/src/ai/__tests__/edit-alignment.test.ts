import { describe, it, expect } from "vitest";
import type { Transcript, TranscriptUtterance, TranscriptWord } from "../whisper.js";
import { alignPostedToRaw, editNotesFrom, type RawSource, type EditAlignment } from "../edit-alignment.js";

/**
 * Build a synthetic Whisper-shaped Transcript from plain sentences: each line
 * becomes one utterance, its words evenly timed, with a real gap between
 * utterances so they never touch.
 */
function buildTranscript(
  lines: string[],
  opts: { wordDur?: number; gap?: number; startAt?: number } = {},
): Transcript {
  const wordDur = opts.wordDur ?? 0.4;
  const gap = opts.gap ?? 1.5;
  let t = opts.startAt ?? 0.5;
  const words: TranscriptWord[] = [];
  const utterances: TranscriptUtterance[] = [];
  const round3 = (n: number) => Math.round(n * 1000) / 1000;
  for (const line of lines) {
    const toks = line.split(/\s+/);
    const uw: TranscriptWord[] = toks.map((tok, i) => ({
      text: tok,
      start: round3(t + i * wordDur),
      end: round3(t + i * wordDur + wordDur * 0.8),
    }));
    words.push(...uw);
    utterances.push({ start: uw[0]!.start, end: uw[uw.length - 1]!.end, text: line, words: uw });
    t += toks.length * wordDur + gap;
  }
  return { text: lines.join(" "), words, utterances };
}

const CLIP_A_LINES = [
  "Day one we are packing the van for the trip.",
  "This coffee shop has the best pastries in town.",
  "The weather looks rough but we are still driving north.",
  "We finally made it to the campsite after dark.",
  "Honestly this view might be the best one yet.",
  "Time to set up the tent before it gets colder.",
];

const CLIP_B_LINES = [
  "Quick stop for gas before the mountain pass.",
  "The kids are asleep so we drive in silence.",
  "Found a diner that only serves breakfast all day.",
  "Home stretch now just two more hours to go.",
];

function rawFootage(): RawSource[] {
  return [
    { assetId: "a", filename: "clipA.mp4", order: 0, transcript: buildTranscript(CLIP_A_LINES) },
    { assetId: "b", filename: "clipB.mp4", order: 1, transcript: buildTranscript(CLIP_B_LINES) },
  ];
}

describe("alignPostedToRaw", () => {
  it("recovers which raw lines were kept, reordered, and paraphrased", () => {
    const raw = rawFootage();
    // Posted plays: A#2, A#5 (paraphrased), B#1, A#4 — reordered relative to
    // shooting order, and A#5 has one word changed ("Honestly" → "Actually").
    const posted = buildTranscript([
      CLIP_A_LINES[1]!,
      "Actually this view might be the best one yet.",
      CLIP_B_LINES[0]!,
      CLIP_A_LINES[3]!,
    ]);

    const alignment = alignPostedToRaw(raw, posted);

    expect(alignment.spans).toHaveLength(4);
    expect(alignment.spans.map((s) => s.rawAssetId)).toEqual(["a", "a", "b", "a"]);

    // kept ≈ (sum of the 4 kept raw utterance lengths) / (sum of all 10).
    const rawLen = (u: TranscriptUtterance) => u.end - u.start;
    const clipAT = buildTranscript(CLIP_A_LINES);
    const clipBT = buildTranscript(CLIP_B_LINES);
    const totalRaw = [...clipAT.utterances, ...clipBT.utterances].reduce((s, u) => s + rawLen(u), 0);
    const keptRaw = [
      clipAT.utterances[1]!,
      clipAT.utterances[4]!,
      clipBT.utterances[0]!,
      clipAT.utterances[3]!,
    ].reduce((s, u) => s + rawLen(u), 0);
    expect(alignment.keptFraction).toBeGreaterThan(0);
    expect(alignment.keptFraction).toBeCloseTo(keptRaw / totalRaw, 1);
    expect(Math.abs(alignment.keptFraction - keptRaw / totalRaw)).toBeLessThan(0.05);

    expect(alignment.reorderedFraction).toBeGreaterThan(0);

    expect(alignment.hookText).toBe(CLIP_A_LINES[1]);
    expect(alignment.payoffText).toBe(CLIP_A_LINES[3]);

    expect(alignment.unmatchedPostedSeconds).toBeCloseTo(0, 1);
  });

  it("counts an unmatched posted line toward unmatchedPostedSeconds and yields no span for it", () => {
    const raw = rawFootage();
    const unrelated = "Please subscribe and hit the bell icon right now everyone.";
    const posted = buildTranscript([unrelated, CLIP_A_LINES[1]!]);

    const alignment = alignPostedToRaw(raw, posted);

    expect(alignment.spans).toHaveLength(1);
    expect(alignment.spans[0]!.rawAssetId).toBe("a");
    expect(alignment.spans[0]!.text).toBe(CLIP_A_LINES[1]);

    const unrelatedUtterance = posted.utterances[0]!;
    const expectedUnmatched = unrelatedUtterance.end - unrelatedUtterance.start;
    expect(alignment.unmatchedPostedSeconds).toBeCloseTo(expectedUnmatched, 1);
  });
});

describe("editNotesFrom", () => {
  it("is empty for no alignments", () => {
    expect(editNotesFrom([])).toBe("");
  });

  it("produces a short, plain-sentence brief mentioning the kept percentage", () => {
    const raw = rawFootage();
    const posted = buildTranscript([
      CLIP_A_LINES[1]!,
      "Actually this view might be the best one yet.",
      CLIP_B_LINES[0]!,
      CLIP_A_LINES[3]!,
    ]);
    const alignment: EditAlignment = alignPostedToRaw(raw, posted);

    const notes = editNotesFrom([alignment, alignment]);

    expect(notes.length).toBeLessThanOrEqual(350);
    expect(notes).toContain("%");
    expect(notes).not.toContain("—");
    expect(notes.length).toBeGreaterThan(0);
  });
});
