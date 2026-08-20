import { defineConfig } from "vitest/config";

/**
 * The engine had no test runner before this file. `vitest` is already installed
 * at the workspace root (it is @lyra/timeline's dev dependency), so no install
 * is needed — run the engine's tests with:
 *
 *     cd apps/engine && ../../node_modules/.bin/vitest run
 *
 * (There is intentionally no `test` script added to apps/engine/package.json
 * here; wiring that into the workspace's test command is a separate change.)
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
