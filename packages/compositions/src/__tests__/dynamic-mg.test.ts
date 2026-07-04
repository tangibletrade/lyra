/**
 * Verification for the dynamic motion-graphic compile pipeline.
 *
 * The @lyra/compositions package has no vitest/jest setup, so this file is a
 * plain assertion script exercised by scripts/verify-compile.mjs (esbuild
 * bundles it + runs under node). It asserts the three acceptance cases from the
 * Wave 5 spec:
 *   (a) a spring-animated title card compiles and yields a component function;
 *   (b) code importing outside the whitelist fails with the friendly error;
 *   (c) syntactically broken TSX yields the error path (not a thrown exception).
 *
 * Exported `run()` returns a summary the runner prints.
 */
import { compileMotionGraphic, type LyraScope } from "../items/dynamic-mg.js";

/* ----------------------------- sample codes ------------------------------ */

/** (a) A spring-animated gradient title card. */
export const SAMPLE_TITLE_CARD = `
import { AbsoluteFill, useCurrentFrame, useVideoConfig, spring, interpolate } from "remotion";

export default function AnimatedTitle(props) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame, fps, config: { damping: 16, stiffness: 120 } });
  const y = interpolate(enter, [0, 1], [40, 0]);
  const title = props.title ?? "Hello Lyra";
  return (
    <AbsoluteFill
      style={{
        alignItems: "center",
        justifyContent: "center",
        background: "linear-gradient(135deg, #7c3aed 0%, #06b6d4 100%)",
      }}
    >
      <h1 style={{ opacity: enter, transform: "translateY(" + y + "px)", color: "#fff", fontSize: 120, fontWeight: 900, fontFamily: "Inter, sans-serif" }}>
        {title}
      </h1>
    </AbsoluteFill>
  );
}
`;

/** (b) Attempts a disallowed import at module top-level. */
export const SAMPLE_BAD_IMPORT = `
import fs from "fs";
import { AbsoluteFill } from "remotion";
export default function Bad() {
  fs.readFileSync("/etc/passwd");
  return <AbsoluteFill />;
}
`;

/** (c) Syntactically broken TSX. */
export const SAMPLE_BROKEN = `
import { AbsoluteFill } from "remotion";
export default function Broken() {
  return <AbsoluteFill style={{ color: "#fff" }  // <-- unclosed brace / tag
}
`;

/** A stub Lyra scope for invoking the factory. */
const STUB: LyraScope = {
  assets: {},
  project: { id: "p", name: "P", fps: 30, width: 1920, height: 1080 },
  style: undefined,
  AssetVideo: () => null,
  AssetImg: () => null,
};

interface Case {
  name: string;
  pass: boolean;
  detail: string;
}

export function run(): { ok: boolean; cases: Case[] } {
  const cases: Case[] = [];

  // (a) title card compiles + factory returns a function.
  {
    const r = compileMotionGraphic(SAMPLE_TITLE_CARD);
    let pass = false;
    let detail = "";
    if (r.ok) {
      const Comp = r.factory(STUB);
      pass = typeof Comp === "function";
      detail = pass
        ? "compiled; factory returned a component function"
        : `factory returned ${typeof Comp}`;
    } else {
      detail = `unexpected compile error: ${r.error}`;
    }
    cases.push({ name: "(a) spring title card compiles", pass, detail });
  }

  // (b) disallowed import -> friendly error (no throw-through).
  {
    let pass = false;
    let detail = "";
    try {
      const r = compileMotionGraphic(SAMPLE_BAD_IMPORT);
      if (!r.ok) {
        pass = /not allowed|only "react"/i.test(r.error);
        detail = r.error;
      } else {
        detail = "expected compile error, got ok";
      }
    } catch (e) {
      detail = `threw instead of returning error: ${String(e)}`;
    }
    cases.push({ name: "(b) disallowed import -> friendly error", pass, detail });
  }

  // (c) broken TSX -> error path (returned, not thrown).
  {
    let pass = false;
    let detail = "";
    try {
      const r = compileMotionGraphic(SAMPLE_BROKEN);
      pass = !r.ok && typeof r.error === "string" && r.error.length > 0;
      detail = r.ok ? "expected error, got ok" : r.error;
    } catch (e) {
      detail = `threw instead of returning error: ${String(e)}`;
    }
    cases.push({ name: "(c) broken TSX -> error path", pass, detail });
  }

  return { ok: cases.every((c) => c.pass), cases };
}
