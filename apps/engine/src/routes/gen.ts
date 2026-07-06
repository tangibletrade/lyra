import { Hono } from "hono";
import type { Context } from "hono";
import { getProject } from "../db/repo.js";
import { isCloud } from "../auth/context.js";
import { resolveUserGenKeys, setUserGenKeys } from "../auth/user-settings.js";
import { setLocalReplicateToken } from "../gen/keys.js";
import { generate, regenerate, variations } from "../gen/service.js";
import { getGenJob } from "../gen/jobs.js";
import { GEN_PROVIDERS } from "../gen/providers/index.js";
import { resolveProviderKey } from "../gen/keys.js";
import type { GenKind } from "../gen/types.js";

/**
 * G1 (Wave 19) — Generative-timeline REST. Mounted at /api.
 *
 *   POST /api/projects/:id/generate      {kind,prompt,provider?,model?,seed?,…} → {job}
 *   POST /api/projects/:id/regenerate    {assetId, fixSeed?, overrides?}        → {job}
 *   POST /api/projects/:id/variations    {assetId, n}                           → {jobs}
 *   GET  /api/gen-jobs/:jobId                                                    → {job}
 *   GET  /api/gen/providers                                                      → {providers[]}
 *   GET  /api/settings/gen / POST /api/settings/gen  (Replicate token BYOK)
 *
 * A generate/regenerate/variations call enqueues owner-scoped jobs and returns
 * immediately; the browser follows progress on the WS `gen:progress` channel
 * and the finished asset arrives via `asset:update`.
 */

export const genRoute = new Hono();

function err(c: Context, code: string, message: string, status = 400) {
  return c.json({ error: { code, message } }, status as 400);
}

async function requireProject(c: Context): Promise<string | null> {
  const projectId = c.req.param("id") ?? "";
  if (!projectId || !(await getProject(projectId))) return null;
  return projectId;
}

/* -------------------------------- providers ------------------------------- */

genRoute.get("/gen/providers", async (c) => {
  const providers = await Promise.all(
    GEN_PROVIDERS.filter((p) => p.id !== "test-noise").map(async (p) => ({
      id: p.id,
      label: p.label,
      kinds: p.kinds,
      requiresKey: p.requiresKey,
      note: p.note,
      configured: p.requiresKey ? Boolean(await resolveProviderKey(p.id)) : true,
    })),
  );
  return c.json({ providers });
});

/* -------------------------------- settings -------------------------------- */

function maskKey(key?: string): string | undefined {
  if (!key) return undefined;
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

genRoute.get("/settings/gen", async (c) => {
  const keys = await resolveUserGenKeys();
  return c.json({
    cloud: isCloud(),
    hasReplicateToken: Boolean(keys.replicate),
    replicateTokenMasked: maskKey(keys.replicate),
    hasOpenaiKey: Boolean(keys.openai),
  });
});

genRoute.post("/settings/gen", async (c) => {
  let body: { replicateToken?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return err(c, "INVALID_ARGS", "Body must be JSON");
  }
  if (typeof body.replicateToken === "string") {
    if (isCloud()) await setUserGenKeys({ replicateToken: body.replicateToken });
    else await setLocalReplicateToken(body.replicateToken);
  }
  const keys = await resolveUserGenKeys();
  return c.json({
    ok: true,
    hasReplicateToken: Boolean(keys.replicate),
    replicateTokenMasked: maskKey(keys.replicate),
  });
});

/* -------------------------------- generate -------------------------------- */

genRoute.post("/projects/:id/generate", async (c) => {
  const projectId = await requireProject(c);
  if (!projectId) return err(c, "NOT_FOUND", "Project not found", 404);
  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return err(c, "INVALID_ARGS", "Body must be JSON");
  }
  const prompt = typeof body.prompt === "string" ? body.prompt : "";
  if (!prompt.trim()) return err(c, "INVALID_ARGS", "prompt is required");
  const kind = (body.kind === "video" ? "video" : "image") as GenKind;
  try {
    const job = await generate({
      projectId,
      kind,
      prompt,
      provider: str(body.provider),
      model: str(body.model),
      seed: num(body.seed),
      negativePrompt: str(body.negativePrompt),
      firstFrameAssetId: str(body.firstFrameAssetId),
      lastFrameAssetId: str(body.lastFrameAssetId),
      refImageAssetIds: strArr(body.refImageAssetIds),
      params: obj(body.params),
      addToTimeline: num(body.addToTimeline) ?? null,
    });
    return c.json({ job });
  } catch (e) {
    return err(c, "GEN_FAILED", e instanceof Error ? e.message : String(e), 400);
  }
});

/* ------------------------------- regenerate ------------------------------- */

genRoute.post("/projects/:id/regenerate", async (c) => {
  const projectId = await requireProject(c);
  if (!projectId) return err(c, "NOT_FOUND", "Project not found", 404);
  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return err(c, "INVALID_ARGS", "Body must be JSON");
  }
  const assetId = str(body.assetId);
  if (!assetId) return err(c, "INVALID_ARGS", "assetId is required");
  try {
    const job = await regenerate({
      projectId,
      assetId,
      fixSeed: body.fixSeed === true,
      overrides: obj(body.overrides) as Record<string, unknown> | undefined,
    });
    return c.json({ job });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const status = msg.startsWith("NOT_FOUND") ? 404 : msg.startsWith("NO_RECIPE") ? 422 : 400;
    return err(c, msg.split(":")[0] ?? "REGEN_FAILED", msg, status);
  }
});

/* ------------------------------- variations ------------------------------- */

genRoute.post("/projects/:id/variations", async (c) => {
  const projectId = await requireProject(c);
  if (!projectId) return err(c, "NOT_FOUND", "Project not found", 404);
  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return err(c, "INVALID_ARGS", "Body must be JSON");
  }
  const assetId = str(body.assetId);
  if (!assetId) return err(c, "INVALID_ARGS", "assetId is required");
  const n = num(body.n) ?? 3;
  try {
    const jobs = await variations({ projectId, assetId, n });
    return c.json({ jobs });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const status = msg.startsWith("NOT_FOUND") ? 404 : msg.startsWith("NO_RECIPE") ? 422 : 400;
    return err(c, msg.split(":")[0] ?? "VARIATIONS_FAILED", msg, status);
  }
});

/* -------------------------------- gen-jobs -------------------------------- */

genRoute.get("/gen-jobs/:jobId", async (c) => {
  const job = await getGenJob(c.req.param("jobId"));
  if (!job) return err(c, "NOT_FOUND", "Job not found", 404);
  return c.json({ job });
});

/* --------------------------------- coercers ------------------------------- */

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function num(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return v;
}
function strArr(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string");
  return out.length ? out : undefined;
}
function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}
