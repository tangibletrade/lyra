import { z } from "zod";
import { guard, jsonContent, type ToolResult } from "./helpers.js";
import { listProjects, listAssets, type AssetMeta } from "../db/repo.js";
import { semanticSearch, type SearchResult, type SearchFilters } from "../ai/search.js";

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
 *
 * De-duplication (this module only — ai/search.ts and single-project search
 * are untouched): Lyra's project-duplicate endpoint (`POST /:id/duplicate`,
 * routes/projects.ts) copies the timeline doc but not the asset table, yet in
 * practice a duplicated project still ends up with the "same" footage under
 * new assetIds (re-imported/re-attached rather than shared by reference), so
 * pooling every owned project routinely surfaces one physical clip several
 * times. That wastes the caller's `limit` on near-identical rows, so results
 * are collapsed AFTER ranking, and the requested limit is applied to the
 * collapsed list (see `dedupeAcrossProjects` below for the identity rule and
 * its known false-positive/false-negative shape). To leave enough survivors
 * post-dedup, `semanticSearch` is asked for more than the caller's `limit` —
 * cheap, since its cost is dominated by scoring every frame/utterance, not by
 * the final slice size.
 */

/**
 * Two SearchResult rows are treated as the same underlying media if they
 * share matchType + filename + kind + duration (duration rounded to the
 * nearest second, since re-encoding/re-import can shift it by fractions).
 * `matchType` is part of the key so a visual hit and a transcript hit on the
 * SAME clip stay as two distinct results (they answer different parts of the
 * query) — only repeats of the same kind of hit for the same clip collapse.
 *
 * assetId and originalUrl are deliberately NOT used: assetId is only unique
 * within a project (two unrelated clips can both be "video_1" in different
 * projects), and originalUrl embeds `projectId`/`assetId` in its path
 * (media/assets.ts: `/media/{projectId}/{assetId}/{name}`), so a duplicated
 * asset gets a different URL even when the bytes are identical — neither
 * field can establish cross-project sameness.
 *
 * Known failure modes, called out rather than hidden:
 *   - False positive: two unrelated clips that happen to share filename +
 *     rounded duration (e.g. two different phones both naming a clip
 *     "IMG_0001.mp4" at a coincidentally equal length) would be merged.
 *   - False negative: if one copy of a duplicated project had its clip
 *     retrimmed or renamed after the duplicate, filename/duration diverge
 *     and the two rows are no longer recognized as the same media.
 * Both are accepted here: the alternative (no de-dup) is the worse, observed
 * failure — half the result budget spent on exact repeats — and there is no
 * stronger cross-project identity available (no content hash is stored).
 */
type LibraryResult = SearchResult & {
  /** Other (projectId, assetId) locations this same media was also found at. */
  duplicateLocations?: { projectId: string; assetId: string }[];
};

function dedupeAcrossProjects(
  results: SearchResult[],
  assets: AssetMeta[],
): LibraryResult[] {
  const assetByKey = new Map<string, AssetMeta>();
  for (const a of assets) assetByKey.set(`${a.projectId}:${a.id}`, a);

  const kept = new Map<string, LibraryResult>();
  const firstSeenOrder: string[] = [];

  for (const r of results) {
    const asset = assetByKey.get(`${r.projectId}:${r.assetId}`);
    const durationBucket = asset?.duration != null ? Math.round(asset.duration) : "na";
    const key = `${r.matchType}::${r.filename.toLowerCase()}::${r.kind}::${durationBucket}`;

    const existing = kept.get(key);
    if (!existing) {
      kept.set(key, { ...r });
      firstSeenOrder.push(key);
      continue;
    }
    const thisLocation = { projectId: r.projectId, assetId: r.assetId };
    if (r.score > existing.score) {
      // The new row outranks the one we kept — swap, and demote the old
      // best-row into the kept row's location list instead of dropping it.
      const demoted = { projectId: existing.projectId, assetId: existing.assetId };
      kept.set(key, {
        ...r,
        duplicateLocations: [...(existing.duplicateLocations ?? []), demoted],
      });
    } else {
      existing.duplicateLocations = [...(existing.duplicateLocations ?? []), thisLocation];
    }
  }

  return firstSeenOrder.map((k) => kept.get(k)!);
}

/** How much bigger a pool to ask `semanticSearch` for than the caller's
 * `limit`, so de-duplication still has `limit` distinct rows left afterward.
 * Overfetching is cheap: semanticSearch's cost is the per-asset scoring
 * pass, which runs regardless of the limit passed in — only the final slice
 * size changes. Capped so a pathological library doesn't blow this up
 * unboundedly. */
function overfetchLimit(limit: number): number {
  return Math.min(Math.max(limit * 5, 100), 300);
}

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
    "Semantic search across EVERY project you own — not just one. Same CLIP visual + MiniLM transcript blend as searchProjectAssets, merged and ranked across your whole library so you can pull a moment from any video you've ever uploaded. Optionally narrow by WHEN (after/before, ISO-8601 dates) and/or WHERE (near lat/lon + radiusKm, straight-line haversine distance) before ranking — both compose with the text query and with each other (e.g. \"someone talking\" + after 2026-07-01 + within 5km of a point). There is no place-name lookup: `near` takes coordinates only, never a city or address. Assets whose files carry no recording-time or GPS metadata (common — e.g. WhatsApp-processed clips strip it) are excluded whenever the corresponding filter is active, since they can't prove they satisfy it; with no filters passed, results are exactly as if filtering didn't exist. Returns {projectId, assetId, matchType:'visual'|'transcript'|'substring', score, timestamp?, snippet?, thumbUrl?, recordedAt?, location?, duplicateLocations?} per result — when the same clip (by filename+kind+duration) turns up in more than one of your projects (e.g. after using project-duplicate), only the best-scoring row is returned and its other locations are listed in duplicateLocations instead of eating separate slots in `limit`. Assets whose frame embeddings came from a superseded vision model are excluded from visual scoring (not mis-scored) — see visionIndexStatus/reindexVision if results look thin.",
    {
      query: z.string(),
      limit: z
        .number()
        .int()
        .positive()
        .max(50)
        .optional()
        .describe("Max results across the whole library (default 12)."),
      after: z
        .string()
        .optional()
        .describe("Only assets recorded on/after this ISO-8601 date/time."),
      before: z
        .string()
        .optional()
        .describe("Only assets recorded on/before this ISO-8601 date/time."),
      lat: z
        .number()
        .optional()
        .describe("Latitude of the search point, for the location proximity filter."),
      lon: z
        .number()
        .optional()
        .describe("Longitude of the search point, for the location proximity filter."),
      radiusKm: z
        .number()
        .positive()
        .optional()
        .describe("Radius in kilometers around (lat, lon). Required together with lat/lon to filter by location."),
    },
    async ({
      query,
      limit,
      after,
      before,
      lat,
      lon,
      radiusKm,
    }: {
      query: string;
      limit?: number;
      after?: string;
      before?: string;
      lat?: number;
      lon?: number;
      radiusKm?: number;
    }) =>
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
        const effectiveLimit = limit ?? 12;
        const filters: SearchFilters | undefined =
          after || before || (lat !== undefined && lon !== undefined && radiusKm !== undefined)
            ? {
                after,
                before,
                near:
                  lat !== undefined && lon !== undefined && radiusKm !== undefined
                    ? { lat, lon, radiusKm }
                    : undefined,
              }
            : undefined;
        const { results, mode } = await semanticSearch(
          query,
          allAssets,
          overfetchLimit(effectiveLimit),
          filters,
        );
        const deduped = dedupeAcrossProjects(results, allAssets).slice(
          0,
          effectiveLimit,
        );
        return jsonContent({
          query,
          mode,
          results: deduped,
          count: deduped.length,
          projectsSearched: projects.length,
        });
      }),
  );
}
