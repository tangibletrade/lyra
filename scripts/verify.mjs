#!/usr/bin/env node
/**
 * lyra-verify — one command that runs every gate before a commit.
 *
 *   node scripts/verify.mjs            # full: tsc x4 + timeline tests + web build + isolation
 *   node scripts/verify.mjs --fast     # skip the web build (slowest) + isolation
 *   node scripts/verify.mjs --no-iso   # skip the isolation test (needs a clean node env)
 *
 * Exits non-zero if any gate fails, printing a compact PASS/FAIL board.
 * This is the "did I break anything" check the orchestrator kept running by hand.
 */
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = new Set(process.argv.slice(2));
const FAST = argv.has("--fast");
const NO_ISO = argv.has("--no-iso") || FAST;

const gates = [
  ["tsc: timeline", ["npx", "tsc", "--noEmit", "-p", "packages/timeline"]],
  ["tsc: compositions", ["npx", "tsc", "--noEmit", "-p", "packages/compositions"]],
  ["tsc: engine", ["npx", "tsc", "--noEmit", "-p", "apps/engine"]],
  ["tsc: web", ["npx", "tsc", "--noEmit", "-p", "apps/web"]],
  ["timeline tests", ["npm", "test", "-w", "@lyra/timeline"]],
  ["compositions tests", ["npm", "test", "-w", "@lyra/compositions"]],
  ["engine tests", ["npm", "test", "-w", "engine"]],
  // The collision geometry has its own scoped config (it aliases @lyra/timeline
  // to source so it runs without a build). It lived outside this board until
  // the rect core was extracted for the render-safety check — a refactor of
  // shared geometry that nothing gates is exactly the wrong trade.
  [
    "collision tests",
    ["npx", "vitest", "run", "-c", "apps/web/components/preview-overlays/vitest.collision.config.ts"],
  ],
];
// The web build gets its own output dir: it otherwise shares `.next` with a
// running dev server, which holds `.next/trace` open and makes the build die
// with EPERM on Windows — intermittently, so this gate would fail at random
// while nothing was wrong with the code. See apps/web/next.config.mjs.
if (!FAST)
  gates.push([
    "web build",
    ["npm", "run", "build", "-w", "web"],
    { NEXT_DIST_DIR: ".next-verify" },
  ]);
if (!NO_ISO) gates.push(["isolation test", ["node", "scripts/isolation-test.mjs"]]);

const results = [];
const t0 = Date.now();
for (const [name, cmd, extraEnv] of gates) {
  process.stdout.write(`  … ${name}`.padEnd(28));
  const started = Date.now();
  // npm/npx are .cmd shims on Windows — run through the shell so they resolve.
  const r = spawnSync(cmd[0], cmd.slice(1), {
    cwd: ROOT,
    shell: process.platform === "win32",
    encoding: "utf8",
    env: { ...process.env, ...(extraEnv ?? {}) },
  });
  const ok = r.status === 0;
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  results.push([name, ok, secs, ok ? "" : (r.stdout || "") + (r.stderr || "")]);
  console.log(`\r  ${ok ? "PASS" : "FAIL"}  ${name.padEnd(20)} ${secs}s`);
}

const failed = results.filter((r) => !r[1]);
console.log("\n" + "─".repeat(48));
console.log(
  `  ${results.length - failed.length}/${results.length} gates passed  ·  ${((Date.now() - t0) / 1000).toFixed(1)}s total`,
);
if (failed.length) {
  console.log("\n  Failures:");
  for (const [name, , , out] of failed) {
    console.log(`\n  ▼ ${name}`);
    console.log(
      out
        .split("\n")
        .filter((l) => /error|fail|✗|Error|assert/i.test(l))
        .slice(0, 8)
        .map((l) => "    " + l.trim())
        .join("\n") || "    (see full output above)",
    );
  }
  process.exit(1);
}
console.log("  ✓ all gates green — safe to commit\n");
