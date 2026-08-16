import { Hono } from "hono";
import { getProject, listAssets } from "../db/repo.js";
import { planReferenceDraft, ReferenceDraftError } from "../ai/reference-draft.js";

export const draftRoute = new Hono();

/**
 * Plan a shot-matched rough draft: pick spans of the user's own analyzed
 * footage to reproduce the reference's shot count, order, and per-shot
 * durations. Returns ops (not applied) — same contract as /captions/plan and
 * /pacing/plan — so the editor posts them through /ops/batch and the whole
 * draft lands as one undo.
 */
draftRoute.post("/:id/draft/plan", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const assets = await listAssets(projectId);
  const body = await c.req
    .json<{ assetId?: string; trackId?: string }>()
    .catch(() => ({}) as Record<string, never>);
  const reference = body.assetId
    ? assets.find((a) => a.id === body.assetId)
    : assets.find((a) => a.isReference && Array.isArray(a.sceneCuts));
  if (!reference) {
    return c.json(
      {
        error: {
          code: "NO_REFERENCE",
          message: "No analyzed reference video on this project — mark one and run analysis.",
        },
      },
      422,
    );
  }
  try {
    const plan = planReferenceDraft({
      project: project.project,
      assets,
      reference,
      trackId: body.trackId,
    });
    return c.json({ ...plan, referenceFilename: reference.filename });
  } catch (err) {
    if (err instanceof ReferenceDraftError) {
      return c.json({ error: { code: err.code, message: err.message } }, 422);
    }
    throw err;
  }
});
