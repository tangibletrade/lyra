#!/usr/bin/env node
/**
 * Create a user directly (no invite needed). Talks to a running Lyra engine's
 * admin API (guarded by LYRA_ADMIN_TOKEN). Usage:
 *   LYRA_ADMIN_TOKEN=… node scripts/lyra-adduser.mjs <email> <password> [name] [--url URL]
 */
const args = process.argv.slice(2);
let base = process.env.LYRA_ENGINE_URL || "http://localhost:3333";
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--url") base = args[++i];
  else positional.push(args[i]);
}
const [email, password, name] = positional;
const token = process.env.LYRA_ADMIN_TOKEN;
if (!token) {
  console.error("Set LYRA_ADMIN_TOKEN (must match the engine's env).");
  process.exit(1);
}
if (!email || !password) {
  console.error("Usage: lyra-adduser.mjs <email> <password> [name]");
  process.exit(1);
}
const res = await fetch(`${base}/api/auth/admin/user`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-admin-token": token },
  body: JSON.stringify({ email, password, name }),
});
const json = await res.json();
if (!res.ok) {
  console.error("Failed:", json?.error?.message ?? res.status);
  process.exit(1);
}
console.log("Created user:", json.user.email, `(id ${json.user.id})`);
console.log("MCP token:", json.mcpToken);
