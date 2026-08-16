import { z } from "zod";
import {
  guard,
  jsonContent,
  resolveProjectId,
  type ToolResult,
} from "./helpers.js";
import {
  visionIndexReport,
  reindexStaleVision,
  reindexAllStaleVision,
} from "../ai/reindex.js";

/**
 * MCP module — vision-index inspection and bulk re-indexing. Loaded by
 * `tools.ts` via `loadOptionalToolModules`. Absent module → no-op.
 *
 *   visionIndexStatus — read-only: how much of the library is searchable.
 *   reindexVision     — queue a re-index of assets whose embeddings came from
 *                       a superseded vision model.
 *
 * Exists because a vision-model change makes stored embeddings incomparable
 * rather than wrong, so affected assets go quietly unsearchable-by-vision
 * instead of failing loudly. An agent that sees degraded search needs a way to
 * both diagnose that and fix it.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type VisionToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterVisionTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: VisionToolHandler,
) => void;

export interface VisionToolDeps {
  [k: string]: unknown;
}

export function registerVisionTools(
  register: RegisterVisionTool,
  _deps: VisionToolDeps = {},
): void {
  void _deps;

  register(
    "visionIndexStatus",
    "Report how much of a project's visual library is searchable: how many assets carry frame embeddings from the ACTIVE vision model (fresh), how many are from a superseded model (stale — skipped by semantic visual search until re-indexed), and how many were never indexed. Read-only. Use this when searchProjectAssets returns fewer or worse visual hits than expected, or returns mode:'substring' — it distinguishes 'nothing matches' from 'the index is not usable'.",
    {
      projectId: z
        .string()
        .optional()
        .describe(
          "Target project id. Optional — falls back to the active project, or the sole project if only one exists.",
        ),
    },
    async (args: { projectId?: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const report = await visionIndexReport(pid);
        const summary =
          report.stale > 0
            ? `${report.stale} asset(s) indexed by a superseded model are NOT visually searchable. Run reindexVision to fix.`
            : report.unindexed > 0
              ? `All indexed assets are current; ${report.unindexed} have no embeddings at all (analysis never ran or failed).`
              : `All ${report.fresh} visual asset(s) are indexed by the active model.`;
        return jsonContent({ projectId: pid, ...report, summary });
      }),
  );

  register(
    "reindexVision",
    "Re-embed assets whose frame embeddings came from a superseded vision model, so they become visually searchable again. Queues the normal analysis job per asset — every other stage is skipped as already done, so this costs one frame-embedding pass and does NOT re-transcribe. Runs on the background AI queue: returns immediately with what was queued, not with finished work; poll visionIndexStatus to watch it drain. Pass allProjects:true after changing the vision model, which is the situation this exists for.",
    {
      projectId: z
        .string()
        .optional()
        .describe(
          "Target project id. Ignored when allProjects is true. Falls back to the active project, or the sole project if only one exists.",
        ),
      allProjects: z
        .boolean()
        .optional()
        .describe(
          "Sweep every project you own instead of one. Staleness is a property of the model change rather than of any single project, so this is usually what you want.",
        ),
      includeUnindexed: z
        .boolean()
        .optional()
        .describe(
          "Also queue assets that have no embeddings at all (analysis never ran or failed). Default false — those are a separate problem with their own recovery path, and folding them in turns this into a blanket retry.",
        ),
    },
    async (args: {
      projectId?: string;
      allProjects?: boolean;
      includeUnindexed?: boolean;
    }) =>
      guard(async () => {
        const opts = { includeUnindexed: args.includeUnindexed === true };

        if (args.allProjects) {
          const res = await reindexAllStaleVision(opts);
          return jsonContent({
            ...res,
            summary:
              res.totalQueued === 0
                ? `Nothing to re-index — every project is current on ${res.activeModel}.`
                : `Queued ${res.totalQueued} asset(s) across ${res.projects.length} project(s) for re-indexing on ${res.activeModel}. Poll visionIndexStatus.`,
          });
        }

        const pid = await resolveProjectId(args.projectId);
        const res = await reindexStaleVision(pid, opts);
        return jsonContent({
          projectId: pid,
          ...res,
          summary:
            res.queued.length === 0
              ? `Nothing queued — ${res.fresh} asset(s) already current on ${res.activeModel}${res.alreadyQueued.length ? `, ${res.alreadyQueued.length} already in flight` : ""}.`
              : `Queued ${res.queued.length} asset(s) for re-indexing on ${res.activeModel}. Poll visionIndexStatus.`,
        });
      }),
  );
}
