import { resolve } from "node:path";
import type { Project, Item } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { fixAudioForAsset } from "../media/audio-fix.js";
import { runFfmpeg } from "../media/ffmpeg.js";
import { MEDIA_DIR } from "../paths.js";
import type { OpSpec } from "../services/apply-ops.js";

/**
 * Audio leveling planner, shared by the reference-draft chain
 * (routes/draft.ts, one stage among several) AND its own standalone route
 * (media/assets.ts's `POST /:id/audio/level/plan`): make an
 * 11-clips-from-11-cameras draft sound like ONE recording instead of a jump
 * cut in level/noise floor every shot.
 *
 * This planner always measures against the CURRENT project document passed
 * in, never a snapshot from when the draft was built — so re-running it
 * (via either entry point) after a clip is added, replaced, or retrimmed
 * levels exactly that clip too, instead of leaving it at whatever level its
 * source recorded (see the standalone route's doc for the coverage gap this
 * closes). It only emits ops for spans whose fixed/flag/volume state
 * actually needs to change, so re-running it over an already-leveled
 * timeline is a cheap no-op rather than reapplying identical corrections.
 *
 * This does not invent a music bed (no music-asset source exists in the
 * repo) — it makes the audio the draft already placed consistent:
 *
 *   1. For every placed `video` item whose asset actually carries audio,
 *      ensure a cleaned `fixed.m4a` variant exists (media/audio-fix.ts's
 *      highpass+afftdn+loudnorm chain, −16 LUFS) and flip the item to
 *      `useFixedAudio` so playback/export uses it (repo.ts:158-168,
 *      render/input-props.ts:73-75). Assets that already have a fixed
 *      variant (e.g. a prior manual "Fix audio" run) are reused, not
 *      re-rendered.
 *
 *   2. LEVEL EACH PLACED SPAN, not just each source asset. audio-fix.ts's
 *      loudnorm runs once over the *whole original file* per asset — but a
 *      draft plays only the trimmed [trimStart, trimEnd) span of that file,
 *      and that span's own local loudness can sit several dB away from the
 *      file's overall −16 LUFS average (measured on a real build: up to a
 *      6.4 dB jump right at a cut, despite every clip reporting "cleaned").
 *      So after the fixed track is in place, we measure the EXACT on-
 *      timeline span with ffmpeg's loudnorm single-pass "measure" mode
 *      (print_format=json, no second pass — the standard two-pass-loudnorm
 *      analysis step) and write an `editItemProperties` volume patch that
 *      corrects that span back to the same −16 LUFS target already baked
 *      into the fixed file. This is a PER-CLIP correction only: it flattens
 *      clip-to-clip jumps at cuts, it does not attempt to change the
 *      programme's overall loudness (that is a mixing decision belonging to
 *      audio-fix.ts's target, not something to fight from the timeline with
 *      a blanket gain — doing both badly is worse than doing neither).
 *      Corrections are clamped (±8 dB, item.volume in [0.35, 1.8]) so a
 *      bad/near-silent measurement on a very short span can't produce a
 *      wild or clipping gain; unmeasurable spans are left alone.
 *
 *   3. PROGRAMME LOUDNESS (measured this round from an exported reference
 *      MP4 via loudnorm's analysis pass): the reference sits at an
 *      integrated -14.21 LUFS / +0.02 dBTP with a narrow 4.90 LU loudness
 *      range -- clearly mastered/limited -- while a per-span-leveled draft
 *      still lands ~7-8dB quieter overall (draft measured at -25.1 dB RMS /
 *      -1.9 dBFS peak). A parallel spectral/beat-grid/gap-energy check found
 *      NO music bed under the reference's speech gaps (gap-region energy and
 *      spectral fingerprint match confirmed-speech regions and an ordinary
 *      non-music calibration clip; the beat grid ai/beats.ts reports is not
 *      discriminating -- every clip gets one). So the gap is mastering, not
 *      a missing bed: do not add music here.
 *
 *      The fix folds into step 2 rather than fighting it: the per-span
 *      target every clip is leveled *to* is retargeted from the old -16
 *      (audio-fix.ts's own baked-in level, chosen only so this correction
 *      wouldn't undo that pass) to the reference's measured -14.2, raising
 *      the whole programme toward the reference's mastering level using the
 *      exact same per-span mechanism that already flattens cut-to-cut jumps
 *      -- one target, so consistency and programme level compose instead of
 *      two passes disagreeing. True intra-clip dynamic-range compression
 *      (closing the reference's 4.9 LU vs. the draft's ~9.4 LU loudness
 *      range) is NOT attempted here: the timeline schema only exposes a
 *      single scalar `item.volume` gain per clip
 *      (packages/timeline/src/schema.ts), which cannot express an envelope-
 *      following compressor -- that would need a real `acompressor` pass
 *      baked into the audio file itself (audio-fix.ts territory) or a new
 *      per-frame audio filter in the render pipeline, neither of which this
 *      stage owns.
 *
 *      Opt-out: pass `{ masterLoudness: false }` to `planAudioFixOps`
 *      (wired through `draft/build`'s `masterLoudness` option and the
 *      standalone route's own `masterLoudness` body field) to fall back to
 *      the legacy -16 LUFS per-span target with no programme lift.
 *
 *   4. CEILING GUARD: the same exported reference reel that motivated the
 *      -14.2 LUFS lift also measured +0.06 dBTP true peak — marginally over
 *      full scale, i.e. clipping — because lifting a quiet span's gain to hit
 *      the louder programme target ignored how close that span's own peaks
 *      already sat to 0 dBFS. loudnorm's measure pass reports each span's
 *      true peak for free, so the applied gain is additionally capped so
 *      `measured true peak + gain` never crosses CEILING_DBTP (-0.3 dBTP,
 *      leaving headroom for a downstream encoder's intersample overshoot).
 *      This can override the louder programme target on a hot span — the
 *      ceiling always wins over hitting -14.2 exactly, because a clipped
 *      louder span is worse than a slightly quieter clean one.
 *
 * Per-item, never per-build: a single corrupt/odd source file failing ffmpeg
 * must not sink the whole draft, so failures here are swallowed and counted,
 * not thrown — the caller (buildReferenceDraft) reports this stage
 * "skipped" only when NOTHING could be fixed/flagged/leveled, "applied"
 * otherwise.
 */

/** Legacy per-span target: same integrated-loudness target as media/audio-fix.ts's
 *  AUDIO_FIX_FILTER. Used only when the programme-loudness lift is opted out of. */
const LEGACY_TARGET_LUFS = -16;
/** Programme-mastering target: the reference's own measured integrated loudness
 *  (-14.21 LUFS, ffmpeg loudnorm analysis over the full exported reference MP4).
 *  Default per-span target — see module doc, point 3. */
const PROGRAMME_TARGET_LUFS = -14.2;
const TARGET_TP = -1.5;
const TARGET_LRA = 11;
/** Ignore/clamp corrections outside this range — a few dB is a real jump; */
/** double digits usually means the measurement window was too short/quiet. */
const MAX_CORRECTION_DB = 8;
const MIN_VOLUME = 0.35;
const MAX_VOLUME = 1.8; // schema max is 2; leave a small margin.
/**
 * True-peak ceiling: the exported reference reel measured +0.06 dBTP —
 * marginally over full scale, i.e. clipping — after per-span leveling raised
 * quiet spans toward the -14.2 LUFS programme target with no regard for how
 * close to 0 dBFS that span's peaks already sat. loudnorm's single-pass
 * "measure" mode reports each span's own true peak for free (input_tp) in the
 * same JSON used for the loudness gain, so the ceiling is enforced by capping
 * the applied gain — never letting `inputTp + appliedGainDb` exceed this —
 * rather than a second ffmpeg pass or a real limiter. -0.3 dB of headroom
 * under 0 dBTP absorbs the intersample overshoot a downstream encoder's
 * reconstruction filter can introduce, which raw sample peaks don't capture.
 */
const CEILING_DBTP = -0.3;

function mediaUrlToPath(url: string): string | null {
  const prefix = "/media/";
  if (!url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

interface SpanMeasurement {
  /** dB gain needed to bring the span's integrated loudness to targetLufs. */
  gainDb: number;
  /** The span's own measured true peak (dBTP), before any gain is applied. */
  inputTp: number;
}

/**
 * Measure the exact [start, end) span of `path` via loudnorm's single-pass
 * JSON "measure" output (the analysis half of two-pass loudnorm) and return
 * the dB gain needed to bring that span to TARGET_LUFS plus its measured true
 * peak (so the caller can cap the gain against a true-peak ceiling). Returns
 * undefined if the span can't be measured (too short/silent/corrupt) rather
 * than guessing.
 */
async function measureSpan(
  path: string,
  start: number,
  end: number,
  targetLufs: number,
): Promise<SpanMeasurement | undefined> {
  const duration = end - start;
  if (!(duration > 0.1)) return undefined; // too short to trust a loudness read
  try {
    const { stderr } = await runFfmpeg([
      "-hide_banner",
      "-ss",
      String(Math.max(0, start)),
      "-t",
      String(duration),
      "-i",
      path,
      "-af",
      `loudnorm=I=${targetLufs}:TP=${TARGET_TP}:LRA=${TARGET_LRA}:print_format=json`,
      "-f",
      "null",
      "-",
    ]);
    const jsonMatch = /\{[\s\S]*\}/.exec(stderr);
    if (!jsonMatch) return undefined;
    const stats = JSON.parse(jsonMatch[0]) as { input_i?: string; input_tp?: string };
    const inputI = Number(stats.input_i);
    // loudnorm reports -70 (its floor) for effectively silent input — nothing
    // meaningful to correct, and "boosting silence to target" would just
    // amplify noise/hiss.
    if (!Number.isFinite(inputI) || inputI <= -60) return undefined;
    const inputTp = Number(stats.input_tp);
    return {
      gainDb: targetLufs - inputI,
      // A missing/unparseable true peak must not silently disable the
      // ceiling guard — treat it as already at the ceiling so the guard
      // still clamps rather than trusting an unmeasured value.
      inputTp: Number.isFinite(inputTp) ? inputTp : CEILING_DBTP,
    };
  } catch {
    return undefined;
  }
}

export interface AudioFixStageResult {
  status: "applied" | "skipped";
  message: string;
  code?: string;
  /** editItemProperties ops flipping newly-fixed items to useFixedAudio. */
  ops: OpSpec[];
}

function isVideoItem(i: Item): i is Extract<Item, { type: "video" }> {
  return i.type === "video";
}

export interface PlanAudioFixOptions {
  /** Lift the per-span target from the legacy -16 LUFS to the reference's
   *  measured programme loudness (-14.2 LUFS). Default true. Set false to
   *  opt out and keep the old clip-consistency-only behaviour. */
  masterLoudness?: boolean;
}

export async function planAudioFixOps(
  projectId: string,
  project: Project,
  assets: AssetMeta[],
  opts: PlanAudioFixOptions = {},
): Promise<AudioFixStageResult> {
  const targetLufs = opts.masterLoudness === false ? LEGACY_TARGET_LUFS : PROGRAMME_TARGET_LUFS;
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const videoItems = project.tracks.flatMap((t) => t.items.filter(isVideoItem));

  const ops: OpSpec[] = [];
  let fixedCount = 0;
  let flaggedCount = 0;
  let failedCount = 0;
  let noAudioCount = 0;
  let leveledCount = 0;

  for (const item of videoItems) {
    const asset = item.assetId ? assetById.get(item.assetId) : undefined;
    if (!asset) continue;
    const hasAudio = asset.kind === "video" && asset.hasAudio !== false;
    if (!hasAudio) {
      noAudioCount++;
      continue;
    }

    let fixedUrl = asset.audioFixedUrl;
    if (!fixedUrl) {
      try {
        const result = await fixAudioForAsset(projectId, asset.id);
        fixedUrl = result.audioFixedUrl;
        // Keep the in-memory copy in sync so a second placed item cut from
        // the same asset (common — 11 shots from fewer than 11 sources)
        // reuses the fix instead of re-running ffmpeg on it.
        asset.audioFixedUrl = fixedUrl;
        fixedCount++;
      } catch {
        failedCount++;
        continue;
      }
    }

    if (fixedUrl && !item.useFixedAudio) {
      ops.push({
        op: "editItemProperties",
        args: { itemId: item.id, patch: { useFixedAudio: true } },
      });
      flaggedCount++;
    }

    // Per-span leveling (see the module doc): the fixed file is normalized as
    // a whole, but only this item's trimmed slice of it actually plays, and
    // that slice's own loudness can drift from the file average. Measure the
    // exact played window and correct it back to the same target the file
    // was normalized to, via item.volume — never touching the fixed file.
    if (fixedUrl) {
      const fixedPath = mediaUrlToPath(fixedUrl);
      if (fixedPath) {
        const measurement = await measureSpan(fixedPath, item.trimStart, item.trimEnd, targetLufs);
        if (measurement !== undefined) {
          const { gainDb, inputTp } = measurement;
          let clampedDb = Math.max(-MAX_CORRECTION_DB, Math.min(MAX_CORRECTION_DB, gainDb));
          // True-peak ceiling guard (see CEILING_DBTP doc): never let this
          // span's own peak, after the applied gain, cross the ceiling — a
          // span that already sits close to 0 dBFS gets less lift (or none)
          // even though its integrated loudness alone would call for more.
          const maxGainForCeiling = CEILING_DBTP - inputTp;
          const ceilingLimited = clampedDb > maxGainForCeiling;
          if (ceilingLimited) clampedDb = maxGainForCeiling;
          const rawVolume = Math.pow(10, clampedDb / 20);
          // MIN_VOLUME is a "don't over-attenuate" floor for the ordinary
          // consistency correction; it must not override the ceiling guard,
          // which can legitimately demand quieter than that floor on a span
          // that was already hot. The ceiling is a hard technical limit
          // (avoid clipping); MIN_VOLUME is a quality preference — the former
          // wins when they conflict.
          const targetVolume = ceilingLimited
            ? Math.max(0, Math.min(MAX_VOLUME, rawVolume))
            : Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, rawVolume));
          const currentVolume = item.volume ?? 1;
          // Skip near-no-op corrections (< ~0.3 dB) so a stable draft doesn't
          // keep emitting churn ops on repeated builds.
          if (Math.abs(20 * Math.log10(targetVolume / currentVolume)) > 0.3) {
            ops.push({
              op: "editItemProperties",
              args: { itemId: item.id, patch: { volume: Math.round(targetVolume * 1000) / 1000 } },
            });
            leveledCount++;
          }
        }
      }
    }
  }

  if (ops.length === 0) {
    if (failedCount > 0) {
      return {
        status: "skipped",
        code: "AUDIO_FIX_FAILED",
        message: `Audio cleanup failed for ${failedCount} clip(s); left original audio in place.`,
        ops: [],
      };
    }
    return {
      status: "skipped",
      code: "NOTHING_TO_FIX",
      message:
        noAudioCount > 0
          ? "Placed clips have no audio to clean up."
          : "All placed clips already use cleaned audio.",
      ops: [],
    };
  }

  const failedNote = failedCount > 0 ? `; ${failedCount} clip(s) failed and were left untouched` : "";
  const levelNote =
    leveledCount > 0
      ? ` Leveled ${leveledCount} clip(s) to ${targetLufs} LUFS to match at cuts${
          targetLufs === PROGRAMME_TARGET_LUFS ? " and lift toward the reference's mastering level" : ""
        }.`
      : "";
  return {
    status: "applied",
    message: `Cleaned + normalized audio for ${fixedCount} clip(s) and switched ${flaggedCount} to the fixed track${failedNote}.${levelNote}`,
    ops,
  };
}
