#!/usr/bin/env node
/**
 * Reference-draft acceptance check.
 *
 * Unlike verify-g1.mjs / isolation-test.mjs this does NOT talk to a live
 * engine over HTTP — it seeds a scratch SQLite db and calls the planner
 * (ai/reference-draft.ts) and the apply-ops service in-process, so it needs no
 * running dev server (and none of the ML models scene-cut rhythm doesn't
 * require: this is pure arithmetic over fabricated sceneCuts/duration).
 *
 * The actual logic lives in the .mts sibling so it can import the engine's
 * TypeScript sources directly; this wrapper's only job is to register tsx's
 * ESM loader in-process (the same loader `apps/engine`'s own `tsx watch`
 * uses) before importing it — resolved from apps/engine/node_modules since
 * tsx is that workspace's devDependency, not hoisted to the repo root.
 *
 * `--project <id>` additionally runs a READ-ONLY fidelity scorecard against
 * the real data dir (verify-reference-draft.real.impl.mts), in a freshly
 * spawned child process — see that file's header for why it can't just be a
 * second code path in this same process (paths.ts's DATA_DIR is a const fixed
 * at first import, and this process has already pointed it at a scratch dir
 * by the time the fixture run above finishes).
 *
 * Run: node scripts/verify-reference-draft.mjs [--project <id>]
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const __filename = fileURLToPath(import.meta.url);
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const TSX_ESM_API = resolve(ENGINE_DIR, "node_modules/tsx/dist/esm/api/index.mjs");

const args = process.argv.slice(2);
const realProjectChild = args.includes("--__real-project-child");

const { register } = await import(pathToFileURL(TSX_ESM_API).href);
// A namespaced register() is required to get back the scoped `.import()` /
// `.unregister()` pair — the no-args form only returns a bare unregister fn.
const api = register({ namespace: "verify-reference-draft" });

if (realProjectChild) {
  // Clean child process: LYRA_DATA_DIR is deliberately NOT set here (see
  // below), so apps/engine/src/paths.ts resolves DATA_DIR to the real
  // on-disk `data/` dir this process has never touched.
  try {
    await api.import(
      pathToFileURL(resolve(__dirname, "verify-reference-draft.real.impl.mts")).href,
      import.meta.url,
    );
  } finally {
    api.unregister();
  }
} else {
  try {
    await api.import(
      pathToFileURL(resolve(__dirname, "verify-reference-draft.impl.mts")).href,
      import.meta.url,
    );
  } finally {
    api.unregister();
  }

  const projectIdx = args.indexOf("--project");
  const projectId = projectIdx !== -1 ? args[projectIdx + 1] : undefined;
  if (projectId) {
    const { spawnSync } = await import("node:child_process");
    // Explicit env, NOT `...process.env` verbatim: the fixture run above set
    // LYRA_DATA_DIR (and then deleted its scratch dir) on THIS process — a
    // naively inherited env would point the child at a directory that no
    // longer exists instead of the real data dir.
    const childEnv = { ...process.env, LYRA_VERIFY_PROJECT_ID: projectId };
    delete childEnv.LYRA_DATA_DIR;
    const fixturePassed = process.exitCode === 0 || process.exitCode == null;
    const res = spawnSync(process.execPath, [__filename, "--__real-project-child"], {
      stdio: "inherit",
      env: childEnv,
    });
    const realPassed = res.status === 0;
    process.exitCode = fixturePassed && realPassed ? 0 : 1;
  }
}
