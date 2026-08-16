import { Hono } from "hono";
import { listProjects, listAssets, type AssetMeta } from "../db/repo.js";
import { semanticSearch } from "../ai/search.js";

/**
 * Library-wide semantic search over REST. Mirrors the per-project
 * `/api/projects/:id/search` route (routes/projects.ts) but pools assets
 * across every project the caller owns instead of one — same scoring path
 * (ai/search.ts), so results from a single project rank identically either
 * way. `listProjects`/`listAssets` are the owner-scoped repo reads (see
 * db/repo.ts's ALS choke point), never the `*Unscoped` variants reserved for
 * background jobs — this route runs inside a request's auth scope, exactly
 * the case those are NOT for.
 */
export const libraryRoute = new Hono();

libraryRoute.get("/search", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ query: "", mode: "semantic", results: [], count: 0, projectsSearched: 0 });
  const limitRaw = Number(c.req.query("limit"));
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 50) : 12;

  const projects = await listProjects();
  const allAssets: AssetMeta[] = [];
  for (const p of projects) {
    allAssets.push(...(await listAssets(p.id)));
  }
  const { results, mode } = await semanticSearch(q, allAssets, limit);
  return c.json({
    query: q,
    mode,
    results,
    count: results.length,
    projectsSearched: projects.length,
  });
});
