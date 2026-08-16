import { z } from "zod";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  guard,
  resolveProjectId,
  loadProject,
  mutationResult,
  requireItem,
  type ToolResult,
} from "./helpers.js";
import { applyOps } from "../services/apply-ops.js";
import { currentMutationSourceKind } from "./mutation-context.js";
import { getAsset, type AssetMeta } from "../db/repo.js";
import { runFfmpeg } from "../media/ffmpeg.js";
import { MEDIA_DIR } from "../paths.js";
import { segment as sam2Segment, type Sam2Prompt } from "../ai/sam2.js";
import {
  trackMask as runTrackMask,
  DEFAULT_SAMPLES_PER_SEC,
  DEFAULT_MAX_SAMPLES,
  DEFAULT_POINT_COUNT,
  HARD_CAP_SAMPLES,
} from "../ai/mask-track.js";

/**
 * SAM2 smart-mask MCP tool (SAM2-SPEC.md). This file owns the timeline/agent
 * surface only — frame extraction, prompt construction, and writing the
 * result through the shared `setMask` op via `applyOps`, same path as every
 * other MCP mutation.
 *
 * INTEGRATION FIX (verification pass): this file originally called a
 * `segmentFrame(framePath, {text})` that does not exist on the real
 * `ai/sam2.ts` (it was written by a parallel agent against a *documented*
 * shape before the real module landed). The module that actually landed
 * exports `segment(framePath, prompt: Sam2Prompt, opts)` where `Sam2Prompt`
 * is `{kind:"point", point}` or `{kind:"box", box}` — no text field — and
 * returns `{points, score, areaFraction} | null` with `points` **already** a
 * normalized simplified polygon (it calls `ai/mask-contour.ts#maskToPolygon`
 * internally). The old `pickExport`/candidate-name machinery and the second
 * "contour" step it drove were dead weight once the real shape was known;
 * this file now imports `segment` directly and uses its output as-is.
 *
 * NO TEXT GROUNDING EXISTS: `ai/sam2.ts` documents that SamExporter's split
 * ONNX graphs have no text-encoder input at all — only point/box prompts.
 * There is no model in this codebase that turns a text phrase into a point
 * (that would be a new grounding step, explicitly out of scope per
 * SAM2-SPEC.md). So `prompt` here is NOT used for grounding — it only labels
 * the mask/result for the user. The actual prompt point defaults to the
 * frame's center (typical framing for a talking-head/vlog subject); callers
 * who need a different region should use `point`/`box` args instead of
 * relying on `prompt` text to locate anything. This limitation is stated in
 * the tool description below — do not remove that caveat.
 *
 * TRACKING: `smartMask` itself still places a single-frame mask only (see its
 * own description below) — for a moving subject, use the `trackMask` tool
 * instead, which writes a `Mask.pointTrack` (packages/timeline/src/schema.ts)
 * that `interpolateMaskPoints`/`maskStyle` (packages/compositions render-item)
 * animates across time. `trackMask` is per-frame re-prompting seeded by each
 * frame's contour centroid, NOT real SAM2 video propagation — see
 * `ai/mask-track.ts`'s header for the precise limits.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MaskToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterMaskTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: MaskToolHandler,
) => void;

export interface MaskToolDeps {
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

/** Path a path-mask contour is decimated to before it reaches setMask's own cap (see ops.ts). */
const DEFAULT_MAX_POINTS = 100;

/* ------------------------------ asset paths ------------------------------- */

/** Map an asset's originalUrl (`/media/{p}/{a}/original.ext`) to a real path. */
function originalPathFor(asset: AssetMeta): string | null {
  const prefix = "/media/";
  if (!asset.originalUrl.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, asset.originalUrl.slice(prefix.length));
}

export function registerMaskTools(
  register: RegisterMaskTool,
  _deps: MaskToolDeps = {},
): void {
  void _deps;

  register(
    "smartMask",
    "Place a SAM2-segmented MASK on a subject in a single sampled frame of a video/image item, writing it as a \"path\" mask via setMask (feather/inversion apply normally afterward). `prompt` is a human-readable label for the result only — this build has NO text-to-region grounding (SAM2's ONNX export exposes only point/box prompts, no text tower), so it does not locate the subject from the words. Pass `point` ({x,y} normalized 0..1) or `box` ({x0,y0,x1,y1} normalized 0..1) to say where the subject actually is; without either, it defaults to a single positive click at the frame center, which only works when the subject is already centered (e.g. a typical talking-head/vlog frame). SINGLE FRAME ONLY: this tool places one static contour and does not follow a moving subject. For a moving shot, use the `trackMask` tool instead, which samples multiple frames and writes an animated `pointTrack` that follows the subject over a time window. Video and image items only.",
    {
      ...projectIdParam,
      itemId: z.string().describe("Video or image item to mask."),
      prompt: z
        .string()
        .min(1)
        .describe(
          "Human-readable label for the subject (e.g. \"the person on the left\") — NOT used for grounding, see tool description.",
        ),
      point: z
        .object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
        .optional()
        .describe("Normalized 0..1 point on the subject. Defaults to frame center if omitted and no box is given."),
      box: z
        .object({
          x0: z.number().min(0).max(1),
          y0: z.number().min(0).max(1),
          x1: z.number().min(0).max(1),
          y1: z.number().min(0).max(1),
        })
        .optional()
        .describe("Normalized 0..1 box around the subject (x0<x1, y0<y1). Takes precedence over `point` if both given."),
      time: z
        .number()
        .nonnegative()
        .optional()
        .describe(
          "Timeline second (within the item's [start,end) window) to sample the frame at. Defaults to the item's start. Ignored for image items.",
        ),
      maxPoints: z
        .number()
        .int()
        .positive()
        .max(200)
        .optional()
        .describe(`Cap on contour points (default ${DEFAULT_MAX_POINTS}, hard cap 200 — see setMask).`),
    },
    async (args: {
      projectId?: string;
      itemId: string;
      prompt: string;
      point?: { x: number; y: number };
      box?: { x0: number; y0: number; x1: number; y1: number };
      time?: number;
      maxPoints?: number;
    }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const project = await loadProject(pid);
        const item = requireItem(project, args.itemId) as {
          type: string;
          assetId?: string;
          start: number;
          end: number;
          trimStart?: number;
        };

        if (item.type !== "video" && item.type !== "image") {
          throw new Error(
            `UNSUPPORTED_ITEM_TYPE: smartMask supports video/image items only (got ${item.type}).`,
          );
        }
        if (!item.assetId) {
          throw new Error(`ASSET_NOT_FOUND: item ${args.itemId} has no backing asset.`);
        }
        const asset = await getAsset(pid, item.assetId);
        if (!asset) throw new Error(`ASSET_NOT_FOUND: ${item.assetId}`);
        const srcPath = originalPathFor(asset);
        if (!srcPath) throw new Error(`ASSET_PATH_UNRESOLVED: ${item.assetId}`);

        let framePath = srcPath;
        let tmpDir: string | null = null;
        const timelineT = args.time ?? item.start;
        if (timelineT < item.start || timelineT >= item.end) {
          throw new Error(
            `TIME_OUT_OF_BOUNDS: ${timelineT}s is outside item ${args.itemId}'s window [${item.start}, ${item.end}).`,
          );
        }

        try {
          if (item.type === "video") {
            const sourceT = Math.max(0, item.trimStart ?? 0) + (timelineT - item.start);
            tmpDir = await mkdtemp(join(tmpdir(), "lyra-smartmask-"));
            framePath = join(tmpDir, "frame.png");
            await runFfmpeg([
              "-ss",
              sourceT.toFixed(3),
              "-i",
              srcPath,
              "-frames:v",
              "1",
              framePath,
            ]);
          }

          const prompt: Sam2Prompt = args.box
            ? { kind: "box", box: args.box }
            : { kind: "point", point: args.point ?? { x: 0.5, y: 0.5 }, label: 1 };

          const segResult = await sam2Segment(framePath, prompt, {
            maxPoints: args.maxPoints ?? DEFAULT_MAX_POINTS,
          });
          if (!segResult || !Array.isArray(segResult.points) || segResult.points.length < 3) {
            throw new Error(
              `SMART_MASK_EMPTY: SAM2 found no region above threshold for "${args.prompt}" at ${timelineT}s on ${args.itemId}.`,
            );
          }
          const points = segResult.points;

          const maskDoc = {
            shape: "path" as const,
            points,
            feather: 0,
            inverted: false,
            keyframes: [],
          };

          const { project: after, version } = await applyOps(
            pid,
            [{ op: "setMask", args: { itemId: args.itemId, mask: maskDoc } }],
            {
              source: { kind: currentMutationSourceKind(), label: "smartMask" },
            },
          );

          return mutationResult(
            after,
            version,
            `Masked "${args.prompt}" on ${args.itemId} at ${timelineT.toFixed(2)}s (${points.length} points). Single frame only — if the subject moves, use trackMask instead of re-running smartMask at another time.`,
            [args.itemId],
          );
        } finally {
          if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }),
  );

  register(
    "trackMask",
    `Place a SAM2-segmented MASK on a subject and TRACK it moving across a time window, writing an animated "path" mask (setMask with a pointTrack — packages/timeline/src/schema.ts) that follows the subject frame to frame instead of staying static. \`prompt\` is a human-readable label only, same no-text-grounding caveat as smartMask: pass \`point\` or \`box\` (normalized 0..1) to seed the FIRST sampled frame; it defaults to frame center if omitted. HOW IT ACTUALLY TRACKS (read before relying on this for hard cases): this is per-frame re-prompting, NOT real SAM2 video propagation — the memory-encoder/memory-attention graphs that make SAM2 a video tracker are not part of this build's model export. Each sampled frame after the first is independently re-segmented, seeded by the PREVIOUS frame's contour centroid (with a fallback for concave silhouettes). It degrades on fast motion, occlusion, or a subject leaving and re-entering frame — a static or slow, unoccluded subject tracks well; do not expect it to reacquire a subject it lost. Cost is inherent (the vision encoder reruns per sampled frame), so it's bounded: \`samplesPerSec\` (default ${DEFAULT_SAMPLES_PER_SEC}), \`maxSamples\` (default ${DEFAULT_MAX_SAMPLES}, hard cap ${HARD_CAP_SAMPLES}). A failed segmentation on one frame is skipped, not fatal — the resulting track may have gaps, which the renderer bridges by holding/lerping across them. Video items only (a still image has nothing to track).`,
    {
      ...projectIdParam,
      itemId: z.string().describe("Video item to track a mask on."),
      prompt: z
        .string()
        .min(1)
        .describe(
          "Human-readable label for the subject (e.g. \"the person on the left\") — NOT used for grounding, see tool description.",
        ),
      point: z
        .object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
        .optional()
        .describe("Normalized 0..1 point on the subject, used to seed the FIRST sampled frame only. Defaults to frame center if omitted and no box is given."),
      box: z
        .object({
          x0: z.number().min(0).max(1),
          y0: z.number().min(0).max(1),
          x1: z.number().min(0).max(1),
          y1: z.number().min(0).max(1),
        })
        .optional()
        .describe("Normalized 0..1 box around the subject (x0<x1, y0<y1), used to seed the FIRST sampled frame only. Takes precedence over `point` if both given."),
      startTime: z
        .number()
        .nonnegative()
        .optional()
        .describe("Timeline second (within the item's [start,end) window) the tracking window begins at. Defaults to the item's start."),
      duration: z
        .number()
        .positive()
        .optional()
        .describe("Length of the tracking window in seconds. Defaults to the remainder of the item (clamped to item end), capped so samplesPerSec * duration doesn't exceed maxSamples."),
      samplesPerSec: z
        .number()
        .positive()
        .max(10)
        .optional()
        .describe(`Frames sampled per second within the window. Default ${DEFAULT_SAMPLES_PER_SEC}.`),
      maxSamples: z
        .number()
        .int()
        .positive()
        .max(HARD_CAP_SAMPLES)
        .optional()
        .describe(`Max frames sampled (bounds cost — each is a full vision-encoder pass). Default ${DEFAULT_MAX_SAMPLES}, hard cap ${HARD_CAP_SAMPLES}.`),
      pointCount: z
        .number()
        .int()
        .min(8)
        .max(128)
        .optional()
        .describe(`Fixed contour point count every sample carries (required for animation to lerp correctly). Default ${DEFAULT_POINT_COUNT}.`),
    },
    async (args: {
      projectId?: string;
      itemId: string;
      prompt: string;
      point?: { x: number; y: number };
      box?: { x0: number; y0: number; x1: number; y1: number };
      startTime?: number;
      duration?: number;
      samplesPerSec?: number;
      maxSamples?: number;
      pointCount?: number;
    }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const project = await loadProject(pid);
        const item = requireItem(project, args.itemId) as {
          type: string;
          assetId?: string;
          start: number;
          end: number;
          trimStart?: number;
        };

        if (item.type !== "video") {
          throw new Error(
            `UNSUPPORTED_ITEM_TYPE: trackMask supports video items only (got ${item.type}) — a still image has nothing to track.`,
          );
        }
        if (!item.assetId) {
          throw new Error(`ASSET_NOT_FOUND: item ${args.itemId} has no backing asset.`);
        }
        const asset = await getAsset(pid, item.assetId);
        if (!asset) throw new Error(`ASSET_NOT_FOUND: ${item.assetId}`);
        const srcPath = originalPathFor(asset);
        if (!srcPath) throw new Error(`ASSET_PATH_UNRESOLVED: ${item.assetId}`);

        const windowStart = args.startTime ?? item.start;
        if (windowStart < item.start || windowStart >= item.end) {
          throw new Error(
            `TIME_OUT_OF_BOUNDS: ${windowStart}s is outside item ${args.itemId}'s window [${item.start}, ${item.end}).`,
          );
        }
        const maxDuration = item.end - windowStart;
        const durationSec = Math.min(args.duration ?? maxDuration, maxDuration);
        if (durationSec <= 0) {
          throw new Error(`TIME_OUT_OF_BOUNDS: no time remains after ${windowStart}s in item ${args.itemId}.`);
        }

        const sourceStart = Math.max(0, item.trimStart ?? 0) + (windowStart - item.start);
        const itemLocalStart = windowStart - item.start;

        const initialPrompt: Sam2Prompt = args.box
          ? { kind: "box", box: args.box }
          : { kind: "point", point: args.point ?? { x: 0.5, y: 0.5 }, label: 1 };

        const result = await runTrackMask({
          srcPath,
          sourceStart,
          itemLocalStart,
          durationSec,
          initialPrompt,
          samplesPerSec: args.samplesPerSec,
          maxSamples: args.maxSamples,
          pointCount: args.pointCount,
        });

        if (result.samples.length < 2) {
          throw new Error(
            `TRACK_MASK_INSUFFICIENT: only ${result.samples.length} of ${result.attempted} sampled frame(s) segmented for "${args.prompt}" on ${args.itemId} — not enough to build a track. Try a clearer point/box prompt or a shorter/different window.`,
          );
        }

        const pointTrack = result.samples.map((s) => ({
          time: s.time,
          points: s.points,
          easing: "linear" as const,
        }));
        const maskDoc = {
          shape: "path" as const,
          points: result.samples[0]!.points, // authoritative static fallback for readers that don't animate
          feather: 0,
          inverted: false,
          keyframes: [],
          pointTrack,
        };

        const { project: after, version } = await applyOps(
          pid,
          [{ op: "setMask", args: { itemId: args.itemId, mask: maskDoc } }],
          {
            source: { kind: currentMutationSourceKind(), label: "trackMask" },
          },
        );

        const skipped = result.attempted - result.samples.length;
        return mutationResult(
          after,
          version,
          `Tracked "${args.prompt}" on ${args.itemId} across ${durationSec.toFixed(2)}s from ${windowStart.toFixed(2)}s (${result.samples.length} of ${result.attempted} sampled frames used, ${skipped} skipped, ${result.pointCount} points/sample). Per-frame re-prompting, not real SAM2 video propagation — see trackMask's tool description for when this degrades.`,
          [args.itemId],
        );
      }),
  );
}
