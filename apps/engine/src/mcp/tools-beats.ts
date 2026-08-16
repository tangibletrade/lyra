import { z } from "zod";
import { findItem, type Project } from "@lyra/timeline";
import {
  guard,
  jsonContent,
  resolveProjectId,
  loadProject,
  contextLite,
  newItemIds,
  type ToolResult,
} from "./helpers.js";
import { applyOps, type OpSpec } from "../services/apply-ops.js";
import { getAsset, listAssets, updateAsset } from "../db/repo.js";
import { toAssetJson } from "../media/asset-json.js";
import { broadcast } from "../ws.js";
import { analyzeBeatsFile } from "../ai/beats.js";
import { MEDIA_DIR } from "../paths.js";
import { resolve } from "node:path";
import { currentMutationSourceKind } from "./mutation-context.js";

/**
 * Wave 12B beat-sync MCP tools, in their own optional module (loaded by
 * `tools.ts` via `loadOptionalToolModules`, same flat-register pattern as the
 * other four modules).
 *
 *   analyzeBeats — (re)run onset/beat detection on an audio/video asset and
 *                  persist meta.beats (bpm, offset, beats[], onsets[]).
 *   cutToBeats   — build a beat-aligned montage: place video segments so every
 *                  cut lands on the audio item's beat grid. One ops batch.
 *
 * Both go through the same shared services (`analyzeBeatsFile`, `applyOps`) as
 * the REST paths, so an MCP run is byte-identical to a UI/REST run.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BeatToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterBeatTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: BeatToolHandler,
) => void;

export interface BeatToolDeps {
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

/** Map an asset's originalUrl (`/media/{p}/{a}/original.ext`) to a real path. */
function originalPathForAsset(originalUrl: string): string | null {
  const prefix = "/media/";
  if (!originalUrl.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, originalUrl.slice(prefix.length));
}

interface AudioItemLike {
  id: string;
  type: string;
  start: number;
  end: number;
  assetId?: string;
  trimStart?: number;
}

/**
 * Convert an asset's source-time beat grid into TIMELINE-time beats that fall
 * within the placed audio item's visible span. A source beat `b` maps to
 * `b - item.trimStart + item.start`; we keep only beats inside [start, end].
 */
function timelineBeatsForItem(
  item: AudioItemLike,
  assetBeats: number[],
): number[] {
  const trimStart = item.trimStart ?? 0;
  const out: number[] = [];
  for (const b of assetBeats) {
    const t = b - trimStart + item.start;
    if (t >= item.start - 1e-6 && t <= item.end + 1e-6) out.push(t);
  }
  return out.sort((a, b) => a - b);
}

export function registerBeatTools(
  register: RegisterBeatTool,
  _deps: BeatToolDeps = {},
): void {
  void _deps;

  /* ------------------------------- markers -------------------------------
   * Timeline ruler pins (Vyra parity: add/rename/manage markers). These live
   * in this beat-sync module purely because MCP module registration is
   * centralized in tools.ts (owned by editor-state) and this is the closest
   * existing "time positions on the ruler" module — not because markers are
   * conceptually beat-related.
   */
  register(
    "listMarkers",
    "List all timeline markers (ruler pins) on the project, sorted by time. Markers flag moments of interest (e.g. 'hook', 'beat drop') for navigation/annotation — they never affect playback or render.",
    { ...projectIdParam },
    async (args: { projectId?: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const project = await loadProject(pid);
        return jsonContent({ markers: project.markers });
      }),
  );

  register(
    "addMarker",
    "Add a marker (ruler pin) at a given timeline time, with an optional label and color. Returns the new marker id (`marker_N`). Undoable via the standard ops undo stack.",
    {
      ...projectIdParam,
      time: z.number().nonnegative().describe("Timeline time in seconds for the marker."),
      label: z.string().optional().describe("Optional label shown on the pin, e.g. 'hook'."),
      color: z.string().optional().describe("Optional CSS color for the pin."),
    },
    async (args: { projectId?: string; time: number; label?: string; color?: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const { version, project } = await applyOps(
          pid,
          [{ op: "addMarker", args: { time: args.time, label: args.label, color: args.color } }],
          { source: { kind: currentMutationSourceKind(), label: "addMarker" } },
        );
        return jsonContent({ version, markers: project.markers });
      }),
  );

  register(
    "renameMarker",
    "Rename an existing timeline marker's label.",
    {
      ...projectIdParam,
      markerId: z.string().describe("Marker id to rename, e.g. 'marker_1'."),
      label: z.string().describe("New label text."),
    },
    async (args: { projectId?: string; markerId: string; label: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const { version, project } = await applyOps(
          pid,
          [{ op: "renameMarker", args: { markerId: args.markerId, label: args.label } }],
          { source: { kind: currentMutationSourceKind(), label: "renameMarker" } },
        );
        return jsonContent({ version, markers: project.markers });
      }),
  );

  register(
    "moveMarker",
    "Move an existing timeline marker to a new time.",
    {
      ...projectIdParam,
      markerId: z.string().describe("Marker id to move, e.g. 'marker_1'."),
      time: z.number().nonnegative().describe("New timeline time in seconds."),
    },
    async (args: { projectId?: string; markerId: string; time: number }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const { version, project } = await applyOps(
          pid,
          [{ op: "moveMarker", args: { markerId: args.markerId, time: args.time } }],
          { source: { kind: currentMutationSourceKind(), label: "moveMarker" } },
        );
        return jsonContent({ version, markers: project.markers });
      }),
  );

  register(
    "deleteMarker",
    "Delete a timeline marker (ruler pin).",
    {
      ...projectIdParam,
      markerId: z.string().describe("Marker id to delete, e.g. 'marker_1'."),
    },
    async (args: { projectId?: string; markerId: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const { version, project } = await applyOps(
          pid,
          [{ op: "deleteMarker", args: { markerId: args.markerId } }],
          { source: { kind: currentMutationSourceKind(), label: "deleteMarker" } },
        );
        return jsonContent({ version, markers: project.markers });
      }),
  );

  /* ------------------------------ analyzeBeats --------------------------- */
  register(
    "analyzeBeats",
    "Detect tempo, beat grid, downbeats, and onsets for an AUDIO or video-with-audio asset. Uses the beat_this learned tracker when the optional Python sidecar is installed (real downbeats, holds tempo through drift/rubato), else the built-in spectral-flux DSP (downbeats assumed 4/4 — check `downbeatsEstimated`). Persists meta.beats {bpm, offset, beats[], onsets[], downbeats[], source} and returns it. Use before cutToBeats, or to refresh a stale grid. Beats drive the timeline 'Snap to beats' toggle and the beat ticks on audio clips. Prefer cutting on downbeats for montage — beat-rate cuts read as busy.",
    {
      ...projectIdParam,
      assetId: z.string().describe("Audio or video asset id to analyze."),
    },
    async (args: { projectId?: string; assetId: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const asset = await getAsset(pid, args.assetId);
        if (!asset) throw new Error(`ASSET_NOT_FOUND: ${args.assetId}`);
        const hasAudio =
          asset.kind === "audio" ||
          (asset.kind === "video" && asset.hasAudio !== false);
        if (!hasAudio) {
          throw new Error(
            `UNSUPPORTED: analyzeBeats requires an audio or video-with-audio asset (got ${asset.kind})`,
          );
        }
        const input = originalPathForAsset(asset.originalUrl);
        if (!input) throw new Error("NO_SOURCE: asset has no resolvable file");
        const result = await analyzeBeatsFile(input, asset.duration);
        asset.beats = result ?? undefined;
        asset.analysis = {
          ...(asset.analysis ?? {}),
          beats: result ? "done" : "skipped",
        };
        await updateAsset(asset);
        broadcast(pid, {
          type: "asset:update",
          projectId: pid,
          asset: toAssetJson(asset),
        });
        return jsonContent({
          assetId: args.assetId,
          beats: result,
          summary: result
            ? `Detected ${result.bpm} BPM via ${result.source ?? "dsp"} (${result.beats.length} beats, ${result.downbeats?.length ?? 0} downbeats${result.downbeatsEstimated ? ", assumed 4/4" : ""}, ${result.onsets.length} onsets).`
            : "No beats detected (silent or too short).",
        });
      }),
  );

  /* ------------------------------ cutToBeats ----------------------------- */
  register(
    "cutToBeats",
    "Build a beat-synced montage over a placed AUDIO item: cut the supplied videos so every cut lands on the audio's beat grid. Requires the audio item to already have a beat grid (run analyzeBeats or upload analysis first). Each segment spans `everyNBeats` beats. trimStrategy 'sequential' fills videos in order across the timeline; 'spread' distributes videos round-robin. Places video items in ONE ops batch — checkpointable/undoable. Provide videoAssetIds (defaults to all ready video assets).",
    {
      ...projectIdParam,
      audioItemId: z
        .string()
        .describe("Timeline item id of the placed audio/music item to sync to."),
      videoAssetIds: z
        .array(z.string())
        .optional()
        .describe("Video asset ids to montage. Defaults to all ready video assets."),
      everyNBeats: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Beats per video segment (cut every N beats). Default 4."),
      trimStrategy: z
        .enum(["spread", "sequential"])
        .optional()
        .describe(
          "'sequential' (default): videos placed in order, cycling. 'spread': videos distributed round-robin across segments.",
        ),
      grid: z
        .enum(["beats", "downbeats"])
        .optional()
        .describe(
          "Which grid to cut against. 'beats' (default) is every beat; 'downbeats' is bar starts — musically stronger cut points, and detected properly when analyzeBeats ran on the beat_this backend. With 'downbeats', everyNBeats counts bars.",
        ),
      trackId: z
        .string()
        .optional()
        .describe("Target video track id. Defaults to the topmost video track (auto-created)."),
    },
    async (args: {
      projectId?: string;
      audioItemId: string;
      videoAssetIds?: string[];
      everyNBeats?: number;
      trimStrategy?: "spread" | "sequential";
      grid?: "beats" | "downbeats";
      trackId?: string;
    }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const project = await loadProject(pid);

        const found = findItem(project, args.audioItemId);
        if (!found) throw new Error(`ITEM_NOT_FOUND: ${args.audioItemId}`);
        const audioItem = found.item as unknown as AudioItemLike;
        if (audioItem.type !== "audio") {
          throw new Error(
            `INVALID_ARGS: audioItemId must reference an audio item (got ${audioItem.type})`,
          );
        }
        if (!audioItem.assetId) {
          throw new Error("INVALID_ARGS: audio item has no assetId");
        }

        const audioAsset = await getAsset(pid, audioItem.assetId);
        if (!audioAsset) throw new Error(`ASSET_NOT_FOUND: ${audioItem.assetId}`);
        const wantDownbeats = args.grid === "downbeats";
        // Fall back to the beat grid when downbeats were asked for but none
        // were detected — a cut on beats is better than an error.
        const sourceGrid =
          wantDownbeats && (audioAsset.beats?.downbeats?.length ?? 0) >= 2
            ? audioAsset.beats!.downbeats!
            : audioAsset.beats?.beats;
        if (!sourceGrid || sourceGrid.length < 2) {
          throw new Error(
            "NO_BEATS: audio asset has no beat grid. Run analyzeBeats on it first.",
          );
        }

        const beats = timelineBeatsForItem(audioItem, sourceGrid);
        if (beats.length < 2) {
          throw new Error(
            "NO_BEATS_IN_SPAN: no beat grid falls within the audio item's span.",
          );
        }

        const everyN = args.everyNBeats ?? 4;
        const strategy = args.trimStrategy ?? "sequential";

        // Segment boundaries: take every everyN-th beat as a cut point.
        const cuts: number[] = [];
        for (let i = 0; i < beats.length; i += everyN) cuts.push(beats[i]!);
        // Ensure the final segment closes at the last beat / audio end.
        const lastBeat = beats[beats.length - 1]!;
        if (cuts[cuts.length - 1]! < lastBeat) cuts.push(lastBeat);
        // Build [start,end) segments from adjacent cut points.
        const segments: Array<{ start: number; end: number }> = [];
        for (let i = 0; i + 1 < cuts.length; i++) {
          const start = cuts[i]!;
          const end = cuts[i + 1]!;
          if (end - start > 0.01) segments.push({ start, end });
        }
        if (segments.length === 0) {
          throw new Error("NO_SEGMENTS: not enough beats to form segments.");
        }

        // Resolve the pool of video assets.
        const allAssets = await listAssets(pid);
        const videoAssets = (
          args.videoAssetIds && args.videoAssetIds.length > 0
            ? args.videoAssetIds.map((id) => {
                const a = allAssets.find((x) => x.id === id);
                if (!a) throw new Error(`ASSET_NOT_FOUND: ${id}`);
                if (a.kind !== "video")
                  throw new Error(`INVALID_ARGS: ${id} is not a video`);
                return a;
              })
            : allAssets.filter((a) => a.kind === "video" && a.status === "ready")
        );
        if (videoAssets.length === 0) {
          throw new Error("NO_VIDEOS: no video assets available to montage.");
        }

        // Assign a video to each segment.
        //  - sequential: seg i → video (i % N), each video's playhead advances
        //    so consecutive segments from the same clip continue in source.
        //  - spread: round-robin identical to sequential for assignment, but
        //    each segment starts from the clip head (fresh look every cut).
        const sourceCursor = new Map<string, number>();
        const ops: OpSpec[] = [];
        segments.forEach((seg, idx) => {
          const asset = videoAssets[idx % videoAssets.length]!;
          const segDur = seg.end - seg.start;
          const assetDur = asset.duration ?? segDur;
          let trimStart: number;
          if (strategy === "sequential") {
            const cur = sourceCursor.get(asset.id) ?? 0;
            // Wrap if we'd run past the source.
            trimStart = cur + segDur > assetDur ? 0 : cur;
            sourceCursor.set(asset.id, trimStart + segDur);
          } else {
            trimStart = 0; // spread: always from the head
          }
          const trimEnd = Math.min(assetDur, trimStart + segDur);
          const item: Record<string, unknown> = {
            type: "video",
            assetId: asset.id,
            start: Math.round(seg.start * 1000) / 1000,
            end: Math.round((seg.start + (trimEnd - trimStart)) * 1000) / 1000,
            trimStart: Math.round(trimStart * 1000) / 1000,
            trimEnd: Math.round(trimEnd * 1000) / 1000,
          };
          ops.push({ op: "addItem", args: { item, trackId: args.trackId } });
        });

        const before = project;
        const { project: after, version } = await applyOps(pid, ops, {
          source: {
            kind: currentMutationSourceKind(),
            label: `cutToBeats (${ops.length} segments)`,
          },
        });
        const affectedItemIds = newItemIds(before, after);
        return jsonContent({
          version,
          summary: `Beat-synced montage: ${ops.length} cuts across ${segments.length} segments at ${audioAsset.beats?.bpm ?? "?"} BPM (every ${everyN} beat${everyN === 1 ? "" : "s"}, ${strategy}).`,
          bpm: audioAsset.beats?.bpm,
          everyNBeats: everyN,
          trimStrategy: strategy,
          cutTimes: segments.map((s) => Math.round(s.start * 1000) / 1000),
          affectedItemIds,
          contextLite: contextLite(after),
        });
      }),
  );
}
