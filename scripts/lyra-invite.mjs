#!/usr/bin/env node
/**
 * Mint an invite code. Talks to a running Lyra engine's admin API (guarded by
 * LYRA_ADMIN_TOKEN). Usage:
 *   LYRA_ADMIN_TOKEN=… node scripts/lyra-invite.mjs [uses] [--url http://localhost:3333]
 */
const args = process.argv.slice(2);
let base = process.env.LYRA_ENGINE_URL || "http://localhost:3333";
let uses = 1;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--url") base = args[++i];
  else uses = Number(args[i]) || 1;
}
const token = process.env.LYRA_ADMIN_TOKEN;
if (!token) {
  console.error("Set LYRA_ADMIN_TOKEN (must match the engine's env).");
  process.exit(1);
}
const res = await fetch(`${base}/api/auth/admin/invite`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-admin-token": token },
  body: JSON.stringify({ uses }),
});
const json = await res.json();
if (!res.ok) {
  console.error("Failed:", json?.error?.message ?? res.status);
  process.exit(1);
}
console.log("Invite code:", json.invite.code, `(uses: ${json.invite.usesRemaining})`);
