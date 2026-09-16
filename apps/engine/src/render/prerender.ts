/**
 * Render the stale part of the timeline while nobody is typing.
 *
 * Export is the one operation in this app measured in tens of minutes, and it
 * always happens at the worst moment: at the end, when the edit is finished and
 * the user is waiting. Meanwhile the machine sat idle through the whole edit.
 *
 * This closes that gap. When a project has been untouched for a while and the
 * render cache says part of it is stale, that part gets rendered now, so the
 * export the user eventually presses has less left to do — sometimes nothing.
 *
 * Three rules keep it from being a nuisance, which is the only way a feature
 * like this is acceptable:
 *
 *   1. Off unless the user turns it on, per project.
 *   2. It never competes. A user export evicts an in-flight pre-render
 *      immediately (see `enqueueExport`), and one is never started while the
 *      renderer is busy.
 *   3. It only replays a profile the user has actually exported with, so the
 *      result is guaranteed to be spliceable rather than speculative.
 *
 * It also refuses to retry the same document twice. A pre-render that failed
 * will fail again for the same reason, and a loop that keeps discovering this
 * every thirty seconds is worse than no feature at all.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Project } from "@lyra/timeline";
import { shouldRenderIncrementally } from "@lyra/timeline";
import { RENDERS_DIR } from "../paths.js";
import { getProjectUnscoped } from "../db/repo.js";
import { enqueueExport, rendererState } from "./queue.js";
import { loadExportProfile } from "./profile.js";
import { renderStatus } from "./status.js";

/** How long a project must be untouched before speculative work is allowed. */
const IDLE_MS = 90_000;
/** How often to look. Cheap: a DB read and a hash per enabled project. */
const TICK_MS = 20_000;

const CONFIG = resolve(RENDERS_DIR, ".cache", "prerender.json");

function readEnabled(): Record<string, boolean> {
  try {
    if (!existsSync(CONFIG)) return {};
    return JSON.parse(readFileSync(CONFIG, "utf8")) as Record<string, boolean>;
  } catch {
    return {};
  }
}

export function isPrerenderEnabled(projectId: string): boolean {
  return readEnabled()[projectId] === true;
}

export function setPrerenderEnabled(projectId: string, enabled: boolean): void {
  const all = readEnabled();
  if (enabled) all[projectId] = true;
  else delete all[projectId];
  try {
    mkdirSync(resolve(RENDERS_DIR, ".cache"), { recursive: true });
    writeFileSync(CONFIG, JSON.stringify(all, null, 2));
  } catch {
    /* non-fatal: the loop just will not pick it up */
  }
  // A project turned off mid-flight should stop now, not at the end of a pass.
  if (!enabled) attempted.delete(projectId);
}

/**
 * Document versions already attempted, so a failure is not retried on a loop.
 * In memory only: a restart is a reasonable moment to try again.
 */
const attempted = new Map<string, number>();

export interface PrerenderReport {
  projectId: string;
  action: "started" | "up-to-date" | "busy" | "not-idle" | "disabled" | "no-profile" | "already-tried" | "too-large";
  jobId?: string;
  dirtyFraction?: number;
}

/**
 * Decide and act for one project. Exported so a "Pre-render now" button can
 * reuse exactly this logic — the manual path and the idle path must not be
 * able to disagree about what is worth rendering.
 */
export async function maybePrerender(
  projectId: string,
  opts: { force?: boolean } = {},
): Promise<PrerenderReport> {
  if (!opts.force && !isPrerenderEnabled(projectId)) {
    return { projectId, action: "disabled" };
  }
  const state = rendererState();
  if (state.busy) return { projectId, action: "busy" };

  const row = await getProjectUnscoped(projectId);
  if (!row) return { projectId, action: "disabled" };
  if (!opts.force && Date.now() - row.updatedAt < IDLE_MS) {
    return { projectId, action: "not-idle" };
  }
  if (!opts.force && attempted.get(projectId) === row.version) {
    return { projectId, action: "already-tried" };
  }

  const profile = loadExportProfile(projectId);
  if (!profile) return { projectId, action: "no-profile" };

  const project = row.project as unknown as Project;
  const status = renderStatus(projectId, project, { kind: "overlay" });
  if (status.dirtyFraction === 0) return { projectId, action: "up-to-date" };

  // A cold cache means a full pass. That is legitimate — it is what makes every
  // later export cheap — but only when the user has opted in, never on `force`
  // from a button press they might not realise costs half an hour.
  if (!status.reusable && opts.force) {
    return { projectId, action: "too-large", dirtyFraction: status.dirtyFraction };
  }
  // A change too sweeping to splice would be re-rendered wholesale by the
  // export anyway; doing it twice helps nobody.
  if (
    status.reusable &&
    !shouldRenderIncrementally({
      cleanTrackIds: status.cleanTrackIds,
      dirtyTrackIds: status.dirtyTrackIds,
      dirtyFrames: status.dirty,
      dirtyFraction: status.dirtyFraction,
      invalidatedBy: status.invalidatedBy,
    })
  ) {
    return { projectId, action: "too-large", dirtyFraction: status.dirtyFraction };
  }

  attempted.set(projectId, row.version);
  const jobId = await enqueueExport(projectId, {
    background: true,
    overlayOnly: true,
    renderScale: profile.renderScale,
    excludeItemIds: profile.excludeItemIds,
    crf: profile.crf,
    codec: profile.codec,
    concurrency: profile.concurrency,
  } as Parameters<typeof enqueueExport>[1]);
  console.log(
    `[lyra-prerender] ${projectId}: ${Math.round(status.dirtyFraction * 100)}% stale, queued ${jobId}`,
  );
  return { projectId, action: "started", jobId, dirtyFraction: status.dirtyFraction };
}

let timer: NodeJS.Timeout | null = null;

/** Start the idle loop. Safe to call twice. */
export function startPrerenderLoop(): void {
  if (timer) return;
  timer = setInterval(() => {
    void (async () => {
      try {
        for (const projectId of Object.keys(readEnabled())) {
          const report = await maybePrerender(projectId);
          // One pre-render at a time: if we started one, the rest wait.
          if (report.action === "started" || report.action === "busy") break;
        }
      } catch (err) {
        console.warn("[lyra-prerender] tick failed:", err);
      }
    })();
  }, TICK_MS);
  timer.unref?.();
}

export function stopPrerenderLoop(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
