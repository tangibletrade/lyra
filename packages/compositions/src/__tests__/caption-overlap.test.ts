/**
 * Verification for captionEndOverrides (DEFECT 1: captions fuse in the
 * render). See the doc comment on captionEndOverrides in
 * TimelineComposition.tsx for the full write-up; this file reproduces the
 * exact reported case plus the pre-existing offset-overlap case it must not
 * regress.
 *
 * @lyra/compositions has no vitest/jest setup (see dynamic-mg.test.ts) — this
 * is a plain assertion script with an exported `run()`, meant to be executed
 * under node (e.g. via tsx) rather than a test runner, matching
 * caption-render-modes.test.ts.
 */
import type { CaptionItem, Item } from "@lyra/timeline";
import { captionEndOverrides } from "../TimelineComposition.js";

function assert(cond: unknown, message: string): void {
  if (!cond) throw new Error(`FAIL: ${message}`);
}

/** Minimal caption item — only the fields captionEndOverrides reads matter. */
function caption(id: string, start: number, end: number): CaptionItem {
  return {
    id,
    type: "caption",
    start,
    end,
    trackId: "track_1",
    locked: false,
    effects: [],
    keyframes: [],
    words: [],
    style: {
      fontFamily: "Inter",
      fontSize: 48,
      fill: "#ffffff",
      activeFill: "#ffe600",
      align: "center",
      maxWords: 0,
      uppercase: false,
      renderMode: "default",
    },
    transform: {
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
      opacity: 1,
    } as CaptionItem["transform"],
  } as CaptionItem;
}

/**
 * At every instant covered by `items`, at most one item's effective
 * [start, effectiveEnd) may contain that instant. Sampled at each item's own
 * start plus a few interior points — sufficient because effective ranges are
 * always sub-ranges of the raw ones and boundaries are where fusion happens.
 */
function assertNeverOverlapping(
  items: readonly Item[],
  overrides: Map<string, number>,
  hidden: Set<string>,
): void {
  const visible = items
    .filter((it) => it.type === "caption" && !hidden.has(it.id))
    .map((it) => ({
      id: it.id,
      start: it.start,
      end: overrides.get(it.id) ?? it.end,
    }))
    .filter((it) => it.end > it.start);

  const samplePoints = new Set<number>();
  for (const it of visible) {
    samplePoints.add(it.start);
    samplePoints.add(it.start + (it.end - it.start) / 2);
  }

  for (const t of samplePoints) {
    const live = visible.filter((it) => t >= it.start && t < it.end);
    assert(
      live.length <= 1,
      `at t=${t}, ${live.length} captions live simultaneously: ${live
        .map((it) => it.id)
        .join(", ")}`,
    );
  }
}

export function run(): { passed: number; name: string }[] {
  const results: { passed: number; name: string }[] = [];
  let passed = 0;
  let total = 0;
  const check = (name: string, fn: () => void) => {
    total++;
    try {
      fn();
      passed++;
    } catch (e) {
      results.push({ passed: 0, name: `${name}: ${(e as Error).message}` });
      return;
    }
    results.push({ passed: 1, name });
  };

  // --- DEFECT 1's exact reproduction ------------------------------------
  // caption_26  80.88-82.74  "I wish someone built an"
  // caption_30  82.00-82.20  "I'm not even looking for"
  // caption_31  82.00-82.20  "that."
  // caption_30 and caption_31 share an IDENTICAL start and end.
  check(
    "identical-range pair (caption_30/31) plus a spanning caption never render together",
    () => {
      const items: Item[] = [
        caption("caption_26", 80.88, 82.74),
        caption("caption_30", 82.0, 82.2),
        caption("caption_31", 82.0, 82.2),
      ];
      const { overrides, hidden } = captionEndOverrides(items);

      // The earlier, longer caption is clipped back to where the tied pair
      // begins.
      assert(
        overrides.get("caption_26") === 82.0,
        `expected caption_26 clipped to 82.0, got ${overrides.get("caption_26")}`,
      );
      // Exactly one of the identical-range pair must survive; per the
      // "most recent start wins, array order breaks ties" policy, the one
      // appearing later in the track's item list (caption_31) wins and
      // caption_30 is hidden outright (not merely clipped to zero length).
      assert(hidden.has("caption_30"), "expected caption_30 to be hidden");
      assert(!hidden.has("caption_31"), "expected caption_31 to survive");
      assert(
        !overrides.has("caption_31"),
        "caption_31's range should be untouched",
      );

      // Explicitly nail down the "I'M NOT THAT.looking" repro instant: at
      // t=82.0 exactly one caption may be live.
      const liveAt82 = items
        .filter((it) => it.type === "caption" && !hidden.has(it.id))
        .map((it) => ({ id: it.id, start: it.start, end: overrides.get(it.id) ?? it.end }))
        .filter((it) => 82.0 >= it.start && 82.0 < it.end);
      assert(
        liveAt82.length === 1 && liveAt82[0]!.id === "caption_31",
        `expected only caption_31 live at t=82.0, got ${liveAt82.map((it) => it.id).join(", ")}`,
      );

      assertNeverOverlapping(items, overrides, hidden);
    },
  );

  // --- Pre-existing offset-overlap case must not regress -----------------
  // A long outer span ("Morning.") with a shorter, more specific span
  // starting inside it and ending before the outer one does.
  check(
    "offset overlap (nested span) still clips the earlier caption's end, not hides it",
    () => {
      const items: Item[] = [
        caption("outer", 10.25, 21.17),
        caption("inner", 12.0, 15.0),
      ];
      const { overrides, hidden } = captionEndOverrides(items);
      assert(!hidden.has("outer"), "outer should not be hidden, only clipped");
      assert(!hidden.has("inner"), "inner should be untouched");
      assert(
        overrides.get("outer") === 12.0,
        `expected outer clipped to 12.0, got ${overrides.get("outer")}`,
      );
      assert(!overrides.has("inner"), "inner's range should be untouched");
      assertNeverOverlapping(items, overrides, hidden);
    },
  );

  // --- N-way identical ranges (3+ captions, same start/end) --------------
  check(
    "three identical-range captions collapse to exactly one visible",
    () => {
      const items: Item[] = [
        caption("a", 5.0, 6.0),
        caption("b", 5.0, 6.0),
        caption("c", 5.0, 6.0),
      ];
      const { overrides, hidden } = captionEndOverrides(items);
      assert(hidden.has("a"), "a should be hidden");
      assert(hidden.has("b"), "b should be hidden");
      assert(!hidden.has("c"), "c (last in list) should survive");
      assertNeverOverlapping(items, overrides, hidden);
    },
  );

  // --- Non-overlapping captions are completely untouched (byte-identical) -
  check(
    "non-overlapping single captions produce no overrides and nothing hidden",
    () => {
      const items: Item[] = [
        caption("only_one", 1.0, 3.0),
        caption("next_one", 3.0, 5.0),
      ];
      const { overrides, hidden } = captionEndOverrides(items);
      assert(overrides.size === 0, `expected no overrides, got ${overrides.size}`);
      assert(hidden.size === 0, `expected nothing hidden, got ${hidden.size}`);
      assertNeverOverlapping(items, overrides, hidden);
    },
  );

  if (results.some((r) => r.passed === 0)) {
    for (const r of results) {
      if (!r.passed) console.error(r.name);
    }
    throw new Error(`${total - passed}/${total} caption-overlap checks failed`);
  }
  return results;
}

run();
