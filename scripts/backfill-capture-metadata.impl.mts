/**
 * Implementation for scripts/backfill-capture-metadata.mjs — see that file's
 * header for why this runs under tsx instead of a build step.
 *
 * For every asset in the given project that is missing recordedAt/location/
 * device, re-runs probeCaptureMetadata (apps/engine/src/media/process.ts)
 * against its original file and, if anything was found, updates the row.
 * Assets whose source never carried the tags (WhatsApp-reprocessed clips,
 * screen recordings, stock media, etc.) are reported as "no tags found" —
 * that is a normal outcome, not a failure.
 */
import { resolve } from "node:path";

const { initDb } = await import("../apps/engine/src/db/client.js");
const { listAssetsUnscoped, updateAsset } = await import(
  "../apps/engine/src/db/repo.js"
);
const { MEDIA_DIR } = await import("../apps/engine/src/paths.js");
const { probeCaptureMetadata } = await import(
  "../apps/engine/src/media/process.js"
);

interface AssetLike {
  id: string;
  kind: string;
  filename: string;
  originalUrl: string;
  recordedAt?: string;
  location?: { lat: number; lon: number; altitude?: number; accuracy?: number };
  device?: { make?: string; model?: string };
}

/** Mirrors ai/analyze.ts's private originalPathFor — same mapping, no export. */
function originalPathFor(asset: AssetLike): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url || !url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

async function backfillProject(projectId: string): Promise<void> {
  // Idempotent (CREATE TABLE IF NOT EXISTS) — safe even though the live
  // engine already ran this at boot; just makes the script runnable alone.
  await initDb();

  // Unscoped: this is a maintenance script running outside any request's ALS
  // auth scope, not a user-facing route — see repo.ts's doc comment on why
  // listAssets (owner-scoped) would return nothing here.
  const assets = (await listAssetsUnscoped(projectId)) as AssetLike[];
  if (assets.length === 0) {
    console.log(`\nno assets found for project ${projectId} — nothing to backfill`);
    return;
  }
  console.log(`\nbackfill -> project ${projectId}: ${assets.length} asset(s)\n`);

  let updated = 0;
  let noTags = 0;
  let skipped = 0;
  let failed = 0;

  for (const asset of assets) {
    const input = originalPathFor(asset);
    if (!input) {
      console.log(`  SKIP  ${asset.id} (${asset.filename}) — no resolvable original file`);
      skipped++;
      continue;
    }

    let capture: Awaited<ReturnType<typeof probeCaptureMetadata>>;
    try {
      capture = await probeCaptureMetadata(input);
    } catch (err) {
      failed++;
      console.log(
        `  FAIL  ${asset.id} (${asset.filename}) — ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    const found = capture.recordedAt || capture.location || capture.device;
    if (!found) {
      console.log(`  NONE  ${asset.id} (${asset.filename}) — no capture tags present`);
      noTags++;
      continue;
    }

    if (capture.recordedAt) asset.recordedAt = capture.recordedAt;
    if (capture.location) asset.location = capture.location;
    if (capture.device) asset.device = capture.device;
    await updateAsset(asset as never);
    updated++;

    const bits: string[] = [];
    if (capture.recordedAt) bits.push(`recordedAt=${capture.recordedAt}`);
    if (capture.location) {
      bits.push(
        `location=${capture.location.lat},${capture.location.lon}` +
          (capture.location.altitude != null ? ` alt=${capture.location.altitude}` : ""),
      );
    }
    if (capture.device) {
      bits.push(`device=${[capture.device.make, capture.device.model].filter(Boolean).join(" ")}`);
    }
    console.log(`  DONE  ${asset.id} (${asset.filename}) — ${bits.join(", ")}`);
  }

  console.log(
    `\nbackfilled ${updated}/${assets.length} asset(s) in project ${projectId}` +
      ` (${noTags} with no tags, ${skipped} skipped` +
      (failed ? `, ${failed} failed` : "") +
      `)`,
  );
}

async function main(): Promise<void> {
  const projectId = process.argv[2];
  if (!projectId) {
    console.error(
      "usage: node scripts/backfill-capture-metadata.mjs <projectId>\n" +
        "(positional argument, no default — pass the project you mean to touch)",
    );
    process.exitCode = 1;
    return;
  }
  await backfillProject(projectId);
}

await main();
