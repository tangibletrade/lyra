#!/usr/bin/env node
/**
 * G1 acceptance harness — drives a live engine on PORT (default 3468).
 *
 * Verifies the generative-timeline framework end-to-end:
 *   1. keyless image gen (pollinations, or offline test-noise fallback) →
 *      job done, asset created with meta.generation recipe, PNG valid on disk.
 *   2. regenerate → NEW asset, same recipe, DIFFERENT seed, OLD asset kept.
 *   3. variations n=3 → 3 new assets.
 *   4. meta.generation survives the asset-json round-trip (GET /assets).
 *   5. replicate/openai without keys → clean NOT_CONFIGURED.
 *   6. MCP generateMedia + listGenProviders present in tools/list.
 *
 * Run: PORT=3468 node scripts/verify-g1.mjs   (engine must be up)
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const PORT = process.env.PORT || "3468";
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = process.env.LYRA_DATA_DIR
  ? resolve(process.env.LYRA_DATA_DIR)
  : resolve(process.cwd(), "data");

let passed = 0,
  failed = 0;
const notes = [];
function ok(name, extra = "") {
  passed++;
  console.log(`  PASS  ${name}${extra ? "  · " + extra : ""}`);
}
function bad(name, detail) {
  failed++;
  console.log(`  FAIL  ${name}\n        ${detail}`);
}

async function j(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function waitJob(jobId, timeoutMs = 45000) {
  const t0 = Date.now();
  for (;;) {
    const { data } = await j("GET", `/api/gen-jobs/${jobId}`);
    const job = data.job;
    if (job && (job.status === "done" || job.status === "error")) return job;
    if (Date.now() - t0 > timeoutMs) throw new Error(`job ${jobId} timed out`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

function imageKind(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "jpeg";
  if (buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "webp";
  return null;
}

async function main() {
  console.log(`\nG1 verify → ${BASE}\n`);

  // Health.
  const h = await j("GET", "/health");
  if (h.status !== 200) {
    bad("engine health", `status ${h.status}`);
    return finish();
  }

  // Fresh project.
  const proj = await j("POST", "/api/projects", { name: "G1 verify" });
  const projectId = proj.data?.project?.id;
  if (!projectId) return bad("create project", JSON.stringify(proj.data)), finish();
  ok("create project", projectId);

  /* 1. keyless image gen ---------------------------------------------------- */
  const gen = await j("POST", `/api/projects/${projectId}/generate`, {
    kind: "image",
    prompt: "a red apple on a wooden table",
  });
  const jobId = gen.data?.job?.id;
  if (!jobId) return bad("POST /generate", JSON.stringify(gen.data)), finish();
  const provider = gen.data.job.recipe.provider;
  ok("POST /generate → job", `${jobId} (provider ${provider})`);

  let job1;
  try {
    job1 = await waitJob(jobId);
  } catch (e) {
    return bad("gen job completes", e.message), finish();
  }
  if (job1.status !== "done")
    return bad("gen job status=done", `got ${job1.status}: ${job1.error}`), finish();
  const asset1 = job1.resultAssetId;
  ok("gen job done", `asset ${asset1}`);

  // Recipe on the asset (via GET /assets — asset-json round-trip).
  const assets1 = await j("GET", `/api/projects/${projectId}/assets`);
  const a1 = (assets1.data || []).find((a) => a.id === asset1);
  if (!a1) return bad("asset in list", "not found"), finish();
  const recipe1 = a1.generation;
  if (recipe1 && recipe1.prompt === "a red apple on a wooden table" && recipe1.provider)
    ok("meta.generation recipe survives asset-json", `seed ${recipe1.seed}`);
  else bad("meta.generation recipe", JSON.stringify(recipe1));

  // PNG valid on disk + readable.
  try {
    const rel = (a1.originalUrl || "").replace(/^\/media\//, "");
    const buf = await readFile(resolve(DATA, "media", rel));
    const kind = imageKind(buf);
    if (kind && buf.length > 200)
      ok("generated image valid on disk", `${kind}, ${buf.length} bytes${provider === "test-noise" ? " (offline test-noise)" : ""}`);
    else bad("generated image valid", `not a known image or too small (${buf.length})`);
    notes.push(`generated image: ${kind} ${buf.length} bytes via ${provider}`);
  } catch (e) {
    bad("read PNG from disk", e.message);
  }

  /* 2. regenerate: new asset, same recipe, different seed, old kept --------- */
  const regen = await j("POST", `/api/projects/${projectId}/regenerate`, {
    assetId: asset1,
  });
  const regenJobId = regen.data?.job?.id;
  if (!regenJobId) return bad("POST /regenerate", JSON.stringify(regen.data)), finish();
  const rjob = await waitJob(regenJobId);
  if (rjob.status !== "done")
    return bad("regenerate job done", rjob.error), finish();
  const asset2 = rjob.resultAssetId;
  if (asset2 && asset2 !== asset1) ok("regenerate → NEW asset", asset2);
  else bad("regenerate new asset", `same id ${asset2}`);

  const assets2 = await j("GET", `/api/projects/${projectId}/assets`);
  const a2 = (assets2.data || []).find((a) => a.id === asset2);
  const oldStill = (assets2.data || []).some((a) => a.id === asset1);
  if (oldStill) ok("regenerate NON-DESTRUCTIVE (old asset kept)");
  else bad("old asset kept", "asset1 disappeared");
  if (a2?.generation?.prompt === recipe1.prompt) ok("regenerate keeps same recipe/prompt");
  else bad("regenerate same recipe", JSON.stringify(a2?.generation));
  if (a2?.generation && a2.generation.seed !== recipe1.seed)
    ok("regenerate DIFFERENT seed", `${recipe1.seed} → ${a2.generation.seed}`);
  else bad("regenerate different seed", `both ${recipe1.seed}`);

  /* 3. variations n=3 ------------------------------------------------------- */
  const vary = await j("POST", `/api/projects/${projectId}/variations`, {
    assetId: asset1,
    n: 3,
  });
  const varJobs = vary.data?.jobs;
  if (!Array.isArray(varJobs) || varJobs.length !== 3)
    bad("variations n=3 → 3 jobs", JSON.stringify(vary.data));
  else {
    const results = await Promise.all(varJobs.map((jb) => waitJob(jb.id)));
    const doneAssets = results.filter((r) => r.status === "done").map((r) => r.resultAssetId);
    const uniq = new Set(doneAssets);
    if (uniq.size === 3) ok("variations → 3 distinct assets", [...uniq].join(","));
    else bad("variations 3 assets", `got ${uniq.size} done`);
  }

  /* 4. BYOK providers without keys → NOT_CONFIGURED ------------------------- */
  for (const [p, kind, model] of [
    ["openai-image", "image", undefined],
    ["replicate", "video", "some/model"],
  ]) {
    const r = await j("POST", `/api/projects/${projectId}/generate`, {
      kind,
      prompt: "test",
      provider: p,
      model,
    });
    const jid = r.data?.job?.id;
    if (!jid) {
      bad(`${p} enqueue`, JSON.stringify(r.data));
      continue;
    }
    const jb = await waitJob(jid);
    if (jb.status === "error" && /NOT_CONFIGURED/.test(jb.error || ""))
      ok(`${p} without key → clean NOT_CONFIGURED`);
    else bad(`${p} NOT_CONFIGURED`, `status ${jb.status}: ${jb.error}`);
  }

  /* 5. providers list ------------------------------------------------------- */
  const provs = await j("GET", "/api/gen/providers");
  const ids = (provs.data?.providers || []).map((p) => p.id);
  if (ids.includes("pollinations") && ids.includes("openai-image") && ids.includes("replicate"))
    ok("GET /gen/providers", ids.join(","));
  else bad("providers list", JSON.stringify(ids));

  /* 6. MCP tools/list ------------------------------------------------------- */
  try {
    const init = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "g1", version: "1" } },
      }),
    });
    const sid = init.headers.get("mcp-session-id");
    const listRes = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sid ? { "mcp-session-id": sid } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const raw = await listRes.text();
    const m = raw.match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : {};
    const toolNames = (parsed.result?.tools || []).map((t) => t.name);
    const want = ["generateMedia", "listGenProviders", "regenerateAsset", "generateVariations"];
    const missing = want.filter((w) => !toolNames.includes(w));
    if (missing.length === 0) ok("MCP tools/list has gen tools", want.join(","));
    else bad("MCP gen tools", `missing ${missing.join(",")} (have ${toolNames.length} tools)`);
  } catch (e) {
    bad("MCP tools/list", e.message);
  }

  // Cleanup.
  await j("DELETE", `/api/projects/${projectId}`);
  finish();
}

function finish() {
  console.log(`\n${"─".repeat(48)}`);
  console.log(`  ${passed} passed · ${failed} failed`);
  for (const n of notes) console.log(`  · ${n}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
