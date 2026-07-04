import { Hono } from "hono";
import {
  enqueueExport,
  getExportJob,
  projectExists,
  renderStillFrame,
} from "../render/index.js";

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
  });
  return c.json({ jobId });
});

exportsRoute.get("/exports/:jobId", async (c) => {
  const jobId = c.req.param("jobId");
  const job = await getExportJob(jobId);
  if (!job) {
    return c.json({ error: { code: "NOT_FOUND", message: "job not found" } }, 404);
  }
  return c.json(job);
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
