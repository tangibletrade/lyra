import {
  ensureBrowser,
  selectComposition,
  renderMedia,
} from "@remotion/renderer";
import { resolve } from "node:path";
import { nanoid } from "nanoid";
import { RENDERS_DIR } from "../paths.js";
import {
  createExport,
  updateExport,
  getExport,
  getProject,
  type ExportRow,
} from "../db/repo.js";
import { getClient } from "../db/client.js";
import { broadcast } from "../ws.js";
import { getServeUrl } from "./bundle.js";
import { CHROMIUM_OPTIONS } from "./chromium.js";
import {
  buildInputProps,
  type CanvasOverrides,
  type RenderInputProps,
} from "./input-props.js";

/** Remotion's inputProps type wants a Record; our props are structurally ok. */
function asProps(p: RenderInputProps): Record<string, unknown> {
  return p as unknown as Record<string, unknown>;
}

/**
 * Fail any export left mid-flight by a restart. Call once at boot, after initDb.
 *
 * The queue is in-memory, so a restart drops the worker and every queued job
 * with it — but the `exports` rows stay exactly as they were. A job that was
 * "rendering" therefore stays "rendering" forever, with no process behind it:
 * the activity feed shows a render in progress, the UI shows a spinner, and
 * `getExportStatus` never resolves. Under `tsx watch` that happens on any file
 * save, so ghost rows accumulate quietly and read as CPU contention that isn't
 * there.
 *
 * Unlike analysis (see resumeAnalysisJobs) these are NOT re-queued. A render is
 * expensive, the user may no longer want it, and silently restarting minutes of
 * encoding on every save is worse than telling them it stopped. They get an
 * explicit error and can re-export.
 */
export async function reapInterruptedExports(): Promise<number> {
  const db = getClient();
  const res = await db.execute({
    sql: `UPDATE exports SET status = 'error', error = ?
          WHERE status IN ('queued', 'rendering')`,
    args: ["Interrupted by an engine restart — re-run the export."],
  });
  return res.rowsAffected ?? 0;
}

/**
 * In-process export job queue (concurrency 1). enqueueExport creates a queued
 * `exports` row and returns a jobId, then a single worker drains the queue:
 * select composition -> renderMedia (h264) -> data/renders/<jobId>.mp4, writing
 * throttled progress to the exports row + broadcasting export:progress over WS.
 */

export interface ExportOpts extends CanvasOverrides {
  crf?: number;
  // Inherits `docOverride?: Project` from CanvasOverrides (15-P2 export matrix):
  // when set, the queued job renders that in-memory doc verbatim (already
  // resized + reframed to the target aspect) instead of loading the stored
  // project — so vertical/square matrix jobs never mutate the real project.
}

interface QueuedJob {
  jobId: string;
  projectId: string;
  opts: ExportOpts;
}

const queue: QueuedJob[] = [];
let running = false;

function outputPathFor(jobId: string): string {
  return resolve(RENDERS_DIR, `${jobId}.mp4`);
}

function outputUrlFor(jobId: string): string {
  return `/media/renders/${jobId}.mp4`;
}

async function setStatus(
  row: ExportRow,
  patch: Partial<ExportRow>,
  broadcastMsg = true,
): Promise<ExportRow> {
  const next: ExportRow = { ...row, ...patch };
  await updateExport(next);
  if (broadcastMsg) {
    broadcast(next.projectId, {
      type: "export:progress",
      jobId: next.jobId,
      status: next.status,
      progress: next.progress,
      outputUrl: next.status === "done" ? outputUrlFor(next.jobId) : undefined,
    });
  }
  return next;
}

/** Create a queued export and return its jobId. Kicks the worker. */
export async function enqueueExport(
  projectId: string,
  opts: ExportOpts = {},
): Promise<string> {
  const jobId = `exp_${nanoid(12)}`;
  const row: ExportRow = {
    jobId,
    projectId,
    status: "queued",
    progress: 0,
    createdAt: Date.now(),
  };
  await createExport(row);
  broadcast(projectId, {
    type: "export:progress",
    jobId,
    status: "queued",
    progress: 0,
  });
  queue.push({ jobId, projectId, opts });
  void drain();
  return jobId;
}

export async function getExportJob(jobId: string): Promise<{
  jobId: string;
  status: ExportRow["status"];
  progress: number;
  outputUrl?: string;
  error?: string;
} | null> {
  const row = await getExport(jobId);
  if (!row) return null;
  return {
    jobId: row.jobId,
    status: row.status,
    progress: row.progress,
    outputUrl: row.status === "done" ? outputUrlFor(row.jobId) : undefined,
    error: row.error,
  };
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      await runJob(job);
    }
  } finally {
    running = false;
  }
}

async function runJob(job: QueuedJob): Promise<void> {
  const { jobId, projectId, opts } = job;
  let row = await getExport(jobId);
  if (!row) return;

  try {
    row = await setStatus(row, { status: "rendering", progress: 0 });

    const inputProps = await buildInputProps(projectId, {
      width: opts.width,
      height: opts.height,
      fps: opts.fps,
      docOverride: opts.docOverride,
    });
    if (!inputProps) throw new Error(`project not found: ${projectId}`);

    await ensureBrowser();
    const serveUrl = await getServeUrl();

    const composition = await selectComposition({
      serveUrl,
      id: "Timeline",
      inputProps: asProps(inputProps),
      chromiumOptions: CHROMIUM_OPTIONS,
    });

    const outputLocation = outputPathFor(jobId);
    let lastBroadcast = 0;

    await renderMedia({
      composition,
      serveUrl,
      codec: "h264",
      crf: opts.crf ?? 20,
      outputLocation,
      inputProps: asProps(inputProps),
      chromiumOptions: CHROMIUM_OPTIONS,
      onProgress: ({ progress }) => {
        const now = Date.now();
        if (now - lastBroadcast < 500 && progress < 1) return;
        lastBroadcast = now;
        void updateExport({ ...row!, status: "rendering", progress });
        broadcast(projectId, {
          type: "export:progress",
          jobId,
          status: "rendering",
          progress,
        });
      },
    });

    row = await setStatus(row, {
      status: "done",
      progress: 1,
      outputPath: outputLocation,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console
    console.error(`[lyra-render] export ${jobId} failed:`, err);
    if (row) {
      await setStatus(row, { status: "error", progress: row.progress, error: message });
    }
  }
}

/** Guard: returns true if the project exists (used by the route for 404). */
export async function projectExists(projectId: string): Promise<boolean> {
  return (await getProject(projectId)) !== null;
}
