import { Hono } from "hono";
import type { Context } from "hono";
import { emptyProject, Project, OpError } from "@lyra/timeline";
import {
  createProject,
  getProject,
  saveProject,
  deleteProject,
  listProjects,
  listAssets,
  appendOpLog,
} from "../db/repo.js";
import { applyOp, isKnownOp } from "../ops-registry.js";
import { broadcast } from "../ws.js";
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

interface OpSpec {
  op: string;
  args?: unknown;
}

/** Apply a list of ops atomically to the stored doc, bumping version once. */
async function runOps(c: Context, id: string, specs: OpSpec[]) {
  const row = await getProject(id);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }

  // Validate op names first (400 for any unknown op).
  for (const spec of specs) {
    if (!spec || typeof spec.op !== "string" || !isKnownOp(spec.op)) {
      return c.json(
        {
          error: {
            code: "UNKNOWN_OP",
            message: `Unknown op: ${spec?.op ?? "(missing)"}`,
          },
        },
        400,
      );
    }
  }

  let project = row.project;
  try {
    for (const spec of specs) {
      project = applyOp(project, spec.op, spec.args);
    }
  } catch (err) {
    if (err instanceof OpError) {
      return c.json({ error: { code: err.code, message: err.message } }, 422);
    }
    throw err;
  }

  // Bump version and persist.
  const nextVersion = row.version + 1;
  project = { ...project, version: nextVersion };
  await saveProject(project);
  for (const spec of specs) {
    await appendOpLog(id, nextVersion, spec.op, spec.args);
  }

  broadcast(id, {
    type: "project:update",
    projectId: id,
    version: nextVersion,
    project,
  });

  return c.json({ project, version: nextVersion });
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
