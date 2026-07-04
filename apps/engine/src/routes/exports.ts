import { Hono } from "hono";

/**
 * Export + single-frame endpoints. STUBS for Wave 2b — return 501 until the
 * Remotion render pipeline lands (see src/render/index.ts).
 */

export const exportsRoute = new Hono();

const notImplemented = { error: { code: "NOT_IMPLEMENTED", message: "Export lands in Wave 2b" } };

// POST /api/projects/:id/export
exportsRoute.post("/projects/:id/export", (c) => c.json(notImplemented, 501));

// GET /api/exports/:jobId
exportsRoute.get("/exports/:jobId", (c) => c.json(notImplemented, 501));

// GET /api/projects/:id/frame?t=<seconds>
exportsRoute.get("/projects/:id/frame", (c) => c.json(notImplemented, 501));
