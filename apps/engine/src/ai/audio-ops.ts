import type { Project, Item } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { fixAudioForAsset } from "../media/audio-fix.js";
import type { OpSpec } from "../services/apply-ops.js";

/**
 * Audio stage for the reference-draft chain (routes/draft.ts): make an
 * 11-clips-from-11-cameras draft sound like ONE recording instead of a jump
 * cut in level/noise floor every shot.
 *
 * This does not invent a music bed (no music-asset source exists in the
 * repo) — it makes the audio the draft already placed consistent:
 *
 *   For every placed `video` item whose asset actually carries audio, ensure
 *   a cleaned `fixed.m4a` variant exists (media/audio-fix.ts's
 *   highpass+afftdn+loudnorm chain, −16 LUFS) and flip the item to
 *   `useFixedAudio` so playback/export uses it (repo.ts:158-168,
 *   render/input-props.ts:73-75). Assets that already have a fixed variant
 *   (e.g. a prior manual "Fix audio" run) are reused, not re-rendered.
 *
 * Per-item, never per-build: a single corrupt/odd source file failing ffmpeg
 * must not sink the whole draft, so failures here are swallowed and counted,
 * not thrown — the caller (buildReferenceDraft) reports this stage
 * "skipped" only when NOTHING could be fixed/flagged, "applied" otherwise.
 */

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

export async function planAudioFixOps(
  projectId: string,
  project: Project,
  assets: AssetMeta[],
): Promise<AudioFixStageResult> {
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const videoItems = project.tracks.flatMap((t) => t.items.filter(isVideoItem));

  const ops: OpSpec[] = [];
  let fixedCount = 0;
  let flaggedCount = 0;
  let failedCount = 0;
  let noAudioCount = 0;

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
  return {
    status: "applied",
    message: `Cleaned + normalized audio for ${fixedCount} clip(s) and switched ${flaggedCount} to the fixed track${failedNote}.`,
    ops,
  };
}
