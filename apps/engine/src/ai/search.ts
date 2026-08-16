import type { AssetMeta } from "../db/repo.js";
import { cosine, visionThresholds } from "./pipelines.js";
import { embedVisionText, visionFramesUsable } from "./vision.js";
import { embedQuery } from "./embeddings.js";

/**
 * Semantic asset search (Wave 3b). Blends two signals:
 *   - visual:     CLIP text embedding of the query vs each stored frame embedding.
 *   - transcript: MiniLM query embedding vs each stored utterance embedding.
 * Results are merged and ranked by score. If no embeddings exist (analysis not
 * run / failed), falls back to substring matching over filename + tags so the
 * tool always returns something useful.
 *
 * `semanticSearch` itself is project-agnostic — it just scores whatever
 * `AssetMeta[]` it's handed. Library-wide search (mcp/tools-library.ts)
 * reuses this exact function over the concatenation of every owned project's
 * assets rather than forking the ranking logic: the score scales are the same
 * (same embedding spaces), so one merge+sort still ranks sensibly across
 * projects. That's also why `SearchResult.projectId` matters here even though
 * a single-project caller never needs to look at it — asset ids repeat across
 * projects, so it's the only thing that keeps two different clips with the
 * same id (e.g. "video_1" in two projects) from being conflated once results
 * are pooled.
 */

export interface SearchResult {
  assetId: string;
  /**
   * Owning project id. Always populated (from AssetMeta.projectId) — cheap for
   * the single-project callers (searchProjectAssets, the AssetPanel search
   * box) since it's just an extra echoed field, and load-bearing for
   * library-wide search: asset ids are only unique WITHIN a project, so
   * without this a result from another project could collide with — or be
   * mistaken for — one in the project the caller is looking at.
   */
  projectId: string;
  filename: string;
  kind: string;
  score: number;
  matchType: "visual" | "transcript" | "substring";
  /** For visual/transcript matches: the asset-time the match points at. */
  timestamp?: number;
  /** For transcript matches: the matched utterance text. */
  snippet?: string;
  thumbUrl?: string;
}

const TRANSCRIPT_FLOOR = 0.25;

export async function semanticSearch(
  query: string,
  assets: AssetMeta[],
  limit = 12,
): Promise<{ results: SearchResult[]; mode: "semantic" | "substring" }> {
  // Only frames from the ACTIVE vision model count as embeddings we can search;
  // ones left over from a superseded model need re-indexing first.
  const hasEmbeddings = assets.some(
    (a) => visionFramesUsable(a) || (a.textEmbeddings && a.textEmbeddings.length > 0),
  );

  if (!hasEmbeddings) {
    return { results: substringSearch(query, assets, limit), mode: "substring" };
  }

  const results: SearchResult[] = [];

  // Visual: embed query in the active vision text space (best-effort).
  const { visualFloor } = visionThresholds();
  let clipVec: number[] | null = null;
  try {
    clipVec = await embedVisionText(query);
  } catch {
    clipVec = null;
  }
  if (clipVec) {
    for (const a of assets) {
      if (!visionFramesUsable(a)) continue;
      let best = -Infinity;
      let bestT = 0;
      for (const f of a.clipFrames ?? []) {
        const sim = cosine(clipVec, f.embedding);
        if (sim > best) {
          best = sim;
          bestT = f.t;
        }
      }
      if (best >= visualFloor) {
        results.push({
          assetId: a.id,
          projectId: a.projectId,
          filename: a.filename,
          kind: a.kind,
          score: round(best),
          matchType: "visual",
          timestamp: bestT,
          thumbUrl: a.thumbUrl,
        });
      }
    }
  }

  // Transcript: embed query with MiniLM (best-effort).
  let textVec: number[] | null = null;
  try {
    textVec = await embedQuery(query);
  } catch {
    textVec = null;
  }
  if (textVec) {
    for (const a of assets) {
      if (!a.textEmbeddings?.length) continue;
      let best = -Infinity;
      let bestU: { start: number; text: string } | null = null;
      for (const u of a.textEmbeddings) {
        const sim = cosine(textVec, u.embedding);
        if (sim > best) {
          best = sim;
          bestU = { start: u.start, text: u.text };
        }
      }
      if (best >= TRANSCRIPT_FLOOR && bestU) {
        results.push({
          assetId: a.id,
          projectId: a.projectId,
          filename: a.filename,
          kind: a.kind,
          score: round(best),
          matchType: "transcript",
          timestamp: bestU.start,
          snippet: bestU.text,
          thumbUrl: a.thumbUrl,
        });
      }
    }
  }

  // Merge: keep the best per (asset, matchType); rank by score.
  results.sort((a, b) => b.score - a.score);
  const trimmed = results.slice(0, limit);

  // If semantic yielded nothing, fall back to substring.
  if (trimmed.length === 0) {
    return { results: substringSearch(query, assets, limit), mode: "substring" };
  }
  return { results: trimmed, mode: "semantic" };
}

/** Substring fallback over filename + tags + transcript summary. */
function substringSearch(
  query: string,
  assets: AssetMeta[],
  limit: number,
): SearchResult[] {
  const q = query.toLowerCase();
  const out: SearchResult[] = [];
  for (const a of assets) {
    let hit = false;
    let snippet: string | undefined;
    if (a.filename.toLowerCase().includes(q)) hit = true;
    if (a.tags?.some((t) => t.toLowerCase().includes(q))) hit = true;
    const text = (a.transcript as { text?: string } | undefined)?.text;
    if (text && text.toLowerCase().includes(q)) {
      hit = true;
      snippet = text.slice(0, 160);
    }
    if (hit) {
      out.push({
        assetId: a.id,
        projectId: a.projectId,
        filename: a.filename,
        kind: a.kind,
        score: 1,
        matchType: "substring",
        snippet,
        thumbUrl: a.thumbUrl,
      });
    }
  }
  return out.slice(0, limit);
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
