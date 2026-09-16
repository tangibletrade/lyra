import { Hono } from "hono";
import {
  enqueueExport,
  getExportJob,
  projectExists,
  renderStillFrame,
  enqueueExportMatrix,
  cancelExport,
  type ExportAspect,
} from "../render/index.js";
import { exportProjectFcpxml, exportProjectEdl } from "../nle/index.js";
import { getClient } from "../db/client.js";

const VALID_ASPECTS: ExportAspect[] = ["16:9", "9:16", "1:1"];

/**
 * Export + single-frame endpoints (Wave 2b), per CONTRACT.md:
 *   POST /api/projects/:id/export        -> {jobId}   (404 if project missing)
 *   GET  /api/exports/:jobId             -> {jobId, status, progress, outputUrl?, error?}
 *   GET  /api/projects/:id/frame?t=<sec> -> image/png (400 on bad t)
 */

export const exportsRoute = new Hono();

interface ExportBody {
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  crf?: number;
  /** Pin this job's frame-worker count (see ExportOpts.concurrency). */
  concurrency?: number;
  /**
   * Draft quality: render video from the proxy instead of the original.
   *
   * The picture is softer — that is the whole trade. It exists because judging
   * an edit costs a full render otherwise: a 4K source decodes 2160x3840 for
   * every frame even when the output is 1080p, which dominates render time and
   * has nothing to do with the quality of the file you keep. A draft decodes
   * the small proxy instead, so a look can be reviewed in minutes rather than
   * half an hour, with one full-quality pass at the end.
   */
  draft?: boolean;
  /**
   * Render overlays only, on alpha (ProRes 4444 .mov) — the HDR composite path.
   * Chromium flattens HDR to 8-bit SDR, so footage that must stay HDR is cut in
   * ffmpeg instead and only the graphics come from here.
   */
  overlayOnly?: boolean;
  /** Items to omit (HDR path: B-roll composited from its HDR original instead). */
  excludeItemIds?: string[];
  /** Render at N× the composition size (keeps layout; width/height do not). */
  renderScale?: number;
  /** Render only these frames, inclusive — for splicing into a previous pass. */
  frameRange?: [number, number];
}

exportsRoute.post("/projects/:id/export", async (c) => {
  const id = c.req.param("id");
  if (!(await projectExists(id))) {
    return c.json({ error: { code: "NOT_FOUND", message: "project not found" } }, 404);
  }
  let body: ExportBody = {};
  try {
    const raw = await c.req.json();
    if (raw && typeof raw === "object") body = raw as ExportBody;
  } catch {
    /* empty body is fine */
  }
  const jobId = await enqueueExport(id, {
    width: body.width,
    height: body.height,
    fps: body.fps,
    crf: body.crf,
    concurrency: body.concurrency,
    draft: body.draft,
    overlayOnly: body.overlayOnly,
    renderScale: typeof body.renderScale === "number" ? body.renderScale : undefined,
    frameRange:
      Array.isArray(body.frameRange) && body.frameRange.length === 2 &&
      body.frameRange.every((n) => typeof n === "number")
        ? [body.frameRange[0], body.frameRange[1]]
        : undefined,
    excludeItemIds: Array.isArray(body.excludeItemIds)
      ? body.excludeItemIds.filter((x): x is string => typeof x === "string")
      : undefined,
  });
  return c.json({ jobId });
});

/**
 * 15-P2 Social export matrix: queue N export jobs, one per requested aspect.
 * Vertical/square aspects auto-reframe an in-memory copy of the doc (the stored
 * project is never mutated). Returns {jobs:[{aspect,label,width,height,jobId…}]}.
 */
exportsRoute.post("/projects/:id/export-matrix", async (c) => {
  const id = c.req.param("id");
  if (!(await projectExists(id))) {
    return c.json({ error: { code: "NOT_FOUND", message: "project not found" } }, 404);
  }
  let body: { aspects?: unknown; crf?: number; fps?: number; forceReframeFallback?: boolean } = {};
  try {
    const raw = await c.req.json();
    if (raw && typeof raw === "object") body = raw as typeof body;
  } catch {
    /* empty body → default aspects */
  }
  const requested = Array.isArray(body.aspects)
    ? (body.aspects.filter((a): a is ExportAspect =>
        VALID_ASPECTS.includes(a as ExportAspect)))
    : VALID_ASPECTS;
  if (requested.length === 0) {
    return c.json(
      { error: { code: "BAD_REQUEST", message: "aspects must include at least one of 16:9, 9:16, 1:1" } },
      400,
    );
  }
  try {
    const result = await enqueueExportMatrix(id, requested, {
      crf: typeof body.crf === "number" ? body.crf : undefined,
      fps: typeof body.fps === "number" ? body.fps : undefined,
      forceReframeFallback: body.forceReframeFallback === true,
    });
    return c.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "EXPORT_MATRIX_FAILED", message } }, 500);
  }
});

/**
 * G2 — NLE interchange exports. Owner-scoped (the underlying `getProject` reads
 * the current request's user via ALS, so another user's project → null → 404).
 * Returns a downloadable file with the correct content-type + attachment name.
 *   GET /api/projects/:id/export/fcpxml -> application/xml  <name>.fcpxml
 *   GET /api/projects/:id/export/edl    -> text/plain       <name>.edl
 */
exportsRoute.get("/projects/:id/export/fcpxml", async (c) => {
  const id = c.req.param("id");
  const out = await exportProjectFcpxml(id);
  if (!out) {
    return c.json({ error: { code: "NOT_FOUND", message: "project not found" } }, 404);
  }
  const filename = `${out.baseName}.fcpxml`;
  return new Response(out.result.xml, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
});

exportsRoute.get("/projects/:id/export/edl", async (c) => {
  const id = c.req.param("id");
  const out = await exportProjectEdl(id);
  if (!out) {
    return c.json({ error: { code: "NOT_FOUND", message: "project not found" } }, 404);
  }
  const filename = `${out.baseName}.edl`;
  return new Response(out.result.edl, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
});

exportsRoute.get("/exports/:jobId", async (c) => {
  const jobId = c.req.param("jobId");
  const job = await getExportJob(jobId);
  if (!job) {
    return c.json({ error: { code: "NOT_FOUND", message: "job not found" } }, 404);
  }
  return c.json(job);
});

/**
 * Persistent exports list — backs the Export dialog's "in-flight and recent
 * for this project" view. Unlike GET /api/activity (a global top-N feed that a
 * busy engine can push a project's own row out of), this queries the `exports`
 * table scoped to a single project_id, so a render started in a since-closed
 * dialog or a previous page load is always findable here.
 */
exportsRoute.get("/projects/:id/exports", async (c) => {
  const id = c.req.param("id");
  const limitRaw = Number(c.req.query("limit"));
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.floor(limitRaw)) : 20;
  const db = getClient();
  const res = await db.execute({
    // `bg_` jobs are the idle pre-renderer's own work. They are real rows —
    // they keep their progress and their errors — but they are not something
    // the user asked for, so they do not belong in the user's export list.
    sql: `SELECT job_id, created_at FROM exports WHERE project_id = ? AND job_id NOT LIKE 'bg#_%' ESCAPE '#' ORDER BY created_at DESC LIMIT ?`,
    args: [id, limit],
  });
  const jobs = await Promise.all(
    res.rows.map(async (row) => {
      const jobId = String(row.job_id);
      const createdAt = Number(row.created_at);
      const job = await getExportJob(jobId);
      if (!job) return null;
      return { ...job, createdAt };
    }),
  );
  return c.json({ exports: jobs.filter((j): j is NonNullable<typeof j> => j !== null) });
});

/**
 * Re-run a failed (or interrupted-by-restart) export with default settings —
 * the recovery path reapInterruptedExports() explicitly tells the user to
 * take. This only covers plain project exports; aspect-specific matrix
 * retries are re-issued client-side via export-matrix (the client already
 * knows which aspect a job was).
 */
/**
 * Stop a queued or in-flight export.
 *
 * Renders run for tens of minutes here, and without this the only way to stop
 * one was restarting the engine — which killed every other job too and left
 * the row stuck at  until the next boot reaped it.
 */
exportsRoute.post("/exports/:jobId/cancel", async (c) => {
  const jobId = c.req.param("jobId");
  const res = cancelExport(jobId);
  if (!res.cancelled) {
    return c.json(
      { error: { code: "NOT_RUNNING", message: "job is not queued or rendering" } },
      404,
    );
  }
  return c.json({ cancelled: true, was: res.state });
});

exportsRoute.post("/exports/:jobId/retry", async (c) => {
  const jobId = c.req.param("jobId");
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT project_id FROM exports WHERE job_id = ?`,
    args: [jobId],
  });
  const row = res.rows[0];
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "job not found" } }, 404);
  }
  const projectId = String(row.project_id);
  if (!(await projectExists(projectId))) {
    return c.json({ error: { code: "NOT_FOUND", message: "project not found" } }, 404);
  }
  const newJobId = await enqueueExport(projectId, {});
  return c.json({ jobId: newJobId });
});

exportsRoute.get("/projects/:id/frame", async (c) => {
  const id = c.req.param("id");
  const tRaw = c.req.query("t");
  const t = Number(tRaw);
  if (tRaw === undefined || tRaw === "" || !Number.isFinite(t) || t < 0) {
    return c.json({ error: { code: "BAD_REQUEST", message: "invalid t (seconds)" } }, 400);
  }
  if (!(await projectExists(id))) {
    return c.json({ error: { code: "NOT_FOUND", message: "project not found" } }, 404);
  }
  try {
    const png = await renderStillFrame(id, t);
    return new Response(new Uint8Array(png), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(png.length),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "RENDER_FAILED", message } }, 500);
  }
});
