#!/usr/bin/env node
/**
 * Bundle launcher for the Lyra MCP server.
 *
 * The bundle deliberately does NOT vendor a copy of the engine. Lyra's MCP
 * tools read and write the same SQLite database and media directory the
 * browser app uses — a vendored copy would either drift from the user's
 * install or edit a different project store than the one they can see. So this
 * launcher runs the engine's own stdio entry point in place, from the Lyra
 * directory the user picked at install time.
 *
 * stdio is inherited rather than proxied: the child speaks JSON-RPC directly on
 * the parent's stdin/stdout, so there is no framing layer here to get wrong.
 * Everything this file logs goes to stderr — stdout is the protocol channel.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const err = (msg) => process.stderr.write(`[lyra-mcpb] ${msg}\n`);

const lyraDir = process.env.LYRA_DIR && process.env.LYRA_DIR.trim();
if (!lyraDir) {
  err("LYRA_DIR is not set. Reinstall the bundle and pick your Lyra directory.");
  process.exit(1);
}

const root = resolve(lyraDir);
const enginePkg = join(root, "apps", "engine", "package.json");
if (!existsSync(enginePkg)) {
  err(
    `No Lyra install at ${root} — expected apps/engine/package.json. ` +
      "Point the bundle's \"Lyra directory\" setting at the repository root.",
  );
  process.exit(1);
}
if (!existsSync(join(root, "node_modules"))) {
  err(`Dependencies are not installed in ${root}. Run "npm install" there first.`);
  process.exit(1);
}

const env = { ...process.env };
if (process.env.LYRA_DATA_DIR && process.env.LYRA_DATA_DIR.trim()) {
  env.LYRA_DATA_DIR = resolve(process.env.LYRA_DATA_DIR.trim());
}

err(`launching Lyra MCP (stdio) from ${root}`);

// `npm run` resolves the workspace's local tsx without assuming a global one.
const child = spawn("npm", ["run", "--silent", "mcp:stdio", "-w", "engine"], {
  cwd: root,
  env,
  stdio: "inherit",
  shell: process.platform === "win32", // npm is a .cmd shim on Windows
});

child.on("error", (e) => {
  err(`could not start the engine: ${e.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) {
    err(`engine terminated by ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 0);
});

// Forward shutdown so closing Claude does not leave the engine running.
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => child.kill(sig));
}
