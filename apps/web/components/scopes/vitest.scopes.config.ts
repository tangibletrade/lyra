import { defineConfig } from "vitest/config";

/**
 * Scoped vitest config for the pure scope math. No workspace deps, node env.
 * Run from repo root:
 *   npx vitest run -c apps/web/components/scopes/vitest.scopes.config.ts
 */
export default defineConfig({
  root: __dirname,
  test: {
    include: ["scope-math.test.ts"],
    environment: "node",
  },
});
