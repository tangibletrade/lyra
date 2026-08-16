#!/usr/bin/env node
/**
 * Package mcpb/ into dist/lyra.mcpb — the one-click bundle Claude Desktop
 * installs (a zip with a manifest at the root).
 *
 * Two things this does beyond zipping:
 *   - keeps the bundle's version in step with the repo's package.json, so a
 *     released bundle can never claim a version that was never built;
 *   - drops the `icon` field when mcpb/icon.png is absent rather than shipping
 *     a manifest that points at a missing file, which fails at install time
 *     with a much less obvious error than "you have no icon".
 */
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "mcpb");
const dist = join(root, "dist");
const staging = join(dist, "mcpb-staging");
const out = join(dist, "lyra.mcpb");

if (!existsSync(join(src, "manifest.json"))) {
  console.error(`no manifest at ${join(src, "manifest.json")}`);
  process.exit(1);
}

rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
cpSync(src, staging, { recursive: true });

const manifest = JSON.parse(readFileSync(join(src, "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
manifest.version = pkg.version;

if (manifest.icon && !existsSync(join(src, manifest.icon))) {
  console.warn(
    `warn: ${manifest.icon} is missing — packaging without an icon. ` +
      "Add a 256x256 PNG at mcpb/icon.png for a branded entry in Claude Desktop.",
  );
  delete manifest.icon;
}
writeFileSync(
  join(staging, "manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);

rmSync(out, { force: true });

// A .mcpb IS a zip; only the extension differs. No zip dependency in the tree,
// so use whatever the platform ships.
if (process.platform === "win32") {
  // Compress-Archive refuses any extension but .zip, so write one and rename.
  const tmpZip = join(dist, "lyra-mcpb.zip");
  rmSync(tmpZip, { force: true });
  execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `Compress-Archive -Path '${staging}\\*' -DestinationPath '${tmpZip}' -Force`,
    ],
    { stdio: "inherit" },
  );
  renameSync(tmpZip, out);
} else {
  execFileSync("zip", ["-r", "-q", out, "."], {
    cwd: staging,
    stdio: "inherit",
  });
}

rmSync(staging, { recursive: true, force: true });
console.log(`built ${out} (v${manifest.version})`);
console.log("Install: double-click it, or drag into Claude Desktop → Settings → Extensions.");
