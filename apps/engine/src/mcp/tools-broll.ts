import { z } from "zod";
import {
  guard,
  jsonContent,
  resolveProjectId,
  loadProject,
  type ToolResult,
} from "./helpers.js";
import { listAssets as dbListAssets } from "../db/repo.js";
import { suggestBroll } from "../ai/broll.js";

/**
 * Wave 16-Q1 b-roll MCP tool, in its own optional module (loaded by `tools.ts`
 * via `loadOptionalToolModules`, same flat-register pattern as the
 * reframe/beats/stock modules).
 *
 *   suggestBroll — for a chosen VIDEO item's transcript utterances, rank library
 *                  assets (image/video already uploaded to the project) to place
 *                  as b-roll. Cross-modal: each utterance is CLIP-text embedded
 *                  (vs library frames) AND MiniLM embedded (vs library utterance
 *                  embeddings), blended with tag overlap. Read-only — the agent
 *                  then places picks with addMedia at the utterance time on an
 *                  overlay track (2–4s). Same service the REST
 *                  `POST /:id/suggest-broll` path uses.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BrollToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterBrollTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: BrollToolHandler,
) => void;

export interface BrollToolDeps {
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

export function registerBrollTools(
  register: RegisterBrollTool,
  _deps: BrollToolDeps = {},
): void {
  void _deps;

  register(
    "suggestBroll",
    "Suggest B-ROLL for a video item's spoken utterances. For the chosen VIDEO item (itemId), each transcript utterance is matched (cross-modal: CLIP-text vs library frames + MiniLM text similarity + tag overlap) against the project's OTHER image/video assets. Returns, per utterance, {utterance, timelineTime, timelineEnd, suggestions:[{assetId, filename, frameT, score, via, thumbUrl}]} ranked best-first. READ-ONLY: to place a pick, call addMedia with that assetId, start=timelineTime, on an overlay track for ~2–4s (optionally autoReframe if vertical). Requires the item's backing asset to have a transcript and candidate assets to have analysis (CLIP frames/tags); returns an empty list otherwise (never errors).",
    {
      ...projectIdParam,
      itemId: z
        .string()
        .describe("The video item whose utterances drive the suggestions."),
      perUtterance: z
        .number()
        .int()
        .positive()
        .max(12)
        .optional()
        .describe("Max suggestions per utterance (default 4)."),
    },
    async (args: {
      projectId?: string;
      itemId: string;
      perUtterance?: number;
    }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const project = await loadProject(pid);
        const assets = await dbListAssets(pid);
        const result = await suggestBroll(
          project,
          assets,
          args.itemId,
          args.perUtterance ?? 4,
        );
        const total = result.results.reduce(
          (n, r) => n + r.suggestions.length,
          0,
        );
        return jsonContent({
          ...result,
          summary:
            result.results.length === 0
              ? `No utterances found on ${args.itemId} (needs a transcript).`
              : `${total} b-roll suggestion(s) across ${result.results.length} utterance(s)${result.semantic ? "" : " (tag-only — no embeddings available)"}.`,
        });
      }),
  );
}
