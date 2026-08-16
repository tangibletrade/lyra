import { Hono } from "hono";
import { writeUiState, readUiState } from "../services/ui-state.js";

/**
 * Ephemeral editor UI state (selection/playhead/zoom), mounted at
 * `/api/projects/:id/ui-state`. Deliberately a plain REST POST/GET, not a WS
 * broadcast on the existing project rooms: `applyRemoteProject` on the web
 * client only accepts a version newer than its own, so piggybacking on
 * `project:update` would either be dropped (no version bump here — this isn't
 * a document mutation) or, worse, clobber real project state if it ever did
 * carry one. The MCP `context` tool reads this via `readUiState`; nothing
 * else in the engine consumes it.
 */

export const uiStateRoute = new Hono();

uiStateRoute.post("/projects/:id/ui-state", async (c) => {
  const projectId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));

  const selection = Array.isArray(body.selection)
    ? body.selection.filter((x: unknown): x is string => typeof x === "string")
    : [];
  const playhead = typeof body.playhead === "number" && Number.isFinite(body.playhead)
    ? Math.max(0, body.playhead)
    : 0;
  const zoom = typeof body.zoom === "number" && Number.isFinite(body.zoom) ? body.zoom : undefined;
  const range =
    body.range && typeof body.range.start === "number" && typeof body.range.end === "number"
      ? { start: body.range.start, end: body.range.end }
      : null;
  const clientId = typeof body.clientId === "string" && body.clientId ? body.clientId : "unknown";

  const entry = writeUiState(projectId, { selection, playhead, zoom, range, clientId });
  return c.json(entry);
});

uiStateRoute.get("/projects/:id/ui-state", async (c) => {
  const projectId = c.req.param("id");
  const result = readUiState(projectId);
  if (result.stale) {
    return c.json({ stale: true, updatedAt: result.updatedAt, selection: [], playhead: null });
  }
  return c.json({ ...result, stale: false });
});
