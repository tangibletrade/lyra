import { Hono } from "hono";
import type { Context } from "hono";
import { emptyProject, Project } from "@lyra/timeline";
import {
  createProject,
  getProject,
  deleteProject,
  listProjects,
  listAssets,
} from "../db/repo.js";
import { applyOps, ApplyOpsError, type OpSpec } from "../services/apply-ops.js";
import { toAssetJson } from "../media/asset-json.js";
import { nanoid } from "nanoid";

/**
 * Project CRUD + the single mutation entry point (`/ops`, `/ops/batch`).
 */

export const projectsRoute = new Hono();

/* ------------------------------ list / create ----------------------------- */

projectsRoute.get("/", async (c) => {
  const summaries = await listProjects();
  return c.json(summaries);
});

projectsRoute.post("/", async (c) => {
  let body: {
    name?: string;
    width?: number;
    height?: number;
    fps?: number;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const id = `proj_${nanoid(10)}`;
  const base = emptyProject(id, body.name ?? "Untitled");
  const project = Project.parse({
    ...base,
    width: body.width ?? base.width,
    height: body.height ?? base.height,
    fps: body.fps ?? base.fps,
  });
  await createProject(project);
  return c.json({ project }, 201);
});

/* ------------------------------ get / delete ------------------------------ */

projectsRoute.get("/:id", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const assets = (await listAssets(id)).map(toAssetJson);
  return c.json({ project: row.project, version: row.version, assets });
});

projectsRoute.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  await deleteProject(id);
  return c.json({ ok: true });
});

/* --------------------------------- ops ------------------------------------ */

/**
 * Apply a list of ops atomically via the shared `applyOps` service (the same
 * path MCP tools use), mapping `ApplyOpsError` to the HTTP status it carries.
 */
async function runOps(c: Context, id: string, specs: OpSpec[]) {
  try {
    const { project, version } = await applyOps(id, specs);
    return c.json({ project, version });
  } catch (err) {
    if (err instanceof ApplyOpsError) {
      return c.json(
        { error: { code: err.code, message: err.message } },
        err.httpStatus as 400 | 404 | 422,
      );
    }
    throw err;
  }
}

projectsRoute.post("/:id/ops", async (c) => {
  const id = c.req.param("id");
  let body: OpSpec | null = null;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (!body || typeof body.op !== "string") {
    return c.json({ error: { code: "INVALID_ARGS", message: "Missing op" } }, 400);
  }
  return runOps(c, id, [{ op: body.op, args: body.args }]);
});

projectsRoute.post("/:id/ops/batch", async (c) => {
  const id = c.req.param("id");
  let body: { ops?: OpSpec[] } | null = null;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (!body || !Array.isArray(body.ops)) {
    return c.json({ error: { code: "INVALID_ARGS", message: "Missing ops array" } }, 400);
  }
  return runOps(c, id, body.ops);
});
