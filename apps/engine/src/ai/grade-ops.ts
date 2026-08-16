import { resolve } from "node:path";
import type { Project } from "@lyra/timeline";
import { getEffectDef } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { MEDIA_DIR } from "../paths.js";
import { extractGradeProfile, type GradeProfile } from "./palette.js";
import { pickFrameTimestamps } from "./scenes.js";

/**
 * "Match the reference's colour" — the picture half of reference-driven
 * editing, alongside pacing (pacing-ops.ts) and caption colour (palette.ts +
 * reference.ts). Those only ever touched captions; the footage itself stayed
 * whatever the camera produced. This measures a cheap grade profile (mean
 * luma / RMS contrast / mean saturation) from the reference and from each
 * placed clip's own source media, and nudges the clips that are actually off
 * toward the reference using the brightness/contrast/saturation effects the
 * registry already ships — no new rendering path, no stored analysis field,
 * the reference's profile is measured on demand from its media file exactly
 * like `extractPalette` is.
 *
 * Returns ops rather than applying them, exactly like pacing/captions, so the
 * editor posts them through /ops/batch and the whole grade lands as one undo.
 */

/** How many frames to sample per clip — same order as the palette pass. */
const SAMPLE_COUNT = 8;
/**
 * Below this a profile value is too close to zero to divide by safely (a
 * pure-black or perfectly flat sample would blow the ratio up to infinity).
 * Skip that metric for the clip rather than emit a wild effect amount.
 */
const EPS = 0.02;
/**
 * Absolute difference (profile units, 0–1) below which a clip's metric is
 * already close enough to the reference — nudging it further would be churn,
 * not a correction. This is what makes a second run over an already-graded
 * timeline report NOTHING_TO_GRADE instead of chasing rounding noise forever.
 */
const DEFAULT_TOLERANCE = 0.05;

export interface GradePlanInput {
  project: Project;
  assets: AssetMeta[];
  /** The reference asset to match. */
  reference: AssetMeta;
  /** Override the default per-metric tolerance (profile units, 0–1). */
  tolerance?: number;
}

export interface GradeClipChange {
  itemId: string;
  assetId: string;
  filename: string;
  before: GradeProfile;
  after: { luma: number; contrast: number; saturation: number };
  /** Only the metrics that were actually outside tolerance carry an amount. */
  amounts: { brightness?: number; contrast?: number; saturation?: number };
}

export interface GradePlan {
  ops: Array<{ op: string; args: Record<string, unknown> }>;
  /** Grade profile measured from the reference's own media file. */
  reference: GradeProfile;
  changes: GradeClipChange[];
  /** Placed clips measured but already within tolerance — not touched. */
  withinTolerance: number;
}

export class GradeError extends Error {
  constructor(
    readonly code: "NO_REFERENCE_PROFILE" | "NOTHING_TO_GRADE",
    message: string,
  ) {
    super(message);
    this.name = "GradeError";
  }
}

type MediaItem = {
  id: string;
  type: string;
  assetId?: string;
  effects: Array<{ id: string; name: string }>;
};

/** Map an asset's originalUrl (`/media/{p}/{a}/original.ext`) to a real path. */
function originalPathForAsset(asset: AssetMeta): string | null {
  const prefix = "/media/";
  if (!asset.originalUrl.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, asset.originalUrl.slice(prefix.length));
}

/** Frame timestamps to sample an asset's own source at, for grade profiling. */
function timestampsFor(asset: AssetMeta): number[] {
  if (asset.kind === "image") return [0];
  return pickFrameTimestamps(asset.sceneCuts ?? [], asset.duration ?? 0, SAMPLE_COUNT);
}

export async function planGradeMatch(input: GradePlanInput): Promise<GradePlan> {
  const { project, assets, reference } = input;
  const tolerance = input.tolerance ?? DEFAULT_TOLERANCE;

  const refPath = originalPathForAsset(reference);
  const refProfile = refPath
    ? await extractGradeProfile(refPath, timestampsFor(reference))
    : null;
  if (!refProfile) {
    throw new GradeError(
      "NO_REFERENCE_PROFILE",
      "Could not measure the reference video's colour — its source file is missing or unreadable.",
    );
  }

  const byId = new Map(assets.map((a) => [a.id, a]));
  const placed: Array<{ item: MediaItem }> = [];
  for (const track of project.tracks) {
    for (const item of track.items as unknown as MediaItem[]) {
      if (item.type === "video" || item.type === "image") placed.push({ item });
    }
  }

  // Cache by assetId: the same footage placed twice on the timeline should
  // only be decoded once.
  const profileCache = new Map<string, GradeProfile | null>();
  const brightnessDef = getEffectDef("brightness")!;
  const contrastDef = getEffectDef("contrast")!;
  const saturationDef = getEffectDef("saturation")!;
  const brightnessRange = brightnessDef.params[0]!;
  const contrastRange = contrastDef.params[0]!;
  const saturationRange = saturationDef.params[0]!;

  const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
  const changes: GradeClipChange[] = [];
  let withinTolerance = 0;

  for (const { item } of placed) {
    const asset = item.assetId ? byId.get(item.assetId) : undefined;
    if (!asset) continue;

    let profile = profileCache.get(asset.id);
    if (profile === undefined) {
      const path = originalPathForAsset(asset);
      profile = path ? await extractGradeProfile(path, timestampsFor(asset)) : null;
      profileCache.set(asset.id, profile);
    }
    if (!profile) continue; // unreadable source — nothing to measure, skip

    const amounts: GradeClipChange["amounts"] = {};
    let brightnessAmount: number | undefined;
    let contrastAmount: number | undefined;
    let saturationAmount: number | undefined;

    if (
      Math.abs(refProfile.luma - profile.luma) > tolerance &&
      profile.luma > EPS
    ) {
      brightnessAmount = clamp(
        refProfile.luma / profile.luma,
        brightnessRange.min ?? 0,
        brightnessRange.max ?? 3,
      );
      amounts.brightness = brightnessAmount;
    }
    if (
      Math.abs(refProfile.contrast - profile.contrast) > tolerance &&
      profile.contrast > EPS
    ) {
      contrastAmount = clamp(
        refProfile.contrast / profile.contrast,
        contrastRange.min ?? 0,
        contrastRange.max ?? 3,
      );
      amounts.contrast = contrastAmount;
    }
    if (
      Math.abs(refProfile.saturation - profile.saturation) > tolerance &&
      profile.saturation > EPS
    ) {
      saturationAmount = clamp(
        refProfile.saturation / profile.saturation,
        saturationRange.min ?? 0,
        saturationRange.max ?? 3,
      );
      amounts.saturation = saturationAmount;
    }

    if (brightnessAmount == null && contrastAmount == null && saturationAmount == null) {
      withinTolerance++;
      continue;
    }

    const add: Array<{ name: string; params: Record<string, number> }> = [];
    const update: Array<{ id: string; params: Record<string, number> }> = [];
    const pushEffect = (name: string, amount: number) => {
      const existing = item.effects.find((e) => e.name === name);
      if (existing) update.push({ id: existing.id, params: { amount } });
      else add.push({ name, params: { amount } });
    };
    if (brightnessAmount != null) pushEffect("brightness", brightnessAmount);
    if (contrastAmount != null) pushEffect("contrast", contrastAmount);
    if (saturationAmount != null) pushEffect("saturation", saturationAmount);

    ops.push({
      op: "writeEffects",
      args: {
        itemId: item.id,
        ...(add.length ? { add } : {}),
        ...(update.length ? { update } : {}),
      },
    });

    changes.push({
      itemId: item.id,
      assetId: asset.id,
      filename: asset.filename,
      before: profile,
      after: {
        luma: round4(profile.luma * (brightnessAmount ?? 1)),
        contrast: round4(profile.contrast * (contrastAmount ?? 1)),
        saturation: round4(profile.saturation * (saturationAmount ?? 1)),
      },
      amounts,
    });
  }

  if (changes.length === 0) {
    throw new GradeError(
      "NOTHING_TO_GRADE",
      `Every placed clip is already within ${tolerance} of the reference's colour profile.`,
    );
  }

  return { ops, reference: refProfile, changes, withinTolerance };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
