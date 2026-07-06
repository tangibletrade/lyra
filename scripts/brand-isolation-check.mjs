#!/usr/bin/env node
/** Quick M1 owner-scoping check: in cloud mode, user B cannot see user A's brand kit. */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = resolve(__dirname, "../apps/engine");
const ENGINE_ENTRY = resolve(ENGINE_DIR, "src/index.ts");
const TSX_CLI = resolve(ENGINE_DIR, "node_modules/tsx/dist/cli.mjs");
const PORT = 3467;
const base = `http://localhost:${PORT}`;
const results = [];
const rec = (n, ok, d = "") => { results.push(ok); console.log(`  [${ok ? "PASS" : "FAIL"}] ${n}${d ? ` — ${d}` : ""}`); };

function makeClient() {
  let cookie = "";
  return {
    async req(path, { method = "GET", body } = {}) {
      const h = {};
      if (cookie) h.cookie = cookie;
      if (body) h["content-type"] = "application/json";
      const res = await fetch(`${base}${path}`, { method, headers: h, body: body ? JSON.stringify(body) : undefined, redirect: "manual" });
      const sc = res.headers.get("set-cookie");
      if (sc) cookie = sc.split(";")[0];
      let json = null; try { json = await res.json(); } catch {}
      return { status: res.status, json };
    },
  };
}

const dataDir = mkdtempSync(resolve(tmpdir(), "lyra-brand-iso-"));
const child = spawn(process.execPath, [TSX_CLI, ENGINE_ENTRY], {
  cwd: ENGINE_DIR,
  env: { ...process.env, PORT: String(PORT), LYRA_DATA_DIR: dataDir, LYRA_CLOUD: "1", LYRA_ADMIN_TOKEN: "adm", SESSION_SECRET: "s", DATA_KEY: "k" },
  stdio: ["ignore", "ignore", "pipe"],
});
child.stderr.on("data", (d) => { const s = String(d); if (/Error:/.test(s)) process.stderr.write(s); });

async function health() {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/health`)).ok) return; } catch {} await new Promise(r => setTimeout(r, 300)); }
  throw new Error("no health");
}

try {
  await health();
  const inv = await fetch(`${base}/api/auth/admin/invite`, { method: "POST", headers: { "content-type": "application/json", "x-admin-token": "adm" }, body: JSON.stringify({ uses: 2 }) }).then(r => r.json());
  const code = inv.invite.code;
  const A = makeClient(), B = makeClient();
  await A.req("/api/auth/signup", { method: "POST", body: { email: "a@x.dev", password: "pwpwpwpw", inviteCode: code, name: "A" } });
  await B.req("/api/auth/signup", { method: "POST", body: { email: "b@x.dev", password: "pwpwpwpw", inviteCode: code, name: "B" } });

  const created = await A.req("/api/brand-kits", { method: "POST", body: { name: "A Secret Brand", colors: { accent: "#abcdef" } } });
  const kitId = created.json?.brandKit?.id;
  rec("A created a brand kit", Boolean(kitId), kitId);

  const aList = await A.req("/api/brand-kits");
  rec("A sees own kit in list", (aList.json?.brandKits ?? []).some(k => k.id === kitId));

  const bList = await B.req("/api/brand-kits");
  rec("B does NOT see A's kit in list", !(bList.json?.brandKits ?? []).some(k => k.id === kitId), `${(bList.json?.brandKits ?? []).length} kits`);

  const bGet = await B.req(`/api/brand-kits/${kitId}`);
  rec("B GET A's kit → 404", bGet.status === 404, `status ${bGet.status}`);

  const bDel = await B.req(`/api/brand-kits/${kitId}`, { method: "DELETE" });
  rec("B DELETE A's kit → 404 (cannot delete)", bDel.status === 404, `status ${bDel.status}`);

  const aGet = await A.req(`/api/brand-kits/${kitId}`);
  rec("A CAN still GET own kit", aGet.status === 200 && aGet.json?.brandKit?.id === kitId);
} finally {
  try { child.kill("SIGKILL"); } catch {}
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
}

const passed = results.filter(Boolean).length;
console.log(`\n  ${passed}/${results.length} owner-scoping checks passed`);
if (passed !== results.length) process.exit(1);
