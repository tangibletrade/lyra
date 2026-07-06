#!/usr/bin/env node
/**
 * Wave H2 — per-user AI keys / settings / MCP-token VERIFICATION.
 *
 * Two parts:
 *
 *   A) IN-PROCESS resolution test (LYRA_CLOUD=1, isolated temp db): imports the
 *      engine modules directly, creates users A + B via the auth store, has A
 *      set a (fake) Anthropic key + a (fake) Pexels key, then asserts the H2
 *      key-resolution priority + per-user settings scoping using the SAME code
 *      paths chat/farm/scout/stock/article go through (effectiveChatSettings,
 *      resolveModel, resolveApiKey, resolveUserStockKeys) under runWithUser().
 *
 *   B) HTTP/boot test: spawns the engine to check the MCP-token get+rotate
 *      (old token 401s on /mcp, new works), masked GETs, and DATA_KEY-missing
 *      fail-fast at boot in cloud mode. Plus a local-mode (no-login) smoke.
 *
 * Prints a PASS/FAIL table; exits non-zero on any failure.
 *
 * Run: node scripts/h2-test.mjs
 */
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const ENGINE_ENTRY = resolve(ENGINE_DIR, "src/index.ts");
const TSX_CLI = resolve(ENGINE_DIR, "node_modules/tsx/dist/cli.mjs");

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
}

const FAKE_A_KEY = "sk-ant-A-verify-key-do-not-leak-AAAA";
const FAKE_B_KEY = "sk-ant-B-verify-key-do-not-leak-BBBB";
const FAKE_A_PEXELS = "pexels-A-verify-key-1234";

/* ============================ PART A: in-process ========================== */

async function inProcess() {
  console.log("\n=== PART A: in-process resolution (LYRA_CLOUD=1) ===");
  const dataDir = mkdtempSync(resolve(tmpdir(), "lyra-h2a-"));
  process.env.LYRA_DATA_DIR = dataDir;
  process.env.LYRA_CLOUD = "1";
  process.env.DATA_KEY = "h2-verify-datakey";
  delete process.env.LYRA_SHARED_AI;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.LYRA_CHAT_STUB;

  const imp = (p) => import(pathToFileURL(resolve(ENGINE_DIR, p)).href);
  const { initDb } = await imp("src/db/client.ts");
  const { ensureAuthTables, createUser, setUserAnthropicKeyEnc, getUserById } =
    await imp("src/auth/store.ts");
  const { ensureOwnerColumns } = await imp("src/auth/ownership.ts");
  const { runWithUser } = await imp("src/auth/context.ts");
  const { encryptSecret } = await imp("src/auth/crypto.ts");
  const {
    effectiveChatSettings,
    resolveModel,
    isConfigured,
    anthropicKey,
    NotConfiguredError,
  } = await imp("src/chat/config.ts");
  const { resolveApiKey, hasApiKey } = await imp("src/trends/settings.ts");
  const { setUserStockKeys, resolveUserStockKeys, resolveUserAnthropicKey } =
    await imp("src/auth/user-settings.ts");
  const { stockStatus } = await imp("src/media/stock.ts");

  await initDb();
  await ensureAuthTables();
  await ensureOwnerColumns();

  const A = await createUser({ email: "a@h2.dev", password: "password-a", displayName: "A" });
  const B = await createUser({ email: "b@h2.dev", password: "password-b", displayName: "B" });
  record("create users A + B", A.id !== B.id);

  // A sets a fake Anthropic key (encrypted at rest) + a fake Pexels key.
  await setUserAnthropicKeyEnc(A.id, encryptSecret(FAKE_A_KEY));
  await runWithUser(A.id, () => setUserStockKeys({ pexelsKey: FAKE_A_PEXELS }));

  // Encrypted-at-rest: the stored column is ciphertext, not plaintext.
  const aRow = await getUserById(A.id);
  record(
    "Anthropic key encrypted at rest (ciphertext != plaintext)",
    aRow.anthropicKeyEnc && !aRow.anthropicKeyEnc.includes(FAKE_A_KEY),
    aRow.anthropicKeyEnc?.slice(0, 16) + "…",
  );

  // (chat) A resolves configured with A's key; B → NOT_CONFIGURED.
  const aSettings = await runWithUser(A.id, () => effectiveChatSettings());
  const bSettings = await runWithUser(B.id, () => effectiveChatSettings());
  record("A effectiveChatSettings.apiKey === A's key", anthropicKey(aSettings) === FAKE_A_KEY);
  record("B effectiveChatSettings.apiKey is empty (no key)", !anthropicKey(bSettings));
  record("A resolves a specific key, NOT B's", anthropicKey(aSettings) !== FAKE_B_KEY);

  const aConfigured = await runWithUser(A.id, () => isConfigured());
  const bConfigured = await runWithUser(B.id, () => isConfigured());
  record("A isConfigured() → true", aConfigured === true);
  record("B isConfigured() → false (NOT_CONFIGURED)", bConfigured === false);

  // resolveModel: A builds a client; B throws NotConfiguredError.
  let aModelOk = false;
  await runWithUser(A.id, async () => {
    const m = await resolveModel();
    aModelOk = m.provider === "anthropic" && Boolean(m.client);
  });
  record("A resolveModel() → anthropic client", aModelOk);

  let bThrew = null;
  await runWithUser(B.id, async () => {
    try {
      await resolveModel();
    } catch (e) {
      bThrew = e;
    }
  });
  record("B resolveModel() throws NOT_CONFIGURED", bThrew instanceof NotConfiguredError);

  // (farm mining) scoreCandidates() resolves the SAME key. It calls resolveModel
  // internally; assert via resolveModel above (the farm path). Additionally
  // assert the exact key the mining/article turn would use is A's.
  const aResolvedKey = await runWithUser(A.id, () => resolveUserAnthropicKey());
  const bResolvedKey = await runWithUser(B.id, () => resolveUserAnthropicKey());
  record("farm/article/scout key for A === A's key", aResolvedKey === FAKE_A_KEY);
  record("farm/article/scout key for B === undefined", bResolvedKey === undefined);

  // (trend scout) resolveApiKey / hasApiKey are per-user.
  const aScoutKey = await runWithUser(A.id, () => resolveApiKey());
  const bScoutHas = await runWithUser(B.id, () => hasApiKey());
  record("scout resolveApiKey(A) === A's key", aScoutKey === FAKE_A_KEY);
  record("scout hasApiKey(B) === false", bScoutHas === false);

  // (stock) A has a pexels key; B does not. Keys encrypted at rest.
  const aStock = await runWithUser(A.id, () => resolveUserStockKeys());
  const bStock = await runWithUser(B.id, () => resolveUserStockKeys());
  record("stock pexels key for A === A's key", aStock.pexels === FAKE_A_PEXELS);
  record("stock key for B is empty", !bStock.pexels && !bStock.freesound);
  const aBlobRow = await getUserById(A.id);
  record(
    "stock key encrypted at rest (ciphertext != plaintext)",
    aBlobRow.settingsJson.includes("pexelsKeyEnc") &&
      !aBlobRow.settingsJson.includes(FAKE_A_PEXELS),
  );
  const aStatus = await runWithUser(A.id, () => stockStatus());
  const bStatus = await runWithUser(B.id, () => stockStatus());
  record("stockStatus(A).pexels === true", aStatus.pexels === true);
  record("stockStatus(B).pexels === false", bStatus.pexels === false);

  // B setting a key does NOT change A's (isolation of the mutation).
  await setUserAnthropicKeyEnc(B.id, encryptSecret(FAKE_B_KEY));
  const aAfter = await runWithUser(A.id, () => resolveUserAnthropicKey());
  const bAfter = await runWithUser(B.id, () => resolveUserAnthropicKey());
  record("after B sets a key, A's key is unchanged", aAfter === FAKE_A_KEY);
  record("after B sets a key, B resolves B's key", bAfter === FAKE_B_KEY);

  // Shared-fallback gate: with no per-user key + LYRA_SHARED_AI unset + env set,
  // a keyless user stays NOT_CONFIGURED (env must NOT leak in cloud).
  process.env.ANTHROPIC_API_KEY = "sk-ant-SHARED-ENV-should-not-leak";
  const C = await createUser({ email: "c@h2.dev", password: "password-c", displayName: "C" });
  const cNoShare = await runWithUser(C.id, () => resolveUserAnthropicKey());
  record("keyless user + shared OFF → env NOT used (undefined)", cNoShare === undefined);
  process.env.LYRA_SHARED_AI = "1";
  const cShare = await runWithUser(C.id, () => resolveUserAnthropicKey());
  record("keyless user + LYRA_SHARED_AI=1 → env fallback used", cShare === "sk-ant-SHARED-ENV-should-not-leak");
  delete process.env.LYRA_SHARED_AI;
  delete process.env.ANTHROPIC_API_KEY;

  // Cleanup best-effort (the libsql WAL file may still be locked on Windows).
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  // Reset env so it doesn't leak into the spawned engines in Part B.
  delete process.env.LYRA_CLOUD;
  delete process.env.DATA_KEY;
  delete process.env.LYRA_DATA_DIR;
}

/* ============================ PART B: http / boot ========================= */

function startEngine(port, env) {
  const dataDir = mkdtempSync(resolve(tmpdir(), `lyra-h2b-${port}-`));
  const child = spawn(process.execPath, [TSX_CLI, ENGINE_ENTRY], {
    cwd: ENGINE_DIR,
    env: { ...process.env, PORT: String(port), LYRA_DATA_DIR: dataDir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  child.stdout.on("data", (d) => (stdout += String(d)));
  child.stderr.on("data", (d) => (stderr += String(d)));
  return { child, dataDir, get stderr() { return stderr; }, get stdout() { return stdout; } };
}
function stopEngine(engine) {
  try { engine.child.kill("SIGKILL"); } catch { /* ignore */ }
  try { rmSync(engine.dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
async function waitForHealth(base, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { const r = await fetch(`${base}/health`); if (r.ok) return true; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}
function makeClient(base) {
  let cookie = "";
  return {
    async req(path, { method = "GET", body, headers = {}, raw = false } = {}) {
      const h = { ...headers };
      if (cookie) h["cookie"] = cookie;
      if (body && !h["content-type"]) h["content-type"] = "application/json";
      const res = await fetch(`${base}${path}`, {
        method, headers: h, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
      });
      const setC = res.headers.get("set-cookie");
      if (setC) cookie = setC.split(";")[0];
      if (raw) return res;
      let json = null;
      try { json = await res.json(); } catch { json = null; }
      return { status: res.status, json };
    },
  };
}
async function mcpCall(base, token, toolName, args = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(`${base}/mcp`, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  const payload = dataLine ? dataLine.slice(5).trim() : text;
  let json = null;
  try { json = JSON.parse(payload); } catch { /* not json */ }
  return { status: res.status, json, text };
}

async function httpTest() {
  console.log("\n=== PART B: HTTP MCP-token + masking (LYRA_CLOUD=1, :3452) ===");
  const base = "http://localhost:3452";
  const ADMIN = "h2-admin";
  const engine = startEngine(3452, {
    LYRA_CLOUD: "1", LYRA_ADMIN_TOKEN: ADMIN, SESSION_SECRET: "h2-secret", DATA_KEY: "h2-http-datakey",
  });
  try {
    if (!(await waitForHealth(base))) { record("engine boots (cloud http)", false, "no health"); return; }
    record("engine boots (cloud http)", true);

    const inv = await fetch(`${base}/api/auth/admin/invite`, {
      method: "POST", headers: { "content-type": "application/json", "x-admin-token": ADMIN },
      body: JSON.stringify({ uses: 2 }),
    }).then((r) => r.json());
    const inviteCode = inv.invite.code;

    const A = makeClient(base);
    const B = makeClient(base);
    await A.req("/api/auth/signup", { method: "POST", body: { email: "a@h.dev", password: "password-a", inviteCode, name: "A" } });
    await B.req("/api/auth/signup", { method: "POST", body: { email: "b@h.dev", password: "password-b", inviteCode, name: "B" } });

    // A sets an Anthropic key over HTTP.
    await A.req("/api/auth/anthropic-key", { method: "POST", body: { key: FAKE_A_KEY } });

    // Masked GET: A's key masked, never equals plaintext.
    const aKeyGet = await A.req("/api/auth/anthropic-key");
    record("GET anthropic-key: hasAnthropicKey true", aKeyGet.json?.hasAnthropicKey === true);
    const masked = aKeyGet.json?.apiKeyMasked ?? "";
    record("GET anthropic-key: masked, never plaintext",
      masked.includes("••") && !JSON.stringify(aKeyGet.json).includes(FAKE_A_KEY), `masked=${masked}`);

    // chat settings GET also masks (per-user) and reports configured.
    const chatGet = await A.req("/api/settings/chat");
    record("GET settings/chat: configured=true for A",
      chatGet.json?.configured === true && chatGet.json?.hasApiKey === true);
    record("GET settings/chat: key masked, never plaintext",
      !JSON.stringify(chatGet.json).includes(FAKE_A_KEY));

    // B's chat settings: not configured, no key.
    const chatGetB = await B.req("/api/settings/chat");
    record("GET settings/chat (B): configured=false, no key",
      chatGetB.json?.configured === false && chatGetB.json?.hasApiKey === false);

    // A sets a pexels key over HTTP; masked in GET, never plaintext.
    await A.req("/api/settings/stock", { method: "POST", body: { pexelsKey: FAKE_A_PEXELS } });
    const stockGet = await A.req("/api/settings/stock");
    record("GET settings/stock (A): hasPexelsKey true, masked",
      stockGet.json?.hasPexelsKey === true &&
        (stockGet.json?.pexelsKeyMasked ?? "").includes("••") &&
        !JSON.stringify(stockGet.json).includes(FAKE_A_PEXELS));
    const stockGetB = await B.req("/api/settings/stock");
    record("GET settings/stock (B): no pexels key", stockGetB.json?.hasPexelsKey === false);

    // MCP token get + rotate.
    const t1 = (await A.req("/api/auth/mcp-token")).json;
    record("GET mcp-token returns token + url", Boolean(t1?.token) && Boolean(t1?.mcpUrl));
    const oldToken = t1.token;

    // Old token works on /mcp.
    const mcpOld = await mcpCall(base, oldToken, "listProjects", {});
    record("MCP /mcp with token works (200)", mcpOld.status === 200 && mcpOld.json?.result != null);

    // Rotate → new token.
    const rot = (await A.req("/api/auth/mcp-token/rotate", { method: "POST", body: {} })).json;
    const newToken = rot?.token;
    record("rotate returns a NEW token", Boolean(newToken) && newToken !== oldToken);

    // Old token now rejected on /mcp (401), new token works.
    const mcpOldAfter = await mcpCall(base, oldToken, "listProjects", {});
    record("old MCP token → 401 after rotate", mcpOldAfter.status === 401, `status ${mcpOldAfter.status}`);
    const mcpNew = await mcpCall(base, newToken, "listProjects", {});
    record("new MCP token works (200)", mcpNew.status === 200 && mcpNew.json?.result != null);

    // B setting a key does not change A's masked GET.
    await B.req("/api/auth/anthropic-key", { method: "POST", body: { key: FAKE_B_KEY } });
    const aKeyGet2 = await A.req("/api/auth/anthropic-key");
    record("A's key unchanged after B sets one",
      aKeyGet2.json?.hasAnthropicKey === true && !JSON.stringify(aKeyGet2.json).includes(FAKE_B_KEY));
  } finally {
    stopEngine(engine);
  }
}

async function dataKeyBootTest() {
  console.log("\n=== PART B2: DATA_KEY-missing fail-fast (LYRA_CLOUD=1, no DATA_KEY) ===");
  const engine = startEngine(3455, { LYRA_CLOUD: "1", DATA_KEY: "" });
  try {
    // It must NOT become healthy (it should exit fast). Give it a short window.
    const healthy = await waitForHealth("http://localhost:3455", 6000);
    record("cloud boot WITHOUT DATA_KEY fails fast (never healthy)", !healthy);
    // Let any final stderr flush before reading the buffered output.
    await new Promise((r) => setTimeout(r, 500));
    const combined = engine.stderr + engine.stdout;
    record("boot error message mentions DATA_KEY", combined.includes("DATA_KEY"), combined ? "" : "no output captured");
  } finally {
    stopEngine(engine);
  }
}

async function localModeTest() {
  console.log("\n=== PART B3: LOCAL mode (LYRA_CLOUD unset, :3453) ===");
  const base = "http://localhost:3453";
  const engine = startEngine(3453, { LYRA_CLOUD: "", ANTHROPIC_API_KEY: "sk-ant-LOCAL-env-key" });
  try {
    if (!(await waitForHealth(base))) { record("local engine boots", false); return; }
    record("local engine boots (no DATA_KEY needed)", true);
    const L = makeClient(base);
    // No login. Chat settings report configured because the env key applies.
    const chat = await L.req("/api/settings/chat");
    record("local: /settings/chat configured via env key",
      chat.json?.configured === true && chat.json?.hasEnvKey === true);
    // mcp-token: local mode needs none.
    const tok = await L.req("/api/auth/mcp-token");
    record("local: mcp-token says cloud=false, token=null",
      tok.json?.cloud === false && tok.json?.token === null);
    // /me works without login.
    const me = await L.req("/api/auth/me");
    record("local: /me works (cloud=false)", me.json?.cloud === false);
  } finally {
    stopEngine(engine);
  }
}

/* ---------------------------------- main ---------------------------------- */

async function main() {
  await inProcess();
  await httpTest();
  await dataKeyBootTest();
  await localModeTest();

  console.log("\n================ H2 TEST SUMMARY ================");
  const pad = Math.max(...results.map((r) => r.name.length));
  for (const r of results) {
    console.log(`${(r.ok ? "PASS" : "FAIL").padEnd(4)}  ${r.name.padEnd(pad)}  ${r.detail}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log("=================================================");
  console.log(`${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length) {
    console.log(`FAILED: ${failed.map((f) => f.name).join(", ")}`);
    process.exit(1);
  }
  console.log("ALL H2 CHECKS PASSED ✓");
}

main().catch((err) => {
  console.error("H2 test harness error:", err);
  process.exit(1);
});
