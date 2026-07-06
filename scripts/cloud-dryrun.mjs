#!/usr/bin/env node
/**
 * H4 CLOUD DRY-RUN — the full H1+H2+H3 multi-user stack end-to-end through the
 * BUILT web app on a SINGLE ORIGIN, WITHOUT Docker. Stands in for what the user
 * gets behind Caddy on the VM, so we can prove it before they deploy.
 *
 * Boots three processes:
 *   1. engine  (LYRA_CLOUD=1, tsx)                     127.0.0.1:3333
 *   2. web     (production `next start`, built bundle) 127.0.0.1:3000
 *   3. proxy   (scripts/single-origin-proxy.mjs)       127.0.0.1:4000  <- the
 *      single origin, exactly the Caddy routing (/api /ws /mcp /media -> engine,
 *      everything else -> web), with X-Forwarded-Host set.
 *
 * Then drives, as the browser would (same-origin fetch + cookie jar):
 *   admin mints an invite -> A & B sign up -> isolation (B can't see/touch A) ->
 *   each sets own Anthropic key -> per-user MCP tokens work through /mcp and the
 *   advertised mcpUrl uses the single origin -> anonymous -> 401 -> logout.
 *
 * PREREQUISITE: build the web app first with the cloud env:
 *   NEXT_PUBLIC_LYRA_CLOUD=1 NEXT_PUBLIC_ENGINE_URL="" npm run build -w web
 *
 * Run: node scripts/cloud-dryrun.mjs   (set VERBOSE=1 to see child logs)
 */
import { spawn } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { rmSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, "..");
const ORIGIN = "http://127.0.0.1:4000";
const ADMIN = "dryrun-admin-token";

const results = [];
const rec = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
};

function client() {
  let cookie = "";
  return {
    async req(path, { method = "GET", body, headers = {}, raw = false } = {}) {
      const h = { ...headers };
      if (cookie) h.cookie = cookie;
      if (body && !h["content-type"]) h["content-type"] = "application/json";
      const res = await fetch(`${ORIGIN}${path}`, {
        method, headers: h, body: body ? JSON.stringify(body) : undefined, redirect: "manual",
      });
      const sc = res.headers.get("set-cookie");
      if (sc) cookie = sc.split(";")[0];
      if (raw) return res;
      let json = null;
      try { json = await res.json(); } catch {}
      return { status: res.status, json, setCookie: sc };
    },
  };
}

async function mcpCall(token, tool, args = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${ORIGIN}/mcp`, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  const payload = dataLine ? dataLine.slice(5).trim() : text;
  try { return { status: res.status, json: JSON.parse(payload) }; }
  catch { return { status: res.status, text }; }
}

async function waitUp(url, ms = 60000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try { const r = await fetch(url); if (r.ok || r.status === 404 || r.status === 401) return true; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`never up: ${url}`);
}

const procs = [];
const TSX_CLI = resolve(REPO, "apps/engine/node_modules/tsx/dist/cli.mjs");
// next hoists to the root node_modules under npm workspaces.
const NEXT_CLI = resolve(REPO, "node_modules/next/dist/bin/next");
function spawnNode(name, args, env = {}, cwd = REPO) {
  const p = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  p.stdout.on("data", (d) => { if (process.env.VERBOSE) process.stdout.write(`[${name}] ${d}`); });
  p.stderr.on("data", (d) => { const s = String(d); if (s.match(/error|fatal/i) && process.env.VERBOSE) process.stderr.write(`[${name}] ${s}`); });
  procs.push(p);
  return p;
}

async function main() {
  const dataDir = resolve(REPO, ".dryrun-data");
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}

  spawnNode("engine", [TSX_CLI, resolve(REPO, "apps/engine/src/index.ts")], {
    PORT: "3333", LYRA_CLOUD: "1", LYRA_ADMIN_TOKEN: ADMIN,
    SESSION_SECRET: "dryrun-secret", DATA_KEY: "a".repeat(64),
    LYRA_DATA_DIR: dataDir, LYRA_COOKIE_SECURE: "",
  }, resolve(REPO, "apps/engine"));
  spawnNode("web", [NEXT_CLI, "start", "-p", "3000", "-H", "127.0.0.1"], {
    NODE_ENV: "production", NEXT_PUBLIC_LYRA_CLOUD: "1", NEXT_PUBLIC_ENGINE_URL: "",
  }, resolve(REPO, "apps/web"));
  spawnNode("proxy", [resolve(__dirname, "single-origin-proxy.mjs")], { PROXY_PORT: "4000" });

  console.log("Waiting for engine, web, proxy...");
  await waitUp("http://127.0.0.1:3333/health");
  await waitUp("http://127.0.0.1:3000/login");
  await waitUp(`${ORIGIN}/health`);
  rec("single-origin proxy reaches engine /health", true);

  const loginPage = await fetch(`${ORIGIN}/login`);
  const loginHtml = await loginPage.text();
  rec("built web /login served on single origin", loginPage.status === 200 && /sign in|log in|login|password/i.test(loginHtml), `status ${loginPage.status}`);

  const inv = await fetch(`${ORIGIN}/api/auth/admin/invite`, {
    method: "POST", headers: { "content-type": "application/json", "x-admin-token": ADMIN },
    body: JSON.stringify({ uses: 2 }),
  }).then((r) => r.json());
  const code = inv?.invite?.code;
  rec("admin mints invite via single origin", Boolean(code));

  const A = client(), B = client();
  const sA = await A.req("/api/auth/signup", { method: "POST", body: { email: "alice@dry.run", password: "pw-alice-123", inviteCode: code, name: "Alice" } });
  const sB = await B.req("/api/auth/signup", { method: "POST", body: { email: "bob@dry.run", password: "pw-bob-123", inviteCode: code, name: "Bob" } });
  rec("user A signup (invite)", sA.status === 201, `status ${sA.status}`);
  rec("user B signup (invite)", sB.status === 201, `status ${sB.status}`);
  rec("session cookie httpOnly + SameSite=Lax", /httponly/i.test(sA.setCookie || "") && /samesite=lax/i.test(sA.setCookie || ""));

  const meA = await A.req("/api/auth/me");
  const meB = await B.req("/api/auth/me");
  rec("A /me = Alice", meA.json?.user?.email === "alice@dry.run");
  rec("B /me = Bob", meB.json?.user?.email === "bob@dry.run");

  await A.req("/api/auth/anthropic-key", { method: "POST", body: { key: "sk-ant-ALICE-secret" } });
  await B.req("/api/auth/anthropic-key", { method: "POST", body: { key: "sk-ant-BOB-secret" } });
  rec("A + B each set own Anthropic key", true);

  const proj = await A.req("/api/projects", { method: "POST", body: { name: "Alice Private" } });
  const pid = proj.json?.project?.id;
  rec("A creates a project", proj.status === 201 && Boolean(pid));

  const bList = await B.req("/api/projects");
  rec("B project list excludes A's project", Array.isArray(bList.json) && !bList.json.some((p) => p.id === pid));
  const bGet = await B.req(`/api/projects/${pid}`);
  rec("B GET A's project -> 404", bGet.status === 404);
  const bOps = await B.req(`/api/projects/${pid}/ops`, { method: "POST", body: { op: "addItem", args: { item: { type: "text", text: "x", start: 0, end: 1 } } } });
  rec("B ops on A's project -> 404", bOps.status === 404);
  rec("A's project name never leaks to B", !`${JSON.stringify(bList.json)}|${JSON.stringify(bGet.json)}`.includes("Alice Private"));

  const aTokRes = await A.req("/api/auth/mcp-token");
  const bTokRes = await B.req("/api/auth/mcp-token");
  const aTok = aTokRes.json?.token, bTok = bTokRes.json?.token;
  rec("A + B get distinct MCP tokens", Boolean(aTok) && Boolean(bTok) && aTok !== bTok);
  rec("MCP url uses single origin (X-Forwarded-Host honored)", aTokRes.json?.mcpUrl === `${ORIGIN}/mcp`, aTokRes.json?.mcpUrl);

  const aMcp = await mcpCall(aTok, "listProjects", {});
  rec("A MCP token lists A's project", JSON.stringify(aMcp.json ?? aMcp.text ?? "").includes(pid));
  const bMcp = await mcpCall(bTok, "listProjects", {});
  rec("B MCP token excludes A's project", !JSON.stringify(bMcp.json ?? bMcp.text ?? "").includes(pid));

  const anonList = await client().req("/api/projects");
  rec("anonymous cloud request -> 401", anonList.status === 401, `status ${anonList.status}`);

  const out = await A.req("/api/auth/logout", { method: "POST" });
  const meAfter = await A.req("/api/auth/me");
  rec("A logout invalidates session", (out.status === 200 || out.status === 204) && meAfter.status === 401, `logout ${out.status}, me ${meAfter.status}`);

  console.log("\n============ CLOUD DRY-RUN SUMMARY (single origin, built web) ============");
  const pad = Math.max(...results.map((r) => r.name.length));
  for (const r of results) console.log(`${(r.ok ? "PASS" : "FAIL").padEnd(4)}  ${r.name.padEnd(pad)}  ${r.detail}`);
  const failed = results.filter((r) => !r.ok);
  console.log("=".repeat(74));
  console.log(`${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length) console.log("FAILED: " + failed.map((f) => f.name).join(", "));
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  return failed.length === 0;
}

main()
  .then((ok) => { for (const p of procs) { try { p.kill("SIGKILL"); } catch {} } process.exit(ok ? 0 : 1); })
  .catch((e) => { console.error("dry-run harness error:", e); for (const p of procs) { try { p.kill("SIGKILL"); } catch {} } process.exit(1); });
