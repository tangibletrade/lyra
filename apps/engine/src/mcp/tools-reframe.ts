import { z } from "zod";
import {
  guard,
  jsonContent,
  resolveProjectId,
  loadProject,
  contextLite,
  type ToolResult,
} from "./helpers.js";
import { reframeProject } from "../ai/reframe.js";
import { currentMutationSourceKind } from "./mutation-context.js";

/**
 * Wave 13R auto-reframe MCP tool, in its own optional module (loaded by
 * `tools.ts` via `loadOptionalToolModules`, same flat-register pattern as the
 * beats/checkpoints/article/thumbnail/trend modules).
 *
 *   autoReframe — retarget the project's video items onto a target canvas
 *                 (e.g. 1080x1920 vertical) with subject tracking. Samples
 *                 frames, detects the subject per shot, and writes pan/scale
 *                 keyframes so the crop follows the subject. Non-destructive: a
 *                 "Before auto-reframe" checkpoint is taken first. Goes through
 *                 the same `reframeProject` service as the REST path, so an MCP
 *                 run is byte-identical to a UI run.
 *
 * NOTE: this does NOT resize the canvas — pass targetWidth/targetHeight for the
 * crop math. To also change the project canvas, call resizeCanvas separately (or
 * use the Resize popover's "Auto-reframe content" checkbox in the UI).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ReframeToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterReframeTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: ReframeToolHandler,
) => void;

export interface ReframeToolDeps {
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

export function registerReframeTools(
  register: RegisterReframeTool,
  _deps: ReframeToolDeps = {},
): void {
  void _deps;

  register(
    "autoReframe",
    "Auto-reframe (retarget) the project's VIDEO items onto a target canvas — e.g. a 16:9 source onto a 1080x1920 vertical canvas — keeping the SUBJECT in frame. Samples frames at 3fps, detects the subject per shot (person prioritized), and writes cover-scale + pan keyframes (transform.x, and transform.y when the source is taller) so the crop follows the subject. NON-DESTRUCTIVE: a 'Before auto-reframe' checkpoint is created before the ops land, and keyframes are merged. Provide targetWidth/targetHeight (the crop math target; defaults to the current canvas). Does NOT resize the canvas itself — call resizeCanvas first if you also want to change the project aspect. Optional itemIds to limit which video items are reframed.",
    {
      ...projectIdParam,
      targetWidth: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Target canvas width in px. Defaults to the project width."),
      targetHeight: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Target canvas height in px. Defaults to the project height."),
      itemIds: z
        .array(z.string())
        .optional()
        .describe("Limit to these video item ids. Defaults to all video items."),
    },
    async (args: {
      projectId?: string;
      targetWidth?: number;
      targetHeight?: number;
      itemIds?: string[];
    }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const project = await loadProject(pid);
        const targetWidth = args.targetWidth ?? project.width;
        const targetHeight = args.targetHeight ?? project.height;

        const result = await reframeProject(pid, {
          targetWidth,
          targetHeight,
          itemIds: args.itemIds,
          source: {
            kind: currentMutationSourceKind(),
            label: "autoReframe",
          },
        });

        const after = await loadProject(pid);
        const n = result.results.length;
        const summary =
          n === 0
            ? `No video items reframed${result.skipped.length ? ` (${result.skipped.length} skipped)` : ""}.`
            : `Auto-reframed ${n} video item${n === 1 ? "" : "s"} to ${targetWidth}x${targetHeight} (detector: ${result.results[0]?.detector}). Checkpoint "Before auto-reframe" created.`;

        return jsonContent({
          version: result.version,
          checkpointId: result.checkpointId,
          targetWidth,
          targetHeight,
          summary,
          results: result.results,
          skipped: result.skipped,
          contextLite: contextLite(after),
        });
      }),
  );
}
