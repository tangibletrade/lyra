import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

/**
 * Scoped vitest config for the collision-geometry test. Aliases the workspace
 * `@lyra/timeline` package to its TypeScript source so the pure geometry (which
 * only needs `interpolateKeyframes` at runtime) resolves without a build step.
 * Run from repo root:
 *   npx vitest run -c apps/web/components/preview-overlays/vitest.collision.config.ts
 */
export default defineConfig({
  root: __dirname,
  resolve: {
    alias: {
      "@lyra/timeline": resolve(__dirname, "../../../../packages/timeline/src/index.ts"),
    },
  },
  test: {
    include: ["collision.test.ts"],
    environment: "node",
  },
});
