import { z } from "zod";
import {
  guard,
  jsonContent,
  resolveProjectId,
  loadProject,
  contextLite,
  type ToolResult,
} from "./helpers.js";
import { duckProject } from "../ai/ducking.js";
import { fixAudioForAsset } from "../media/audio-fix.js";
import { currentMutationSourceKind } from "./mutation-context.js";

/**
 * Wave 15-P1 audio tools, in their own optional module (loaded by `tools.ts`
 * via `loadOptionalToolModules`, same flat-register pattern as the beats /
 * reframe / checkpoint modules).
 *
 *   duckMusic — lower music/audio-bed items under speech. Finds speech spans
 *               from transcript word times and writes `volume` keyframes on
 *               overlapping audio items (duck to `duckTo`, 80ms ramps, restore
 *               in gaps). Non-destructive: a "Before auto-ducking" checkpoint is
 *               created first. Same `duckProject` service as REST.
 *   fixAudio  — clean up an asset's audio (highpass + FFT denoise + loudnorm to
 *               −16 LUFS) into a `fixed.m4a` variant recorded on the asset. Set
 *               an item's `useFixedAudio` (editProperties) to play it.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AudioToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterAudioTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: AudioToolHandler,
) => void;

export interface AudioToolDeps {
  [k: string]: unknown;
}

const projectIdParam = {
  projectId: z
    .string()
    .optional()
    .describe(
      "Target project id. Optional — falls back to the active project, or the sole project if only one exists.",
    ),
};

export function registerAudioTools(
  register: RegisterAudioTool,
  _deps: AudioToolDeps = {},
): void {
  void _deps;

  register(
    "duckMusic",
    "Auto-duck music/audio-bed items UNDER speech. Finds speech spans from transcript word times across the timeline (padded ±250ms and merged), then writes `volume` keyframes on overlapping AUDIO items that dip them to `duckTo` (default 0.22 = 22%) during speech with 80ms ramps, restoring to the item's base volume in gaps longer than 600ms. The speech source itself is never ducked. NON-DESTRUCTIVE: a 'Before auto-ducking' checkpoint is created before the ops land, and the keyframes affect exported audio (not just preview). Optional `targetItemIds` limits which items are ducked; otherwise every non-speech audio item that overlaps speech is ducked.",
    {
      ...projectIdParam,
      targetItemIds: z
        .array(z.string())
        .optional()
        .describe(
          "Limit ducking to these item ids. Defaults to all audio items that overlap speech and are not themselves a speech source.",
        ),
      duckTo: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Ducked volume as a fraction of the item's base volume. Default 0.22."),
      padding: z
        .number()
        .min(0)
        .optional()
        .describe("Seconds of padding added on each side of every speech word before merging. Default 0.25."),
    },
    async (args: {
      projectId?: string;
      targetItemIds?: string[];
      duckTo?: number;
      padding?: number;
    }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const result = await duckProject(pid, {
          targetItemIds: args.targetItemIds,
          duckTo: args.duckTo,
          padding: args.padding,
          source: { kind: currentMutationSourceKind(), label: "duckMusic" },
        });
        const after = await loadProject(pid);
        const n = result.results.length;
        const summary =
          n === 0
            ? `No items ducked${result.skipped.length ? ` (${result.skipped.length} skipped; ${result.speechSpans.length} speech spans)` : ""}.`
            : `Ducked ${n} audio item${n === 1 ? "" : "s"} to ${Math.round(result.duckTo * 100)}% under ${result.speechSpans.length} speech span${result.speechSpans.length === 1 ? "" : "s"}. Checkpoint "Before auto-ducking" created.`;
        return jsonContent({
          version: result.version,
          checkpointId: result.checkpointId,
          duckTo: result.duckTo,
          speechSpanCount: result.speechSpans.length,
          summary,
          results: result.results,
          skipped: result.skipped,
          contextLite: contextLite(after),
        });
      }),
  );

  register(
    "fixAudio",
    "Clean up an asset's audio: run highpass (80Hz) + FFT denoise + loudnorm (−16 LUFS / −1.5 dBTP / 11 LRA) over the ORIGINAL audio and write a cleaned `fixed.m4a` variant recorded on the asset (`meta.audioFixedUrl`). The original file is untouched. To actually USE the cleaned track, set the timeline item's `useFixedAudio: true` via editProperties — the composition then plays the fixed audio in preview and export. Returns the measured integrated loudness and before/after noise floor.",
    {
      ...projectIdParam,
      assetId: z
        .string()
        .describe("Id of the audio (or video-with-audio) asset to clean up, e.g. `audio_1`."),
    },
    async (args: { projectId?: string; assetId: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const result = await fixAudioForAsset(pid, args.assetId);
        const s = result.stats;
        const summary =
          `Cleaned ${args.assetId} → fixed.m4a` +
          (s.integratedLufs != null ? ` · ${s.integratedLufs} LUFS` : "") +
          (s.noiseFloorDbBefore != null && s.noiseFloorDbAfter != null
            ? ` · noise floor ${s.noiseFloorDbBefore}→${s.noiseFloorDbAfter} dB`
            : "") +
          `. Set the item's useFixedAudio to play it.`;
        return jsonContent({
          assetId: args.assetId,
          audioFixedUrl: result.audioFixedUrl,
          stats: result.stats,
          summary,
        });
      }),
  );
}
