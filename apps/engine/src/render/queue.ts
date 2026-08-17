import {
  ensureBrowser,
  selectComposition,
  renderMedia,
} from "@remotion/renderer";
import { resolve, join } from "node:path";
import { cpus, tmpdir, freemem } from "node:os";
import { readdir, stat, rm } from "node:fs/promises";
import type { Dirent } from "node:fs";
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
 * How many frames to render in parallel.
 *
 * We force the `swiftshader` software GL backend (see chromium.ts — the
 * hardware backend crashes the GPU process on this host), so every frame is
 * rasterised on the CPU and export speed is almost purely a function of how
 * many frames are in flight. Passing nothing let Remotion pick a conservative
 * default, which on a 224s 1080x1920 project rendered at roughly 1% per
 * minute — about 100 minutes, which reads as "stuck" long before it finishes.
 *
 * The ceiling is RAM, not cores: each worker is a Chromium tab holding decoded
 * frames, so over-subscribing swaps and ends up SLOWER than serial. That is why
 * this defaults to half the logical cores rather than all of them, and why it is
 * env-overridable — the right number depends on what else the machine is doing
 * (during development this box has had well under 2GB free, where even 4 is
 * ambitious). Raise LYRA_EXPORT_CONCURRENCY on a dedicated render host.
 */
function exportConcurrency(): number {
  const env = Number(process.env.LYRA_EXPORT_CONCURRENCY);
  if (Number.isFinite(env) && env >= 1) return Math.floor(env);
  const cores = cpus().length || 4;
  return Math.max(2, Math.min(8, Math.floor(cores / 2)));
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

/** Remotion's per-render asset cache: `<tmpdir>/remotion-v4-<version>-assets<id>`. */
const REMOTION_TMP_PREFIX = "remotion-v4-";
/** Old enough that no live render could still own it (renders are minutes). */
const STALE_TMP_HOURS = 3;

/**
 * Delete Remotion asset caches left behind by renders that never shut down
 * cleanly.
 *
 * Remotion removes its own cache when renderMedia finishes, so an orphan means
 * the process died first — which is exactly what reapInterruptedExports() above
 * exists for. Every engine restart mid-render therefore leaks a directory the
 * size of the footage that render touched (0.4-4.5 GB each here), and nothing
 * ever collected them: 166 accumulated to ~17 GB and the next export failed
 * with `ENOSPC: no space left on device` at 0%, which reads as a render bug
 * rather than a full disk.
 *
 * Ages out rather than clearing the prefix wholesale so a concurrently running
 * export's own cache is never pulled out from under it. Best-effort by design —
 * a temp file we cannot delete must not stop the engine from starting.
 */
export async function sweepStaleRenderCaches(): Promise<{
  removed: number;
  bytes: number;
}> {
  const dir = tmpdir();
  let removed = 0;
  let bytes = 0;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { removed: 0, bytes: 0 };
  }
  const cutoff = Date.now() - STALE_TMP_HOURS * 3600_000;
  for (const name of entries) {
    if (!name.startsWith(REMOTION_TMP_PREFIX)) continue;
    const full = join(dir, name);
    try {
      const st = await stat(full);
      if (!st.isDirectory() || st.mtimeMs > cutoff) continue;
      bytes += await dirSize(full);
      await rm(full, { recursive: true, force: true });
      removed++;
    } catch {
      // Locked by another process, already gone, or not ours to delete.
    }
  }
  return { removed, bytes };
}

/** Recursive byte total, best-effort — used only to report what was reclaimed. */
async function dirSize(dir: string): Promise<number> {
  let total = 0;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(full);
    else {
      try {
        total += (await stat(full)).size;
      } catch {
        /* raced with deletion */
      }
    }
  }
  return total;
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
      concurrency: exportConcurrency(),
      // Frames go straight into the encoder, so the intermediate format only
      // affects how fast Chromium can hand each frame over. JPEG encodes
      // markedly faster than PNG and its lossiness is invisible ahead of an
      // h264 pass that is about to quantise far harder than this does.
      imageFormat: "jpeg",
      jpegQuality: 90,
      // BACKSTOP, not the fix: the real fix is input-props.ts serving the
      // smaller generated proxy for video so OffthreadVideo's one-time
      // full-file download rarely gets close to a timeout at all. This raises
      // Remotion's delayRender default (30s) so an unusually large asset (or
      // a proxy-less original, or a slow moment for the box) still has real
      // headroom instead of dying right at the edge like the observed
      // video_15/original.mov failure did.
      timeoutInMilliseconds: 120_000,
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
