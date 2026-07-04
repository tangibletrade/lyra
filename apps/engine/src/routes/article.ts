import { Hono } from "hono";
import { getProject, listAssets } from "../db/repo.js";
import { NotConfiguredError } from "../chat/config.js";
import {
  generateArticle,
  type ArticleLength,
  type ArticleTone,
} from "../ai/article.js";

/**
 * Wave 8 (Agent G) LinkedIn article writer route, mounted at /api.
 *
 *   POST /api/projects/:id/write-article  {tone?, length?} → { markdown, ... }
 *
 * Reuses the Wave 7 chat model client + settings/env resolution. When no model
 * is configured, returns a clean 400 with code NOT_CONFIGURED (never an SSE).
 */
export const articleRoute = new Hono();

const TONES: ArticleTone[] = ["professional", "casual", "thought-leader"];
const LENGTHS: ArticleLength[] = ["post", "article"];

articleRoute.post("/projects/:id/write-article", async (c) => {
  const projectId = c.req.param("id");
  const row = await getProject(projectId);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }

  let body: { tone?: string; length?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }

  const tone = TONES.includes(body.tone as ArticleTone)
    ? (body.tone as ArticleTone)
    : "professional";
  const length = LENGTHS.includes(body.length as ArticleLength)
    ? (body.length as ArticleLength)
    : "post";

  const assets = await listAssets(projectId);

  try {
    const result = await generateArticle(
      { project: row.project, assets },
      { tone, length },
    );
    return c.json(result);
  } catch (err) {
    if (err instanceof NotConfiguredError) {
      return c.json({ error: { code: err.code, message: err.message } }, 400);
    }
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "GENERATION_FAILED", message } }, 500);
  }
});
