import { Hono } from "hono";
import {
  listActivePresets,
  archivePreset,
  deletePreset,
  type CommunityPreset,
} from "../trends/store.js";
import {
  triggerManualScout,
  isScoutRunning,
} from "../trends/schedule.js";
import { ScoutNotConfiguredError } from "../trends/scout.js";
import {
  getScoutSettings,
  updateScoutSettings,
  isScoutEnabled,
  hasApiKey,
  DEFAULT_INTERVAL_DAYS,
} from "../trends/settings.js";

/**
 * Wave 9 trend-scout REST surface, mounted at /api by index.ts:
 *   GET    /api/presets/community          → active trending presets (incl. code)
 *   POST   /api/trends/refresh             → run a manual scout (NOT_CONFIGURED 400)
 *   GET    /api/trends/status              → enabled/lastRun/running/hasKey/interval
 *   POST   /api/trends/settings            → { enabled?, intervalDays? }
 *   POST   /api/presets/community/:id/archive → archive one
 *   DELETE /api/presets/community/:id      → delete one
 */
export const trendsRoute = new Hono();

function toJson(p: CommunityPreset) {
  return {
    id: p.id,
    name: p.name,
    title: p.title,
    category: p.category,
    description: p.description,
    sourceNote: p.sourceNote,
    code: p.code,
    defaultProps: p.defaultProps,
    durationHint: p.durationHint,
    previewFrame: p.previewFrame,
    createdAt: p.createdAt,
    source: "trending" as const,
  };
}

trendsRoute.get("/presets/community", async (c) => {
  const presets = await listActivePresets();
  return c.json({ presets: presets.map(toJson), count: presets.length });
});

trendsRoute.post("/trends/refresh", async (c) => {
  try {
    const summary = await triggerManualScout();
    return c.json({
      ok: true,
      created: summary.created,
      scouted: summary.scouted,
      duplicates: summary.duplicates.length,
      rejected: summary.rejected.length,
      llm: summary.llm,
      createdPresets: summary.createdPresets,
    });
  } catch (err) {
    if (err instanceof ScoutNotConfiguredError) {
      return c.json({ error: { code: err.code, message: err.message } }, 400);
    }
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "SCOUT_FAILED", message } }, 500);
  }
});

trendsRoute.get("/trends/status", async (c) => {
  const s = await getScoutSettings();
  return c.json({
    enabled: await isScoutEnabled(),
    enabledSetting: s.enabled ?? null,
    hasApiKey: await hasApiKey(),
    intervalDays: s.intervalDays ?? DEFAULT_INTERVAL_DAYS,
    lastRun: s.lastRun ?? null,
    running: isScoutRunning(),
  });
});

trendsRoute.post("/trends/settings", async (c) => {
  let body: { enabled?: boolean; intervalDays?: number } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const next = await updateScoutSettings(body);
  return c.json({
    ok: true,
    enabled: await isScoutEnabled(),
    enabledSetting: next.enabled ?? null,
    intervalDays: next.intervalDays ?? DEFAULT_INTERVAL_DAYS,
    lastRun: next.lastRun ?? null,
  });
});

trendsRoute.post("/presets/community/:id/archive", async (c) => {
  const id = c.req.param("id");
  const ok = await archivePreset(id);
  if (!ok) {
    return c.json({ error: { code: "NOT_FOUND", message: "preset not found" } }, 404);
  }
  return c.json({ ok: true, id });
});

trendsRoute.delete("/presets/community/:id", async (c) => {
  const id = c.req.param("id");
  const ok = await deletePreset(id);
  if (!ok) {
    return c.json({ error: { code: "NOT_FOUND", message: "preset not found" } }, 404);
  }
  return c.json({ ok: true, id });
});
