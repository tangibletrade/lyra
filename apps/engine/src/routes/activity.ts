import { Hono } from "hono";
import { aiQueue } from "../ai/queue.js";
import { listAssets, listRecentExports } from "../db/repo.js";

/**
 * Activity — what the engine is doing right now.
 *
 * Long-running work (Whisper transcription, CLIP tagging, renders) previously
 * ran with no user-visible state at all: `aiQueue.pending` existed but was
 * never surfaced, so a queue that was draining normally and a queue that was
 * wedged looked identical from the editor — a spinner, indefinitely. That
 * ambiguity is what turned several stalls into guesswork.
 *
 * One polled endpoint rather than a WS feed: this is a few small reads, the
 * panel is only open when someone is looking, and a poll cannot itself get
 * stuck in a way that hides a stall — which is the failure mode we are trying
 * to make visible in the first place.
 */

export const activityRoute = new Hono();

activityRoute.get("/activity", async (c) => {
  const projectId = c.req.query("projectId");

  const ai = aiQueue.snapshot();
  const exports = (await listRecentExports(12).catch(() => []))
    .filter((e) => (projectId ? e.projectId === projectId : true))
    // idle pre-renders are not activity the user initiated
    .filter((e) => !e.jobId.startsWith("bg_"))
    .map((e) => ({
      jobId: e.jobId,
      projectId: e.projectId,
      status: e.status,
      progress: e.progress,
      error: e.error,
      createdAt: e.createdAt,
    }));

  // Per-asset analysis stages, so "transcribing 36 clips" is legible as
  // progress rather than a single opaque number. Only assets with something
  // in flight or failed are worth showing.
  let analysis: Array<{ assetId: string; filename: string; stages: Record<string, string> }> = [];
  if (projectId) {
    const assets = await listAssets(projectId).catch(() => []);
    analysis = assets
      .filter((a) => {
        const st = a.analysis;
        if (!st) return false;
        return Object.values(st).some(
          (v) => v === "pending" || v === "running" || v === "failed",
        );
      })
      .map((a) => ({
        assetId: a.id,
        filename: a.filename,
        stages: (a.analysis ?? {}) as Record<string, string>,
      }));
  }

  return c.json({
    ai,
    exports,
    analysis,
    // Reaching this at all proves the engine's event loop is responsive —
    // the wedged-but-listening state answers nothing.
    serverTime: Date.now(),
  });
});
