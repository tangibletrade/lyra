import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { runFfmpeg } from "./ffmpeg.js";
import { getAsset, updateAsset, type AssetMeta } from "../db/repo.js";
import { toAssetJson, type AssetJson } from "./asset-json.js";
import { broadcast } from "../ws.js";
import { MEDIA_DIR } from "../paths.js";

/**
 * Audio cleanup (Wave 15-P1): the "Fix audio" per-asset action.
 *
 * Runs a single ffmpeg filter chain over the asset's ORIGINAL audio:
 *
 *     highpass=f=80, afftdn=nf=-25, loudnorm=I=-16:TP=-1.5:LRA=11
 *
 *   - highpass f=80   → roll off sub-80Hz rumble / handling / HVAC.
 *   - afftdn nf=-25   → FFT denoiser, noise floor target −25 dB.
 *   - loudnorm        → EBU R128 normalize to −16 LUFS integrated, −1.5 dBTP,
 *                       11 LU range (podcast/social loudness).
 *
 * Output is written to `data/media/{project}/{asset}/fixed.m4a` (AAC), recorded
 * on the asset as `meta.audioFixedUrl`. Items with `useFixedAudio` then play the
 * cleaned track in preview and export (composition + input-props wiring). The
 * original is never modified.
 *
 * We also measure the noise floor before/after (via `astats` on a leading
 * window) and the integrated loudness after (loudnorm/`ebur128`) purely for the
 * UI + verification; failures there are non-fatal.
 */

/** The exact cleanup filter chain (kept as a constant so tests can assert it). */
export const AUDIO_FIX_FILTER =
  "highpass=f=80,afftdn=nf=-25,loudnorm=I=-16:TP=-1.5:LRA=11";

function assetDir(projectId: string, assetId: string): string {
  return resolve(MEDIA_DIR, projectId, assetId);
}

function mediaUrl(projectId: string, assetId: string, file: string): string {
  return `/media/${projectId}/${assetId}/${file}`;
}

/** Map an asset's originalUrl (`/media/{p}/{a}/original.ext`) to a real path. */
export function originalPathForAsset(asset: AssetMeta): string | null {
  const prefix = "/media/";
  if (!asset.originalUrl.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, asset.originalUrl.slice(prefix.length));
}

export interface AudioFixStats {
  integratedLufs?: number;
  noiseFloorDbBefore?: number;
  noiseFloorDbAfter?: number;
}

export interface AudioFixResult {
  asset: AssetJson;
  audioFixedUrl: string;
  stats: AudioFixStats;
}

/**
 * Measure the noise floor of a file (dBFS) via ffmpeg's `astats`, which reports
 * a dedicated "Noise floor dB" metric (the level of the quietest sustained
 * content). Falls back to the minimum "RMS level dB" if the noise-floor line is
 * absent. Lower is quieter. Returns undefined if it can't be parsed.
 */
async function measureNoiseFloorDb(input: string): Promise<number | undefined> {
  try {
    const { stderr } = await runFfmpeg([
      "-hide_banner",
      "-i",
      input,
      "-af",
      "astats=metadata=1:reset=0",
      "-f",
      "null",
      "-",
    ]);
    const floorMatches = [...stderr.matchAll(/Noise floor dB:\s*(-?\d+(?:\.\d+)?)/g)]
      .map((m) => Number(m[1]))
      .filter((n) => Number.isFinite(n));
    if (floorMatches.length > 0) {
      // Take the lowest reported floor across channels.
      return Math.round(Math.min(...floorMatches) * 100) / 100;
    }
    const rmsMatches = [...stderr.matchAll(/RMS level dB:\s*(-?\d+(?:\.\d+)?)/g)]
      .map((m) => Number(m[1]))
      .filter((n) => Number.isFinite(n));
    if (rmsMatches.length > 0) {
      return Math.round(Math.min(...rmsMatches) * 100) / 100;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Measure integrated loudness (LUFS) of a file via the `ebur128` filter, parsed
 * from the summary block ffmpeg prints on stderr.
 */
async function measureIntegratedLufs(input: string): Promise<number | undefined> {
  try {
    const { stderr } = await runFfmpeg([
      "-hide_banner",
      "-i",
      input,
      "-af",
      "ebur128=framelog=quiet",
      "-f",
      "null",
      "-",
    ]);
    // Summary block: "  Integrated loudness:\n    I:  -16.0 LUFS"
    const m = /I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/.exec(stderr);
    if (m) return Math.round(Number(m[1]) * 100) / 100;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run the audio-cleanup chain for one asset, writing `fixed.m4a` and recording
 * `meta.audioFixedUrl` + `meta.audioFixStats`. Broadcasts `asset:update`.
 */
export async function fixAudioForAsset(
  projectId: string,
  assetId: string,
): Promise<AudioFixResult> {
  const asset = await getAsset(projectId, assetId);
  if (!asset) throw new Error(`Asset not found: ${assetId}`);

  const hasAudio =
    asset.kind === "audio" || (asset.kind === "video" && asset.hasAudio !== false);
  if (!hasAudio) {
    throw new Error("Fix audio requires an audio or video-with-audio asset");
  }

  const input = originalPathForAsset(asset);
  if (!input) throw new Error("Asset has no resolvable original file");

  const dir = assetDir(projectId, assetId);
  await mkdir(dir, { recursive: true });
  const outPath = resolve(dir, "fixed.m4a");

  // Measure the pre-fix noise floor (best-effort).
  const noiseFloorDbBefore = await measureNoiseFloorDb(input);

  // Cleanup chain → AAC m4a (audio only; picture, if any, comes from original).
  await runFfmpeg([
    "-y",
    "-i",
    input,
    "-vn",
    "-af",
    AUDIO_FIX_FILTER,
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-movflags",
    "+faststart",
    outPath,
  ]);

  // Measure post-fix noise floor + integrated loudness (best-effort).
  const [noiseFloorDbAfter, integratedLufs] = await Promise.all([
    measureNoiseFloorDb(outPath),
    measureIntegratedLufs(outPath),
  ]);

  const stats: AudioFixStats = {
    integratedLufs,
    noiseFloorDbBefore,
    noiseFloorDbAfter,
  };

  const audioFixedUrl = mediaUrl(projectId, assetId, "fixed.m4a");
  asset.audioFixedUrl = audioFixedUrl;
  asset.audioFixStats = stats;
  asset.analysis = { ...(asset.analysis ?? {}), audioFix: "done" };
  await updateAsset(asset);

  broadcast(projectId, {
    type: "asset:update",
    projectId,
    asset: toAssetJson(asset),
  });

  return { asset: toAssetJson(asset), audioFixedUrl, stats };
}
