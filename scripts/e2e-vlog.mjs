#!/usr/bin/env node
/**
 * lyra-e2e — the whole product, once, for real: fresh upload -> finished vlog.
 *
 * Runs apps/engine/src/__tests__/e2e-vlog.test.ts, which drives the actual
 * ingest pipeline, the actual (offline) AI analysis queue, and the actual
 * vlog build in-process against synthetic ffmpeg-generated footage — no
 * fabricated transcripts or scene cuts, no running dev server. It proves the
 * seam the rest of the engine test suite does not: that upload, analysis and
 * build actually hand off to one another correctly, end to end.
 *
 * Set LYRA_E2E_EXPORT=1 (which this runner always does) to also exercise the
 * export leg: render the built project with Remotion and inspect the file
 * that comes out. That leg needs a Chromium build @remotion/renderer can
 * drive — either `npx remotion browser ensure` (downloads one) or a
 * preinstalled Chromium/Chrome on this machine — and it is the slowest part
 * of the run by far (an actual render), so a machine without either will see
 * that leg fail while the rest of the smoke test still passed.
 *
 * Run: node scripts/e2e-vlog.mjs
 */
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ENGINE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../apps/engine");

const res = spawnSync(
  "npx",
  ["vitest", "run", "src/__tests__/e2e-vlog.test.ts"],
  {
    cwd: ENGINE_DIR,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, LYRA_E2E_EXPORT: "1" },
  },
);

process.exitCode = res.status ?? 1;
