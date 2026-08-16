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
 * luma / RMS contrast / mean saturation / mean warmth) from the reference and
 * from each placed clip's own source media, and nudges the clips that are
 * actually off toward the reference using the brightness/contrast/saturation
 * effects the registry already ships, plus lumetri-color-lite's temperature
 * for the warm/cool cast those three exposure-only levers can't touch and its
 * vibrance (once the wheels/vibrance work landed in effects/apply.ts) for
 * saturation boosts specifically — vibrance's own already-saturated-pixels
 * protection is a better match for "raise mean saturation toward the
 * reference" than a flat multiplier ever was (see the ratio>1 branch below).
 * No new rendering path, no stored analysis field, the reference's profile is
 * measured on demand from its media file exactly like `extractPalette` is.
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
/**
 * Warmth (mean (r−b)/255) lives on its own scale from luma/contrast/
 * saturation — real footage rarely drifts more than a few hundredths from
 * neutral, so it needs a tighter tolerance than the generic 0.05 or every
 * clip would "pass" without ever getting a temperature nudge.
 */
const WARMTH_TOLERANCE = 0.02;
/**
 * Scales a warmth delta onto lumetri-color-lite's temperature range
 * (-100..100). Warmth deltas between real clips and a real reference are
 * typically small (well under 0.3); this factor gets a strong, genuine cast
 * mismatch close to the ends of the range without every faint delta
 * saturating it.
 */
const WARMTH_TO_TEMPERATURE = 300;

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
  after: { luma: number; contrast: number; saturation: number; warmth: number };
  /** Only the metrics that were actually outside tolerance carry an amount. */
  amounts: {
    brightness?: number;
    contrast?: number;
    saturation?: number;
    temperature?: number;
    vibrance?: number;
  };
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
  const lumetriDef = getEffectDef("lumetri-color-lite")!;
  const brightnessRange = brightnessDef.params[0]!;
  const contrastRange = contrastDef.params[0]!;
  const saturationRange = saturationDef.params[0]!;
  const temperatureRange = lumetriDef.params.find((p) => p.key === "temperature")!;
  const vibranceRange = lumetriDef.params.find((p) => p.key === "vibrance")!;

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
    let temperatureAmount: number | undefined;
    let vibranceAmount: number | undefined;

    if (
      Math.abs(refProfile.luma - profile.luma) > tolerance &&
      profile.luma > EPS
    ) {
      /*
       * Same asymmetry as contrast below, and for the same reason — this lever
       * had the identical defect.
       *
       * A raw luma ratio produced multipliers of 0.17-0.40 across a real draft,
       * rendering every clip at a fifth to two-fifths of its original
       * brightness: a near-black frame with the footage barely legible behind
       * it. The reference here is a dark, moody grade (its palette runs
       * #010101/#44230a), so ratio-matching reads "be five times darker" from
       * what is actually the reference's LOOK, not a deficiency in the source.
       *
       * Brightening toward a bright reference is recoverable; crushing toward a
       * dark one throws away detail that no later step can restore. Floor the
       * darkening near neutral, leave headroom to brighten.
       */
      const BRIGHTNESS_FLOOR = 0.85;
      brightnessAmount = clamp(
        refProfile.luma / profile.luma,
        Math.max(brightnessRange.min ?? 0, BRIGHTNESS_FLOOR),
        brightnessRange.max ?? 3,
      );
      amounts.brightness = brightnessAmount;
    }
    if (
      Math.abs(refProfile.contrast - profile.contrast) > tolerance &&
      profile.contrast > EPS
    ) {
      /*
       * Floor the crush, hard.
       *
       * A raw ratio match fogged every frame of a real draft: the reference's
       * measured RMS contrast was far below the user's own footage, so all 11
       * clips got multipliers between 0.41 and 0.65 — a 35-59% contrast crush
       * applied to the entire runtime, rendering as a hazy near-uniform grey.
       * The effect's own declared range permits that, because the range exists
       * to bound a manual creative control, not to bound an automatic match.
       *
       * Matching contrast DOWNWARD is also the wrong goal: a reference's low
       * measured contrast is usually its grade (soft, filmic) rather than an
       * instruction to flatten the source. Pushing contrast up toward a punchy
       * reference is safe; pulling it down destroys the footage. So the floor
       * is deliberately close to neutral and asymmetric with the ceiling.
       */
      const CONTRAST_FLOOR = 0.9;
      contrastAmount = clamp(
        refProfile.contrast / profile.contrast,
        Math.max(contrastRange.min ?? 0, CONTRAST_FLOOR),
        contrastRange.max ?? 3,
      );
      amounts.contrast = contrastAmount;
    }
    if (
      Math.abs(refProfile.saturation - profile.saturation) > tolerance &&
      profile.saturation > EPS
    ) {
      /*
       * The third instance of the same defect: all three scalar levers matched
       * a raw ratio bounded only by the effect's manual-control range.
       *
       * Saturation is the one that fails UPWARD. Real drafts produced 2.3x —
       * 230% saturation — which renders as orange skin and cyan fringing on
       * concrete, because a warm reference measures high chroma and the ratio
       * reads that as an instruction to triple the source's colour rather than
       * to shift its hue. The hue shift is what the temperature lever below is
       * for; saturation should only ever be a nudge.
       *
       * Bounded both ways here, unlike brightness and contrast: over-saturating
       * and desaturating are both visible damage, so neither direction gets the
       * headroom that brightening does.
       */
      const ratio = refProfile.saturation / profile.saturation;
      if (ratio > 1) {
        /*
         * Route boosts through vibrance, not blanket saturation.
         *
         * This branch is precisely the failure mode described above (2.3x
         * saturation -> orange skin, cyan fringing): "boost color" and
         * "boost EVERY pixel's color equally" were the same operation
         * because `saturation` was the only lever that could add color.
         * Vibrance (see effects/apply.ts) boosts low-saturation pixels more
         * than already-vivid ones by construction, so the amount needed to
         * correct the reference's mean saturation lands as a much gentler,
         * skin-tone-safe push instead of a flat multiplier on everything.
         * Desaturating (ratio < 1, below) stays on the plain `saturation`
         * lever — uniformly pulling color OUT is safe; the risk was only
         * ever in uniformly pushing it IN.
         */
        const VIBRANCE_BOOST_MAX = 0.4;
        vibranceAmount = clamp(
          ratio - 1,
          0,
          Math.min(vibranceRange.max ?? 1, VIBRANCE_BOOST_MAX),
        );
        amounts.vibrance = vibranceAmount;
      } else {
        const SATURATION_MIN = 0.8;
        saturationAmount = clamp(
          ratio,
          Math.max(saturationRange.min ?? 0, SATURATION_MIN),
          saturationRange.max ?? 3,
        );
        amounts.saturation = saturationAmount;
      }
    }
    // Warmth is a signed delta ((r−b)/255), not a ratio — unlike the three
    // metrics above it can straddle zero, so dividing would blow up or flip
    // sign near-neutral clips. A cooler-than-reference clip (positive delta)
    // needs a positive temperature push; a warmer one needs negative.
    const warmthDelta = refProfile.warmth - profile.warmth;
    if (Math.abs(warmthDelta) > WARMTH_TOLERANCE) {
      temperatureAmount = clamp(
        warmthDelta * WARMTH_TO_TEMPERATURE,
        temperatureRange.min ?? -100,
        temperatureRange.max ?? 100,
      );
      amounts.temperature = temperatureAmount;
    }

    if (
      brightnessAmount == null &&
      contrastAmount == null &&
      saturationAmount == null &&
      temperatureAmount == null &&
      vibranceAmount == null
    ) {
      withinTolerance++;
      continue;
    }

    // Keyed by name (for adds) / effect id (for updates) rather than pushed
    // as flat arrays: temperature and vibrance can BOTH land on the same
    // lumetri-color-lite instance now that vibrance exists alongside it, and
    // writeEffects' `add` path mints a fresh effect id per array entry — two
    // separate add entries for the same absent effect would silently create
    // two lumetri-color-lite instances on one item instead of one with both
    // params set. Merging here keeps "one call per underlying effect" true
    // regardless of how many of its params this pass is touching.
    const addByName = new Map<string, Record<string, number>>();
    const updateById = new Map<string, Record<string, number>>();
    // `update`'s params merge onto the effect's existing params (see
    // writeEffects in ops.ts), so a multi-param effect like lumetri-color-lite
    // only has its named key touched — its other params (exposure, tint, …)
    // survive untouched.
    const pushEffect = (name: string, paramKey: string, amount: number) => {
      const existing = item.effects.find((e) => e.name === name);
      if (existing) {
        const params = updateById.get(existing.id) ?? {};
        params[paramKey] = amount;
        updateById.set(existing.id, params);
      } else {
        const params = addByName.get(name) ?? {};
        params[paramKey] = amount;
        addByName.set(name, params);
      }
    };
    if (brightnessAmount != null) pushEffect("brightness", "amount", brightnessAmount);
    if (contrastAmount != null) pushEffect("contrast", "amount", contrastAmount);
    if (saturationAmount != null) pushEffect("saturation", "amount", saturationAmount);
    if (temperatureAmount != null) {
      pushEffect("lumetri-color-lite", "temperature", temperatureAmount);
    }
    if (vibranceAmount != null) {
      pushEffect("lumetri-color-lite", "vibrance", vibranceAmount);
    }
    const add = Array.from(addByName, ([name, params]) => ({ name, params }));
    const update = Array.from(updateById, ([id, params]) => ({ id, params }));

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
        // vibranceAmount only ever fires when saturationAmount didn't (see
        // the ratio>1 branch above), so exactly one of these two terms is
        // non-neutral. Vibrance doesn't scale mean saturation by a flat
        // ratio — it boosts by headroom, less as a pixel's own saturation
        // approaches its ceiling — so `profile.saturation * (1 + amount *
        // (1 - profile.saturation))` is a mean-field approximation of that
        // curve for reporting, not the exact per-pixel result the render
        // produces.
        saturation: round4(
          saturationAmount != null
            ? profile.saturation * saturationAmount
            : profile.saturation *
                (1 + (vibranceAmount ?? 0) * (1 - profile.saturation)),
        ),
        // Temperature is an additive push on a signed delta, not a ratio —
        // add it back onto the pre-grade warmth the same way the effect does.
        warmth: round4(profile.warmth + (temperatureAmount ?? 0) / WARMTH_TO_TEMPERATURE),
      },
      amounts,
    });
  }

  if (changes.length === 0) {
    throw new GradeError(
      "NOTHING_TO_GRADE",
      `Every placed clip is already within tolerance on brightness, contrast, saturation and warmth (temperature) — nothing to grade.`,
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
