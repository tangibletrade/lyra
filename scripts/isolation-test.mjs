#!/usr/bin/env node
/**
 * Wave H1 — the multi-tenancy ISOLATION ACCEPTANCE TEST.
 *
 * Boots the engine twice:
 *   1. PORT=3450 with LYRA_CLOUD=1 — creates users A + B via an invite, has A
 *      make a project + upload a real ffmpeg-generated mp4, then asserts B can
 *      do NONE of: list it, GET it, POST ops to it, read its /media, export it,
 *      see it via MCP with B's token. Then asserts A CAN do all of these.
 *   2. PORT=3451 with LYRA_CLOUD unset — asserts the local single-user flow
 *      (no login) still works: create + list + ops.
 *
 * Prints a PASS/FAIL table and exits non-zero on any failure.
 *
 * Run: node scripts/isolation-test.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const ENGINE_ENTRY = resolve(ENGINE_DIR, "src/index.ts");
// Invoke tsx via its JS entry with the current node — reliable on Windows
// (the .bin shim is a shell script, not directly spawnable).
const TSX_CLI = resolve(ENGINE_DIR, "node_modules/tsx/dist/cli.mjs");

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  const tag = ok ? "PASS" : "FAIL";
  console.log(`  [${tag}] ${name}${detail ? ` — ${detail}` : ""}`);
}

/* ------------------------------ tiny http client -------------------------- */

// A fetch wrapper that carries a cookie jar (per "user").
function makeClient(base) {
  let cookie = "";
  return {
    base,
    async req(path, { method = "GET", body, headers = {}, raw = false } = {}) {
      const h = { ...headers };
      if (cookie) h["cookie"] = cookie;
      if (body && !(body instanceof FormData) && !h["content-type"]) {
        h["content-type"] = "application/json";
      }
      const res = await fetch(`${base}${path}`, {
        method,
        headers: h,
        body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
        redirect: "manual",
      });
      const setC = res.headers.get("set-cookie");
      if (setC) cookie = setC.split(";")[0];
      if (raw) return res;
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      return { status: res.status, json };
    },
    get cookie() {
      return cookie;
    },
  };
}

/* ------------------------------ engine lifecycle -------------------------- */

async function waitForHealth(base, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`engine at ${base} never became healthy`);
}

function startEngine(port, env) {
  const dataDir = mkdtempSync(resolve(tmpdir(), `lyra-iso-${port}-`));
  const child = spawn(process.execPath, [TSX_CLI, ENGINE_ENTRY], {
    cwd: ENGINE_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      LYRA_DATA_DIR: dataDir,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", (d) => {
    const s = String(d);
    if (s.includes("fatal") || s.includes("Error:")) process.stderr.write(`[engine:${port}] ${s}`);
  });
  return { child, dataDir };
}

function stopEngine(engine) {
  try {
    engine.child.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  try {
    rmSync(engine.dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/* ------------------------------ test media -------------------------------- */

/** Generate a tiny real mp4 via ffmpeg-static (testsrc, 1s). Returns a Buffer. */
function makeTestMp4() {
  const ffmpeg = require("ffmpeg-static");
  const out = resolve(mkdtempSync(resolve(tmpdir(), "lyra-mp4-")), "testsrc.mp4");
  const r = spawnSync(
    ffmpeg,
    [
      "-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=15",
      "-pix_fmt", "yuv420p", "-y", out,
    ],
    { stdio: "ignore" },
  );
  if (r.status !== 0) throw new Error("ffmpeg failed to generate test mp4");
  return require("node:fs").readFileSync(out);
}

/* ------------------------------ MCP over HTTP ----------------------------- */

/** Minimal MCP JSON-RPC call over streamable-HTTP with a Bearer token. */
async function mcpCall(base, token, toolName, args = {}) {
  // initialize (stateless server, so we can call tools directly in one request
  // batch is not supported; do initialize then tools/call in sequence — the
  // stateless server accepts tools/call without a session id).
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const text = await res.text();
  // Response may be SSE (event: message\ndata: {...}) or plain JSON.
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  const payload = dataLine ? dataLine.slice(5).trim() : text;
  try {
    return { status: res.status, json: JSON.parse(payload) };
  } catch {
    return { status: res.status, json: null, text };
  }
}

/* ================================ CLOUD TEST ============================== */

async function cloudTest() {
  console.log("\n=== CLOUD MODE (LYRA_CLOUD=1, port 3450) ===");
  const base = "http://localhost:3450";
  const ADMIN = "test-admin-token";
  const engine = startEngine(3450, {
    LYRA_CLOUD: "1",
    LYRA_ADMIN_TOKEN: ADMIN,
    SESSION_SECRET: "iso-test-secret",
    DATA_KEY: "iso-test-datakey",
  });
  try {
    await waitForHealth(base);

    // Mint an invite (2 uses) via admin.
    const inv = await fetch(`${base}/api/auth/admin/invite`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-token": ADMIN },
      body: JSON.stringify({ uses: 2 }),
    }).then((r) => r.json());
    const inviteCode = inv.invite.code;
    record("admin can mint invite code", Boolean(inviteCode));

    // Signup A + B (each gets a session cookie).
    const A = makeClient(base);
    const B = makeClient(base);
    const sA = await A.req("/api/auth/signup", {
      method: "POST",
      body: { email: "a@test.dev", password: "password-a", inviteCode, name: "Alice" },
    });
    const sB = await B.req("/api/auth/signup", {
      method: "POST",
      body: { email: "b@test.dev", password: "password-b", inviteCode, name: "Bob" },
    });
    record("user A signup", sA.status === 201, `status ${sA.status}`);
    record("user B signup", sB.status === 201, `status ${sB.status}`);

    // /me returns each own identity.
    const meA = await A.req("/api/auth/me");
    const meB = await B.req("/api/auth/me");
    record("A /me is Alice", meA.json?.user?.email === "a@test.dev");
    record("B /me is Bob", meB.json?.user?.email === "b@test.dev");
    const aUserId = meA.json?.user?.id;

    // A's MCP token + B's MCP token.
    const aTok = (await A.req("/api/auth/mcp-token")).json?.token;
    const bTok = (await B.req("/api/auth/mcp-token")).json?.token;
    record("A has an MCP token", Boolean(aTok));
    record("B has an MCP token", Boolean(bTok) && bTok !== aTok);

    // A sets an Anthropic key (secret that must never leak to B).
    await A.req("/api/auth/anthropic-key", {
      method: "POST",
      body: { key: "sk-ant-SECRET-A-KEY-do-not-leak" },
    });

    // A creates a project.
    const createRes = await A.req("/api/projects", { method: "POST", body: { name: "Alice Secret" } });
    const projId = createRes.json?.project?.id;
    record("A creates a project", createRes.status === 201 && Boolean(projId));

    // A uploads a real mp4 asset.
    const mp4 = makeTestMp4();
    const fd = new FormData();
    fd.append("file", new Blob([mp4], { type: "video/mp4" }), "testsrc.mp4");
    const up = await A.req(`/api/projects/${projId}/assets`, { method: "POST", body: fd });
    const asset = Array.isArray(up.json) ? up.json[0] : null;
    record("A uploads a real mp4 asset", up.status === 200 && Boolean(asset?.id), `asset ${asset?.id}`);
    // The stored media path (used for the cross-user /media check).
    const mediaPath = asset?.originalUrl || `/media/${projId}/${asset?.id}/original.mp4`;

    // ---------------------- ISOLATION CHECKS (as B) ----------------------
    // (1) B GET /api/projects → does NOT include A's project.
    const bList = await B.req("/api/projects");
    const bSeesA = Array.isArray(bList.json) && bList.json.some((p) => p.id === projId);
    record("(1) B project list excludes A's project", bList.status === 200 && !bSeesA);

    // (2) B GET /api/projects/<A id> → 404.
    const bGet = await B.req(`/api/projects/${projId}`);
    record("(2) B GET A's project → 404", bGet.status === 404);

    // (3) B POST ops to A's project → 404.
    const bOps = await B.req(`/api/projects/${projId}/ops`, {
      method: "POST",
      body: { op: "addItem", args: { item: { type: "text", text: "hi", start: 0, end: 1 } } },
    });
    record("(3) B POST ops to A's project → 404", bOps.status === 404);

    // (4) B GET A's /media/... with the exact path → 404.
    const bMedia = await B.req(mediaPath, { raw: true });
    record("(4) B reads A's /media/<path> → 404", bMedia.status === 404, `status ${bMedia.status}`);

    // (5) B exports A's project → 404.
    const bExport = await B.req(`/api/projects/${projId}/export`, { method: "POST", body: {} });
    record("(5) B exports A's project → 404", bExport.status === 404);

    // (6) B MCP listProjects with B's token excludes A's project.
    const bMcp = await mcpCall(base, bTok, "listProjects", {});
    const bMcpText = JSON.stringify(bMcp.json ?? bMcp.text ?? "");
    record("(6) B MCP listProjects excludes A's project", !bMcpText.includes(projId), `saw ${bMcpText.length}b`);

    // (7) A's stored DATA never leaks in any B response. The sensitive items are
    //     A's private project data (its name, its asset id/filename) and A's
    //     Anthropic key. Note: the raw projId is B's OWN request handle and the
    //     404 bodies *deny* its existence ("not found"), which is correct — so it
    //     is not counted as a data leak here.
    const leakHay = [
      JSON.stringify(bList.json),
      JSON.stringify(bGet.json),
      JSON.stringify(bOps.json),
      JSON.stringify(bExport.json),
      bMcpText,
    ].join("|");
    const leaked =
      leakHay.includes("Alice Secret") || // A's private project name
      leakHay.includes(asset?.id ? `${asset.id}/` : " NEVER") || // asset media ref
      leakHay.includes("testsrc.mp4") || // A's uploaded filename
      leakHay.includes("sk-ant-SECRET-A-KEY-do-not-leak"); // A's key
    record("(7) A's data never leaks in B responses", !leaked);
    // And explicitly: A's project does NOT appear as a listed entry for B.
    record(
      "(7b) B's project-list body contains no A project object",
      !JSON.stringify(bList.json).includes("Alice Secret") && !bSeesA,
    );

    // Also: B fetching A's mcp-authed /me must never surface A's key, and A's
    // /me/settings never expose the raw key even to A.
    const aMe = await A.req("/api/auth/me");
    const aMeHasRawKey = JSON.stringify(aMe.json).includes("sk-ant-SECRET-A-KEY-do-not-leak");
    record("A's raw Anthropic key not in A's own /me", !aMeHasRawKey);

    // ---------------------- POSITIVE CHECKS (as A) -----------------------
    const aList = await A.req("/api/projects");
    record("A project list includes A's project", Array.isArray(aList.json) && aList.json.some((p) => p.id === projId));
    const aGet = await A.req(`/api/projects/${projId}`);
    record("A GET own project → 200", aGet.status === 200);
    const aOps = await A.req(`/api/projects/${projId}/ops`, {
      method: "POST",
      body: { op: "addItem", args: { item: { type: "text", text: "mine", start: 0, end: 1 } } },
    });
    record("A POST ops to own project → 200", aOps.status === 200, `status ${aOps.status}`);
    const aMedia = await A.req(mediaPath, { raw: true });
    record("A reads own /media → 200/206", aMedia.status === 200 || aMedia.status === 206, `status ${aMedia.status}`);
    const aMcp = await mcpCall(base, aTok, "listProjects", {});
    const aMcpText = JSON.stringify(aMcp.json ?? "");
    record("A MCP listProjects includes A's project", aMcpText.includes(projId));

    // Unauthenticated request in cloud mode → 401.
    const anon = makeClient(base);
    const anonList = await anon.req("/api/projects");
    record("anonymous cloud request → 401", anonList.status === 401, `status ${anonList.status}`);

    // A can export its own project (returns a jobId immediately). Kept LAST
    // because the render pipeline (Remotion bundler) is heavy — we only assert
    // the authorized enqueue succeeds, not that the render completes.
    const aExport = await A.req(`/api/projects/${projId}/export`, { method: "POST", body: {} });
    record("A exports own project → jobId", aExport.status === 200 && Boolean(aExport.json?.jobId));
  } finally {
    stopEngine(engine);
  }
}

/* ================================ LOCAL TEST ============================= */

async function localTest() {
  console.log("\n=== LOCAL MODE (LYRA_CLOUD unset, port 3451) ===");
  const base = "http://localhost:3451";
  const engine = startEngine(3451, { LYRA_CLOUD: "" });
  try {
    await waitForHealth(base);
    const L = makeClient(base);

    // No login needed. Create works.
    const create = await L.req("/api/projects", { method: "POST", body: { name: "Local Project" } });
    const projId = create.json?.project?.id;
    record("local: create project (no login)", create.status === 201 && Boolean(projId));

    // List works and includes it.
    const list = await L.req("/api/projects");
    record("local: list includes project", Array.isArray(list.json) && list.json.some((p) => p.id === projId));

    // Ops work.
    const ops = await L.req(`/api/projects/${projId}/ops`, {
      method: "POST",
      body: { op: "addItem", args: { item: { type: "text", text: "local", start: 0, end: 1 } } },
    });
    record("local: ops apply → 200", ops.status === 200, `status ${ops.status}`);

    // GET works.
    const get = await L.req(`/api/projects/${projId}`);
    record("local: GET project → 200", get.status === 200);

    // /me answers as the local user with no auth.
    const me = await L.req("/api/auth/me");
    record("local: /me works without login", me.status === 200 && me.json?.cloud === false);

    // MCP with no token works (local user).
    const mcp = await mcpCall(base, null, "listProjects", {});
    const mcpText = JSON.stringify(mcp.json ?? "");
    record("local: MCP listProjects (no token) sees project", mcpText.includes(projId));
  } finally {
    stopEngine(engine);
  }
}

/* ---------------------------------- main ---------------------------------- */

async function main() {
  await cloudTest();
  await localTest();

  console.log("\n================ ISOLATION TEST SUMMARY ================");
  const pad = Math.max(...results.map((r) => r.name.length));
  for (const r of results) {
    console.log(`${(r.ok ? "PASS" : "FAIL").padEnd(4)}  ${r.name.padEnd(pad)}  ${r.detail}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log("========================================================");
  console.log(`${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length) {
    console.log(`FAILED: ${failed.map((f) => f.name).join(", ")}`);
    process.exit(1);
  }
  console.log("ALL CHECKS PASSED ✓");
}

main().catch((err) => {
  console.error("Test harness error:", err);
  process.exit(1);
});
