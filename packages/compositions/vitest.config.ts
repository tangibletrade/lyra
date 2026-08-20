import { defineConfig } from "vitest/config";

/**
 * Only the __tests__ files that actually declare vitest cases are collected.
 * dynamic-mg.test.ts and effects-apply.test.ts are still the older
 * self-invoking assertion scripts (they run their checks at import and throw on
 * failure); vitest reports a file with no `it()` as "No test suite found", so
 * collecting them would fail the gate whether or not their checks passed.
 * Convert them the same way caption-overlap/caption-render-modes were — a
 * one-line `it()` around the exported `run()` — and drop them from this list.
 */
export default defineConfig({
  test: {
    include: [
      "src/__tests__/caption-overlap.test.ts",
      "src/__tests__/caption-render-modes.test.ts",
      "src/__tests__/preset-accent.test.ts",
      "src/__tests__/preset-parity.test.ts",
      "src/__tests__/font-fallback.test.ts",
    ],
  },
});
