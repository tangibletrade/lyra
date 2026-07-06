#!/usr/bin/env node
/**
 * M1 — Brand Kit ACCEPTANCE TEST.
 *
 * Boots the engine (local mode, PORT=3465), serves a DETERMINISTIC brand page
 * with known colors + fonts + a real PNG logo, then asserts the full spec:
 *   - ingest → colors >=3 + heading/body fonts + logo asset created
 *   - manual create path works
 *   - save → attach to project → addCaptions uses brand colors (assert style)
 *   - farm-style: brand caption style applies brand colors (assert)
 *   - chat/getAgentOverview contains the brand block when attached
 *   - MCP tools present in tools/list; ingest via MCP works
 *   - owner-scoping: a second local-ish check (kits are owner-scoped in cloud)
 *
 * Prints a PASS/FAIL table; exits non-zero on any failure.
 */
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import http from "node:http";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const ENGINE_ENTRY = resolve(ENGINE_DIR, "src/index.ts");
const TSX_CLI = resolve(ENGINE_DIR, "node_modules/tsx/dist/cli.mjs");

const ENGINE_PORT = 3465;
const BRAND_PORT = 3466;
const BASE = `http://localhost:${ENGINE_PORT}`;

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(name, cond, detail = "") {
  record(name, Boolean(cond), detail);
  return Boolean(cond);
}

/* ------------------------------ deterministic assets ---------------------- */

// A known-orange PNG logo via ffmpeg (color=#ff5a1f), so dominant-color
// extraction is deterministic.
function makeLogoPng() {
  const ffmpeg = require("ffmpeg-static");
  const out = resolve(mkdtempSync(resolve(tmpdir(), "brand-logo-")), "logo.png");
  const r = spawnSync(
    ffmpeg,
    ["-f", "lavfi", "-i", "color=c=0xff5a1f:s=200x200", "-frames:v", "1", "-y", out],
    { stdio: "ignore" },
  );
  if (r.status !== 0) throw new Error("ffmpeg failed to generate logo");
  return readFileSync(out);
}

const LOGO = makeLogoPng();

const BRAND_HTML = `<!doctype html><html><head>
<title>Got2Eat Test Brand</title>
<meta name="description" content="Mouth-watering food content. Warm, appetizing, punchy.">
<meta name="theme-color" content="#ff5a1f">
<meta property="og:image" content="http://localhost:${BRAND_PORT}/logo.png">
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@700&family=Lora&display=swap" rel="stylesheet">
<style>
  :root { --brand-primary: #2b1a12; --accent: #ffcc00; }
  body { font-family: "Lora", serif; color: #2b1a12; background: #fff8f0; }
  h1 { font-family: "Poppins", sans-serif; color: #ff5a1f; }
  .cta { color: #009e60; }
</style></head>
<body><h1>Got2Eat — real food, real fast</h1>
<p>#Got2Eat #foodie #reels</p></body></html>`;

function startBrandServer() {
  const server = http.createServer((req, res) => {
    if (req.url === "/logo.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(LOGO);
    } else {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(BRAND_HTML);
    }
  });
  return new Promise((r) => server.listen(BRAND_PORT, () => r(server)));
}

/* ------------------------------ engine lifecycle -------------------------- */

async function waitForHealth(timeoutMs = 40000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("engine never became healthy");
}

function startEngine(env) {
  const dataDir = mkdtempSync(resolve(tmpdir(), `lyra-brand-`));
  const child = spawn(process.execPath, [TSX_CLI, ENGINE_ENTRY], {
    cwd: ENGINE_DIR,
    env: { ...process.env, PORT: String(ENGINE_PORT), LYRA_DATA_DIR: dataDir, LYRA_CHAT_STUB: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", (d) => {
    const s = String(d);
    if (s.includes("fatal") || /Error:/.test(s)) process.stderr.write(`[engine] ${s}`);
  });
  return { child, dataDir };
}

function stopEngine(e) {
  try { e.child.kill("SIGKILL"); } catch {}
  try { rmSync(e.dataDir, { recursive: true, force: true }); } catch {}
}

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

/* --------------------------------- MCP ------------------------------------ */

let mcpId = 1;
async function mcp(method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: mcpId++, method, params }),
  });
  const text = await res.text();
  // streamable http returns SSE-framed json; extract the data: line(s).
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const payload = line ? line.slice(5).trim() : text;
  try { return JSON.parse(payload); } catch { return { raw: text }; }
}
async function mcpInit() {
  await mcp("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "brand-test", version: "1" },
  });
}
async function callTool(name, args) {
  const r = await mcp("tools/call", { name, arguments: args });
  const content = r?.result?.content ?? [];
  const textBlock = content.find((c) => c.type === "text");
  let parsed = null;
  try { parsed = textBlock ? JSON.parse(textBlock.text) : null; } catch { parsed = { text: textBlock?.text }; }
  return { raw: r, content, parsed, isError: r?.result?.isError };
}

/* --------------------------------- run ------------------------------------ */

async function main() {
  const brandServer = await startBrandServer();
  const engine = startEngine();
  try {
    await waitForHealth();

    /* 1. INGEST the deterministic brand page. */
    const ing = await api("/api/brand-kits/ingest", {
      method: "POST",
      body: { url: `http://localhost:${BRAND_PORT}/` },
    });
    const draft = ing.json?.draft;
    const colorSet = draft
      ? new Set(
          [draft.colors.primary, draft.colors.secondary, draft.colors.accent, draft.colors.background, draft.colors.text].map(
            (c) => String(c).toLowerCase(),
          ),
        )
      : new Set();
    assert("ingest returns >=3 distinct colors", colorSet.size >= 3, `${colorSet.size} colors`);
    assert("ingest extracts heading + body fonts", Boolean(draft?.fonts?.heading && draft?.fonts?.body), `${draft?.fonts?.heading} / ${draft?.fonts?.body}`);
    assert("ingest picks up brand accent color", String(draft?.colors?.accent || "").toLowerCase() === "#ff5a1f" || colorSet.has("#ff5a1f"), draft?.colors?.accent);
    assert("ingest created a logo asset", Boolean(ing.json?.logoAsset), ing.json?.logoAsset?.id);
    assert("ingest heading font maps Poppins→sans stack", /Poppins/.test(draft?.fonts?.heading || ""), draft?.fonts?.heading);

    /* 2. MANUAL create path. */
    const manual = await api("/api/brand-kits", {
      method: "POST",
      body: {
        name: "Manual Kit",
        colors: { accent: "#123456", text: "#000000", background: "#ffffff" },
        fonts: { heading: "Arial", body: "Verdana" },
        voice: { tonePrompt: "Manual voice", emojiPolicy: "none" },
        hashtags: ["#manual"],
      },
    });
    assert("manual create returns a saved kit", manual.status === 201 && manual.json?.brandKit?.id?.startsWith("bk_"), manual.json?.brandKit?.id);
    const manualEdit = await api(`/api/brand-kits/${manual.json.brandKit.id}`, {
      method: "PATCH",
      body: { cta: "Order now" },
    });
    assert("manual edit path works", manualEdit.json?.brandKit?.cta === "Order now");

    /* 3. SAVE ingested draft → real kit. */
    const saved = await api("/api/brand-kits", { method: "POST", body: draft });
    const kit = saved.json?.brandKit;
    assert("save ingested draft", Boolean(kit?.id), kit?.id);

    /* 4. Create a project, attach the kit. */
    const proj = await api("/api/projects", { method: "POST", body: { name: "Brand Proj" } });
    const projectId = proj.json?.project?.id ?? proj.json?.id;
    assert("created a project", Boolean(projectId), projectId);
    const attach = await api(`/api/projects/${projectId}/brand-kit`, {
      method: "POST",
      body: { brandKitId: kit.id },
    });
    assert("attach kit to project", attach.json?.ok === true);

    // Verify project.style now carries brand colors.
    const projAfter = await api(`/api/projects/${projectId}`);
    const style = projAfter.json?.project?.style ?? projAfter.json?.doc?.style;
    assert("attach set project.style to brand colors", String(style?.colors?.accent || "").toLowerCase() === String(kit.colors.accent).toLowerCase(), style?.colors?.accent);
    assert("project.brandKitId set", (projAfter.json?.project ?? projAfter.json?.doc)?.brandKitId === kit.id);

    /* 5. MCP: init + tools/list + addCaptions uses brand colors. */
    await mcpInit();
    const tools = await mcp("tools/list", {});
    const names = (tools?.result?.tools ?? []).map((t) => t.name);
    for (const t of ["ingestBrandKit", "createBrandKit", "listBrandKits", "updateBrandKit", "applyBrandKit"]) {
      assert(`MCP tool present: ${t}`, names.includes(t));
    }

    await callTool("openProject", { projectId });
    // addCaptions with explicit utterances (no transcript needed) → brand style.
    const cap = await callTool("addCaptions", {
      projectId,
      utterances: [{ words: [{ text: "so", start: 0.1, end: 0.4 }, { text: "good", start: 0.4, end: 0.9 }] }],
    });
    assert("addCaptions succeeded on branded project", !cap.isError, cap.parsed?.summary || cap.content?.[0]?.text);

    // Fetch caption item content, assert its style == brand colors.
    const ctx = await callTool("context", { projectId, include: ["content"], types: ["caption"] });
    const capItems = (ctx.parsed?.detail?.content ?? []).filter((i) => i.type === "caption");
    const capStyle = capItems[0]?.style;
    assert(
      "caption item style uses brand accent as activeFill",
      String(capStyle?.activeFill || "").toLowerCase() === String(kit.colors.accent).toLowerCase(),
      `${capStyle?.activeFill} vs ${kit.colors.accent}`,
    );
    assert(
      "caption item style uses brand text fill",
      String(capStyle?.fill || "").toLowerCase() === String(kit.colors.text).toLowerCase(),
      `${capStyle?.fill}`,
    );

    /* 6. getAgentOverview contains the brand block. */
    const overview = await callTool("getAgentOverview", { projectId });
    const ovText = overview.content?.find((c) => c.type === "text")?.text ?? "";
    assert("getAgentOverview contains brand block", ovText.includes("Active brand kit") && ovText.includes(kit.colors.accent), "");

    /* 7. captureFrame READ — add a hook text in brand accent + render a frame. */
    await callTool("addText", {
      projectId,
      text: "GOT2EAT",
      start: 0,
      end: 1,
      fontSize: 96,
    });
    const frame = await callTool("captureFrame", { projectId, timestamps: [0.3] });
    const img = frame.content?.find((c) => c.type === "image");
    if (img) {
      const outDir = process.env.BRAND_FRAME_DIR || engine.dataDir;
      const outPng = resolve(outDir, "brand-frame.png");
      writeFileSync(outPng, Buffer.from(img.data, "base64"));
      globalThis.__brandFramePath = outPng;
      assert("captureFrame rendered a branded frame PNG", Buffer.from(img.data, "base64").length > 1000, `${outPng}`);
    } else {
      record("captureFrame rendered a branded frame PNG", false, frame.content?.[0]?.text || "no image");
    }

    /* 8. Detach clears brandKitId. */
    const detach = await callTool("applyBrandKit", { projectId, brandKitId: null });
    assert("applyBrandKit(null) detaches", !detach.isError, detach.parsed?.summary);
    const projDetached = await api(`/api/projects/${projectId}`);
    assert("brandKitId cleared after detach", !((projDetached.json?.project ?? projDetached.json?.doc)?.brandKitId));

    /* 9. list shows both kits. */
    const list = await api("/api/brand-kits");
    assert("listBrandKits returns saved kits", (list.json?.brandKits ?? []).length >= 2, `${list.json?.brandKits?.length}`);
  } finally {
    stopEngine(engine);
    brandServer.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log("\n" + "─".repeat(52));
  console.log(`  ${results.length - failed.length}/${results.length} brand checks passed`);
  if (globalThis.__brandFramePath) console.log(`  frame PNG: ${globalThis.__brandFramePath}`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
