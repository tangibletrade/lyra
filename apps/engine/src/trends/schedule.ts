import { aiQueue } from "../ai/queue.js";
import { currentUserId, runWithUser } from "../auth/context.js";
import { runTrendScout, ScoutNotConfiguredError, type ScoutSummary } from "./scout.js";
import {
  getScoutSettings,
  isScoutEnabled,
  intervalMs,
} from "./settings.js";

/**
 * Trend-scout scheduling (Wave 9).
 *
 * - On engine boot we schedule a check ~10s later (never blocking boot) and then
 *   every 24h. Each check: if enabled AND lastRun is older than intervalDays,
 *   enqueue a scout run on the AI queue (concurrency 1, shared with Whisper/CLIP
 *   — heavy work is serialized).
 * - A run never rejects the boot path: errors are caught and logged.
 * - `triggerManualScout` is the shared entry for POST /api/trends/refresh and the
 *   MCP refreshTrendingPresets tool. It runs on the AI queue too, and guards
 *   against overlapping runs with an in-flight promise.
 */

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h
const BOOT_DELAY_MS = 10_000;

let inFlight: Promise<ScoutSummary> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let bootTimer: ReturnType<typeof setTimeout> | null = null;

/** Whether a scout run is currently active. */
export function isScoutRunning(): boolean {
  return inFlight !== null;
}

/**
 * Run a scout on the AI queue, coalescing concurrent callers onto one run.
 * `opts` is forwarded to runTrendScout (tests inject a stub llm here).
 */
export function triggerManualScout(
  opts?: Parameters<typeof runTrendScout>[0],
): Promise<ScoutSummary> {
  if (inFlight) return inFlight;
  // H2: capture the enqueuing user (the request that triggered the refresh, or
  // "local" for a scheduled/boot run) so the queued scout — which runs OUTSIDE
  // the request's ALS scope — resolves the OWNER's Anthropic key and reads/
  // writes its own per-user scout settings.
  const ownerId = currentUserId();
  inFlight = new Promise<ScoutSummary>((resolve, reject) => {
    aiQueue.push(() =>
      runWithUser(ownerId, async () => {
        try {
          const summary = await runTrendScout(opts);
          resolve(summary);
        } catch (err) {
          reject(err);
        }
      }),
    );
  }).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Should a scheduled (not manual) run happen now? */
async function dueForRun(): Promise<boolean> {
  if (!(await isScoutEnabled())) return false;
  const s = await getScoutSettings();
  if (!s.lastRun) return true; // never run → run now
  return Date.now() - s.lastRun >= intervalMs(s);
}

/** One scheduled check: run if due. Never throws. */
async function scheduledCheck(): Promise<void> {
  try {
    if (!(await dueForRun())) return;
    // eslint-disable-next-line no-console
    console.log("[trends] scheduled scout is due — enqueuing");
    await triggerManualScout();
  } catch (err) {
    if (err instanceof ScoutNotConfiguredError) {
      // No key — silently skip; the tab shows the setup state.
      return;
    }
    // eslint-disable-next-line no-console
    console.warn(
      "[trends] scheduled scout failed:",
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Install the boot + interval schedule. Called once from engine boot. Returns
 * immediately (the first check is deferred), so it NEVER blocks boot.
 */
export function scheduleTrendScout(): void {
  bootTimer = setTimeout(() => {
    void scheduledCheck();
  }, BOOT_DELAY_MS);
  // Node timers keep the process alive; unref so tests/shutdown aren't blocked.
  bootTimer.unref?.();

  timer = setInterval(() => {
    void scheduledCheck();
  }, CHECK_INTERVAL_MS);
  timer.unref?.();
}

/** Stop the schedule (for clean shutdown / tests). */
export function stopTrendSchedule(): void {
  if (timer) clearInterval(timer);
  if (bootTimer) clearTimeout(bootTimer);
  timer = null;
  bootTimer = null;
}
