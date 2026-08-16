import { it } from "vitest";
/**
 * Verification for captionEndOverrides (DEFECT 1: captions fuse in the
 * render). See the doc comment on captionEndOverrides in
 * TimelineComposition.tsx for the full write-up; this file reproduces the
 * exact reported case plus the pre-existing offset-overlap case it must not
 * regress.
 *
 * The checks live in an exported `run()` (matching caption-render-modes.ts)
 * and are driven by a one-line vitest wrapper at the bottom, so `npm test -w
 * @lyra/compositions` — and therefore scripts/verify.mjs — actually executes
 * them. Before this, nothing in the repo ran either file.
 */
import type { CaptionItem, Item } from "@lyra/timeline";
import { captionEndOverrides, sequenceWindow } from "../TimelineComposition.js";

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

  // --- Frame-domain adjacency (the residual the 2min reel exposed) --------
  // The seconds-domain checks above all passed while the EXPORT still showed
  // two captions sharing frames 2726 and 3178. Cause was the renderer's own
  // frame math, not the overlap resolution: `from` and the *length* were
  // rounded independently. These checks drive the real sequenceWindow().
  check("abutting items never share a frame (exhaustive sweep)", () => {
    const fps = 30;
    // Sweep sub-frame starts across a full frame in 1ms steps; each pair abuts
    // exactly (a.end === b.start), which is how captions come off the planner.
    for (let ms = 0; ms < 1000; ms++) {
      const start = 90 + ms / 1000;
      for (const spanMs of [33, 40, 66, 100, 133, 200, 500]) {
        const mid = start + spanMs / 1000;
        const end = mid + spanMs / 1000;
        const a = sequenceWindow(start, mid, 0, fps);
        const b = sequenceWindow(mid, end, 0, fps);
        // Empty windows are skipped by the renderer, so they cannot collide.
        assert(
          a.from + Math.max(0, a.durationInFrames) <= b.from,
          `abutting pair overlaps: a=[${a.from},${a.from + a.durationInFrames}) ` +
            `b starts ${b.from} (start=${start}, span=${spanMs}ms)`,
        );
      }
    }
  });

  check("the two exact frames the reel export fused (2726, 3178) are clean", () => {
    const fps = 30;
    // Reconstructed from the shipped timeline: caption_33/34 and caption_41/42
    // were RAW-adjacent (non-colliding) yet each fused for one frame.
    for (const [s, m, e] of [
      [90.82, 90.86, 91.4],
      [105.9, 105.94, 106.5],
    ] as const) {
      const a = sequenceWindow(s, m, 0, fps);
      const b = sequenceWindow(m, e, 0, fps);
      assert(
        a.from + a.durationInFrames <= b.from,
        `pair (${s},${m},${e}) still overlaps at frame ${b.from}`,
      );
      // And no gap either — a dropped frame would read as a caption flicker.
      assert(
        a.from + a.durationInFrames === b.from,
        `pair (${s},${m},${e}) leaves a gap before frame ${b.from}`,
      );
    }
  });

  check("a crossfade extension still overlaps deliberately", () => {
    const fps = 30;
    const a = sequenceWindow(10, 12, 0.5, fps);
    const b = sequenceWindow(12, 14, 0, fps);
    assert(
      a.from + a.durationInFrames === b.from + 15,
      `expected the 0.5s OUT extension to reach 15 frames past ${b.from}, ` +
        `got ${a.from + a.durationInFrames}`,
    );
  });

  // A sub-frame item must resolve to an EMPTY window, not a floored 1-frame
  // one: flooring is what let a 33ms caption steal its neighbour's frame
  // (start=90.05, span=33ms produced a=[2702,2703) against b.from=2702).
  // The renderer skips empty windows.
  check("a sub-frame item resolves to an empty window, not a stolen frame", () => {
    assert(
      sequenceWindow(5.0, 5.001, 0, 30).durationInFrames <= 0,
      "a 1ms item must not claim a frame",
    );
    const a = sequenceWindow(90.05, 90.083, 0, 30);
    const b = sequenceWindow(90.083, 90.116, 0, 30);
    assert(a.durationInFrames <= 0, "the 33ms repro span must be empty");
    assert(
      a.from + Math.max(0, a.durationInFrames) <= b.from,
      "the 33ms repro must not overlap its neighbour",
    );
  });

  if (results.some((r) => r.passed === 0)) {
    for (const r of results) {
      if (!r.passed) console.error(r.name);
    }
    throw new Error(`${total - passed}/${total} caption-overlap checks failed`);
  }
  return results;
}

it("caption overlap resolution and frame windows", () => {
  // run() throws with the first failing check's message; each returned
  // entry is one named check, so a green run reports how many actually ran.
  const results = run();
  if (results.length === 0) throw new Error("no checks ran");
});
