import { Hono } from "hono";
import { listProjects, listAssets, type AssetMeta } from "../db/repo.js";
import { semanticSearch, type SearchResult, type SearchFilters } from "../ai/search.js";

/**
 * Library-wide semantic search over REST. Mirrors the per-project
 * `/api/projects/:id/search` route (routes/projects.ts) but pools assets
 * across every project the caller owns instead of one — same scoring path
 * (ai/search.ts), so results from a single project rank identically either
 * way. `listProjects`/`listAssets` are the owner-scoped repo reads (see
 * db/repo.ts's ALS choke point), never the `*Unscoped` variants reserved for
 * background jobs — this route runs inside a request's auth scope, exactly
 * the case those are NOT for.
 *
 * De-duplication mirrors mcp/tools-library.ts's `searchLibrary` tool exactly
 * (same identity rule, same overfetch-then-collapse-then-slice shape) — kept
 * as a second copy rather than a shared import because this pair of files is
 * this concern's entire surface; see the tool's doc comment for the full
 * rationale (why matchType+filename+kind+duration, why not assetId/
 * originalUrl, and the accepted false-positive/false-negative shape).
 */
export const libraryRoute = new Hono();

type LibraryResult = SearchResult & {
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

function overfetchLimit(limit: number): number {
  return Math.min(Math.max(limit * 5, 100), 300);
}

/**
 * Optional filters, all query-string based, all composing with the semantic
 * query rather than replacing it:
 *   - `after`/`before`: ISO-8601 date/time bounds on the asset's recorded-at
 *     metadata (inclusive).
 *   - `lat`/`lon`/`radiusKm`: straight-line (haversine) proximity to a point.
 *     No place-name/geocoding lookup exists here — coordinates only.
 * Assets missing the metadata a given filter needs are excluded while that
 * filter is active (see ai/search.ts's `filterAssets`); with none of these
 * params present, behaviour is byte-for-byte what it was before filters
 * existed.
 */
function parseFilters(c: { req: { query: (k: string) => string | undefined } }): SearchFilters | undefined {
  const after = c.req.query("after") || undefined;
  const before = c.req.query("before") || undefined;
  const latRaw = Number(c.req.query("lat"));
  const lonRaw = Number(c.req.query("lon"));
  const radiusRaw = Number(c.req.query("radiusKm"));
  const hasNear =
    c.req.query("lat") !== undefined &&
    c.req.query("lon") !== undefined &&
    c.req.query("radiusKm") !== undefined &&
    Number.isFinite(latRaw) &&
    Number.isFinite(lonRaw) &&
    Number.isFinite(radiusRaw) &&
    radiusRaw > 0;

  if (!after && !before && !hasNear) return undefined;
  return {
    after,
    before,
    near: hasNear ? { lat: latRaw, lon: lonRaw, radiusKm: radiusRaw } : undefined,
  };
}

libraryRoute.get("/search", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ query: "", mode: "semantic", results: [], count: 0, projectsSearched: 0 });
  const limitRaw = Number(c.req.query("limit"));
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 50) : 12;
  const filters = parseFilters(c);

  const projects = await listProjects();
  const allAssets: AssetMeta[] = [];
  for (const p of projects) {
    allAssets.push(...(await listAssets(p.id)));
  }
  const { results, mode } = await semanticSearch(q, allAssets, overfetchLimit(limit), filters);
  const deduped = dedupeAcrossProjects(results, allAssets).slice(0, limit);
  return c.json({
    query: q,
    mode,
    results: deduped,
    count: deduped.length,
    projectsSearched: projects.length,
  });
});
