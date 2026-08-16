import { it } from "vitest";
/**
 * Verification for caption render modes + emphasis detection.
 *
 * @lyra/compositions has no vitest/jest setup (see dynamic-mg.test.ts) — this
 * is a plain assertion script with an exported `run()`, meant to be executed
 * under node (e.g. via tsx) rather than a test runner. It covers the schema/
 * template/emphasis contracts described in the acceptance criteria; the
 * pixel-level renderMode behaviour (word-by-word shows one word, slide-* is
 * offset+faded then settled) is exercised against the live engine via
 * GET /api/projects/:id/frame, which needs a running server and isn't
 * something a static script can assert.
 */
import {
  CaptionStyle,
  getCaptionTemplate,
  resolveCaptionStyle,
  detectCaptionEmphasis,
} from "@lyra/timeline";

function assert(cond: unknown, message: string): void {
  if (!cond) throw new Error(`FAIL: ${message}`);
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

  // --- renderMode default preserves the pre-existing look --------------
  check("CaptionStyle.parse({}) defaults renderMode to 'default'", () => {
    const s = CaptionStyle.parse({});
    assert(s.renderMode === "default", `got ${s.renderMode}`);
  });

  // --- new templates carry renderMode through the schema ----------------
  for (const name of ["word-by-word", "slide-up-line", "slide-left-line"]) {
    check(`getCaptionTemplate("${name}").style survives CaptionStyle.parse`, () => {
      const tmpl = getCaptionTemplate(name);
      assert(!!tmpl, "template not found");
      const parsed = CaptionStyle.parse(tmpl!.style);
      assert(
        parsed.renderMode !== "default",
        `expected a non-default renderMode, got ${parsed.renderMode}`,
      );
      assert(
        parsed.renderMode === tmpl!.style.renderMode,
        "renderMode did not survive re-parsing",
      );
    });
  }

  check('resolveCaptionStyle("word-by-word") returns renderMode "word-by-word"', () => {
    const resolved = resolveCaptionStyle("word-by-word");
    assert(!!resolved, "resolveCaptionStyle returned undefined");
    assert(
      resolved!.renderMode === "word-by-word",
      `got ${resolved!.renderMode}`,
    );
  });

  check('resolveCaptionStyle("slide-up-line") returns renderMode "slide-up"', () => {
    const resolved = resolveCaptionStyle("slide-up-line");
    assert(resolved?.renderMode === "slide-up", `got ${resolved?.renderMode}`);
  });

  check('resolveCaptionStyle("slide-left-line") returns renderMode "slide-left"', () => {
    const resolved = resolveCaptionStyle("slide-left-line");
    assert(
      resolved?.renderMode === "slide-left",
      `got ${resolved?.renderMode}`,
    );
  });

  // --- emphasis detection, verified against proj_Nm34PQwEyQ's caption_1 -
  check(
    'detectCaptionEmphasis marks ["30","-609,"] emphasised and ["but","also"] not',
    () => {
      const words = [
        { text: "30" },
        { text: "-609," },
        { text: "but" },
        { text: "also" },
      ];
      const flags = detectCaptionEmphasis(words);
      assert(flags.length === 4, `expected 4 flags, got ${flags.length}`);
      assert(flags[0] === true, '"30" should be emphasised');
      assert(flags[1] === true, '"-609," should be emphasised');
      assert(flags[2] === false, '"but" should not be emphasised');
      assert(flags[3] === false, '"also" should not be emphasised');
    },
  );

  check("detectCaptionEmphasis is a pure function of text (no timing needed)", () => {
    const a = detectCaptionEmphasis([{ text: "hello" }, { text: "WORLD" }]);
    const b = detectCaptionEmphasis([{ text: "hello" }, { text: "WORLD" }]);
    assert(JSON.stringify(a) === JSON.stringify(b), "result was not stable");
  });

  if (results.some((r) => r.passed === 0)) {
    for (const r of results) {
      if (!r.passed) console.error(r.name);
    }
    throw new Error(`${total - passed}/${total} caption-render-modes checks failed`);
  }
  return results;
}

it("caption render modes", () => {
  // run() throws with the first failing check's message; each returned
  // entry is one named check, so a green run reports how many actually ran.
  const results = run();
  if (results.length === 0) throw new Error("no checks ran");
});
