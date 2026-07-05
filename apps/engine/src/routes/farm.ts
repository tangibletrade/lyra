import { Hono } from "hono";
import type { Context } from "hono";
import { nanoid } from "nanoid";
import { Project, emptyProject } from "@lyra/timeline";
import {
  createProject as dbCreateProject,
  getProject,
  listAssets,
} from "../db/repo.js";
import { getExport } from "../db/repo.js";
import { startRun, regenerateClip } from "../farm/orchestrator.js";
import {
  listRuns,
  getRun,
  deleteRun,
  listClips,
  getClip,
  updateClip,
  type FarmClip,
} from "../farm/runs.js";

/**
 * Wave 18 — Clip Farm REST. Mounted at /api.
 *
 *   POST   /api/farm/inbox               create a dedicated "farm inbox" project
 *   POST   /api/farm/runs                start a run (source project + personas)
 *   GET    /api/farm/runs                list runs
 *   GET    /api/farm/runs/:id            run + its clips (+ export statuses)
 *   DELETE /api/farm/runs/:id            flag a run deleted (keeps projects)
 *   PATCH  /api/farm/clips/:id           edit caption/hook OR approve/reject
 *   POST   /api/farm/clips/:id/regenerate re-assemble the clip with variation
 *
 * A run kicks off the async mine→assemble pipeline (orchestrator) and returns
 * immediately; the board follows progress on the WS `farm:progress` channel.
 */

export const farmRoute = new Hono();

function err(c: Context, code: string, message: string, status = 400) {
  return c.json({ error: { code, message } }, status as 400);
}

/* ------------------------------- inbox ------------------------------------ */

farmRoute.post("/farm/inbox", async (c) => {
  let body: { name?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const id = `proj_${nanoid(10)}`;
  const project = Project.parse({
    ...emptyProject(id, body.name?.trim() || "Farm inbox"),
  });
  await dbCreateProject(project);
  return c.json({
    project: { id: project.id, name: project.name, width: project.width, height: project.height, fps: project.fps },
  });
});

/* -------------------------------- runs ------------------------------------ */

farmRoute.post("/farm/runs", async (c) => {
  let body: {
    sourceProjectId?: string;
    assetIds?: string[];
    personas?: string[];
    clipsPerPersona?: number;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return err(c, "INVALID_ARGS", "Body must be JSON");
  }
  const sourceProjectId = String(body.sourceProjectId ?? "");
  if (!sourceProjectId) return err(c, "INVALID_ARGS", "sourceProjectId is required");
  const row = await getProject(sourceProjectId);
  if (!row) return err(c, "NOT_FOUND", "Source project not found", 404);
  const personas = Array.isArray(body.personas) ? body.personas.filter(Boolean) : [];
  if (personas.length === 0) return err(c, "INVALID_ARGS", "At least one persona is required");

  // Default to all assets on the source project when none specified.
  let assetIds = Array.isArray(body.assetIds) ? body.assetIds.filter(Boolean) : [];
  if (assetIds.length === 0) {
    const assets = await listAssets(sourceProjectId);
    assetIds = assets.filter((a) => a.kind === "video" || a.kind === "audio").map((a) => a.id);
  }
  const clipsPerPersona = Math.max(1, Math.min(10, Math.round(body.clipsPerPersona ?? 1)));

  const run = await startRun({
    sourceProjectId,
    sourceAssetIds: assetIds,
    personas,
    clipsPerPersona,
  });
  return c.json({ run });
});

farmRoute.get("/farm/runs", async (c) => {
  const runs = await listRuns();
  // Attach clip counts for the list view.
  const withCounts = await Promise.all(
    runs.map(async (r) => {
      const clips = await listClips(r.id);
      return {
        ...r,
        clipCount: clips.length,
        readyCount: clips.filter((cl) => cl.status === "ready").length,
        approvedCount: clips.filter((cl) => cl.approved).length,
      };
    }),
  );
  return c.json({ runs: withCounts });
});

farmRoute.get("/farm/runs/:id", async (c) => {
  const id = c.req.param("id");
  const run = await getRun(id);
  if (!run) return err(c, "NOT_FOUND", "Run not found", 404);
  const clips = await listClips(id);
  const enriched = await Promise.all(clips.map(enrichClip));
  return c.json({ run, clips: enriched });
});

farmRoute.delete("/farm/runs/:id", async (c) => {
  const id = c.req.param("id");
  const ok = await deleteRun(id);
  if (!ok) return err(c, "NOT_FOUND", "Run not found", 404);
  return c.json({ ok: true, note: "Run flagged deleted — generated projects were kept." });
});

/* -------------------------------- clips ----------------------------------- */

farmRoute.patch("/farm/clips/:id", async (c) => {
  const id = c.req.param("id");
  let body: { caption?: string; hook?: string; approved?: boolean } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return err(c, "INVALID_ARGS", "Body must be JSON");
  }
  const patch: Parameters<typeof updateClip>[1] = {};
  if (typeof body.caption === "string") patch.caption = body.caption;
  if (typeof body.hook === "string") patch.hook = body.hook;
  if (typeof body.approved === "boolean") patch.approved = body.approved;
  if (Object.keys(patch).length === 0) return err(c, "INVALID_ARGS", "Nothing to update");
  const updated = await updateClip(id, patch);
  if (!updated) return err(c, "NOT_FOUND", "Clip not found", 404);
  return c.json({ clip: await enrichClip(updated) });
});

farmRoute.post("/farm/clips/:id/regenerate", async (c) => {
  const id = c.req.param("id");
  const clip = await getClip(id);
  if (!clip) return err(c, "NOT_FOUND", "Clip not found", 404);
  const updated = await regenerateClip(id);
  if (!updated) return err(c, "REGEN_FAILED", "Could not regenerate this clip", 422);
  return c.json({ clip: await enrichClip(updated) });
});

/* ------------------------------- helpers ---------------------------------- */

/** Attach live export statuses to a clip for the board. */
async function enrichClip(clip: FarmClip): Promise<
  FarmClip & {
    exportStatuses: Array<{
      aspect: string;
      jobId: string;
      status: string;
      progress: number;
      outputUrl?: string;
    }>;
  }
> {
  const exportStatuses = await Promise.all(
    clip.exports.map(async (e) => {
      const row = await getExport(e.jobId);
      return {
        aspect: e.aspect,
        jobId: e.jobId,
        status: row?.status ?? "queued",
        progress: row?.progress ?? 0,
        outputUrl: row?.status === "done" ? `/media/renders/${e.jobId}.mp4` : undefined,
      };
    }),
  );
  return { ...clip, exportStatuses };
}
