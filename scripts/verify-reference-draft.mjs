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
 * Run: node scripts/verify-reference-draft.mjs
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const TSX_ESM_API = resolve(ENGINE_DIR, "node_modules/tsx/dist/esm/api/index.mjs");

const { register } = await import(pathToFileURL(TSX_ESM_API).href);
// A namespaced register() is required to get back the scoped `.import()` /
// `.unregister()` pair — the no-args form only returns a bare unregister fn.
const api = register({ namespace: "verify-reference-draft" });

try {
  await api.import(
    pathToFileURL(resolve(__dirname, "verify-reference-draft.impl.mts")).href,
    import.meta.url,
  );
} finally {
  api.unregister();
}
