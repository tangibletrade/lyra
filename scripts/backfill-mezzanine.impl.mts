/**
 * Implementation for scripts/backfill-mezzanine.mjs — see that file's header
 * for why this runs under tsx instead of a build step.
 *
 * For every video asset in the given project, probe keyframe spacing
 * (media/keyframes.ts) and record it. Where the source probes sparse, build the
 * full-resolution constant-frame-rate copy and point the asset at it.
 *
 * "Dense, skipped" is the expected outcome for most assets and is not a
 * failure — on this repo's own footage 4 of 32 clips trigger a build.
 */
import { resolve } from "node:path";
import { existsSync, statSync } from "node:fs";

const { initDb } = await import("../apps/engine/src/db/client.js");
const { listAssetsUnscoped, updateAsset } = await import(
  "../apps/engine/src/db/repo.js"
);
const { MEDIA_DIR } = await import("../apps/engine/src/paths.js");
const { probeKeyframeGap, needsMezzanine, buildMezzanine } = await import(
  "../apps/engine/src/media/keyframes.js"
);

interface AssetLike {
  id: string;
  kind: string;
  filename: string;
  originalUrl: string;
  fps?: number;
  hasAudio?: boolean;
  mezzanineUrl?: string;
  keyframeStats?: { count: number; meanGap: number; maxGap: number; probedSeconds: number };
}

/** Mirrors ai/analyze.ts's private originalPathFor — same mapping, no export. */
function originalPathFor(asset: AssetLike): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url || !url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

const args = process.argv.slice(2);
const projectId = args.find((a) => !a.startsWith("--"));
const force = args.includes("--force");
const dryRun = args.includes("--dry-run");

if (!projectId) {
  console.error("Usage: node scripts/backfill-mezzanine.mjs <projectId> [--force] [--dry-run]");
  process.exit(1);
}

await initDb();
const assets = (await listAssetsUnscoped(projectId)) as unknown as AssetLike[];
const videos = assets.filter((a) => a.kind === "video");

if (videos.length === 0) {
  console.log(`No video assets in ${projectId}.`);
  process.exit(0);
}

console.log(`${videos.length} video asset(s) in ${projectId}${dryRun ? " (dry run)" : ""}\n`);
console.log("asset            kf   meanGap  maxGap   action");

let built = 0;
let skipped = 0;
let failed = 0;
let bytesAdded = 0;

for (const asset of videos) {
  const input = originalPathFor(asset);
  if (!input || !existsSync(input)) {
    console.log(`${asset.id.padEnd(16)} —                       missing source, skipped`);
    failed++;
    continue;
  }

  try {
    const stats = await probeKeyframeGap(input);
    const wanted = force || needsMezzanine(stats);
    const row =
      `${asset.id.padEnd(16)} ${String(stats.count).padStart(3)} ` +
      `${stats.meanGap.toFixed(2).padStart(8)} ${stats.maxGap.toFixed(2).padStart(7)}   `;

    if (!wanted) {
      console.log(`${row}dense, skipped`);
      if (!dryRun) {
        asset.keyframeStats = stats;
        await updateAsset(asset as never);
      }
      skipped++;
      continue;
    }

    if (asset.mezzanineUrl && !force) {
      console.log(`${row}already has one`);
      skipped++;
      continue;
    }

    if (dryRun) {
      console.log(`${row}WOULD BUILD`);
      built++;
      continue;
    }

    const dir = resolve(MEDIA_DIR, projectId, asset.id);
    const out = resolve(dir, "mezzanine.mp4");
    await buildMezzanine(input, out, asset.hasAudio ?? true, asset.fps ?? 30);
    const added = statSync(out).size;
    bytesAdded += added;

    asset.keyframeStats = stats;
    asset.mezzanineUrl = `/media/${projectId}/${asset.id}/mezzanine.mp4`;
    await updateAsset(asset as never);

    const after = await probeKeyframeGap(out);
    console.log(
      `${row}BUILT — gap ${stats.maxGap.toFixed(2)}s → ${after.maxGap.toFixed(2)}s, ` +
        `+${(added / 1e6).toFixed(1)} MB`,
    );
    built++;
  } catch (err) {
    console.log(
      `${asset.id.padEnd(16)} FAILED: ${err instanceof Error ? err.message.slice(0, 60) : String(err)}`,
    );
    failed++;
  }
}

console.log(
  `\n${built} built, ${skipped} skipped, ${failed} failed` +
    (bytesAdded > 0 ? ` — ${(bytesAdded / 1e6).toFixed(1)} MB added` : ""),
);
