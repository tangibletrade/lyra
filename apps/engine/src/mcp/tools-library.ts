import { z } from "zod";
import { guard, jsonContent, type ToolResult } from "./helpers.js";
import { listProjects, listAssets, type AssetMeta } from "../db/repo.js";
import { semanticSearch } from "../ai/search.js";

/**
 * MCP module — library-wide semantic search. Loaded from index.ts (not
 * tools.ts's `loadOptionalToolModules`, to keep this item's edits inside its
 * own files) via `registerExtraTools`, so it lands on both the MCP surface and
 * the in-app chat loop exactly like the other optional modules.
 *
 *   searchLibrary — the same visual+transcript scoring as searchProjectAssets
 *                   (ai/search.ts), run over every project the caller owns
 *                   instead of one.
 *
 * Ownership: `listProjects`/`listAssets` are the owner-scoped repo reads (ALS
 * — see db/repo.ts) — deliberately NOT the `*Unscoped` variants that exist
 * only for the render queue's background jobs. Using those here would turn a
 * search box into a way to read another account's assets, which is exactly
 * the hazard the ownership choke point exists to close.
 *
 * Staleness: `semanticSearch` already excludes frames from a superseded
 * vision model per asset (`visionFramesUsable`, ai/vision.ts) rather than
 * scoring them against a query embedded by the current model — pooling
 * assets from many projects doesn't change that; each asset is still checked
 * independently, so an asset embedded by an old model is skipped project by
 * project exactly like it would be searching that project alone.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type LibraryToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterLibraryTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: LibraryToolHandler,
) => void;

export interface LibraryToolDeps {
  [k: string]: unknown;
}

export function registerLibraryTools(
  register: RegisterLibraryTool,
  _deps: LibraryToolDeps = {},
): void {
  void _deps;

  register(
    "searchLibrary",
    "Semantic search across EVERY project you own — not just one. Same CLIP visual + MiniLM transcript blend as searchProjectAssets, merged and ranked across your whole library so you can pull a moment from any video you've ever uploaded. Returns {projectId, assetId, matchType:'visual'|'transcript'|'substring', score, timestamp?, snippet?, thumbUrl?} per result. Assets whose frame embeddings came from a superseded vision model are excluded from visual scoring (not mis-scored) — see visionIndexStatus/reindexVision if results look thin.",
    {
      query: z.string(),
      limit: z
        .number()
        .int()
        .positive()
        .max(50)
        .optional()
        .describe("Max results across the whole library (default 12)."),
    },
    async ({ query, limit }: { query: string; limit?: number }) =>
      guard(async () => {
        // Owner-scoped by construction: listProjects() only returns projects
        // the current ALS user owns, and listAssets(id) re-checks ownership
        // of that project on every call — so there is no path here that can
        // surface another user's footage even if a caller passed a foreign id
        // (they can't; there's no id param to pass).
        const projects = await listProjects();
        const allAssets: AssetMeta[] = [];
        for (const p of projects) {
          allAssets.push(...(await listAssets(p.id)));
        }
        const { results, mode } = await semanticSearch(
          query,
          allAssets,
          limit ?? 12,
        );
        return jsonContent({
          query,
          mode,
          results,
          count: results.length,
          projectsSearched: projects.length,
        });
      }),
  );
}
