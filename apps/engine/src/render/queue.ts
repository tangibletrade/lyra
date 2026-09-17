import {
  ensureBrowser,
  selectComposition,
  renderMedia,
  makeCancelSignal,
} from "@remotion/renderer";
import { resolve, join } from "node:path";
import { cpus, tmpdir, freemem } from "node:os";
import { readdir, stat, rm } from "node:fs/promises";
import { existsSync, type Dirent } from "node:fs";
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
import { withSoftwareGlFallback } from "./chromium.js";
import { planIncremental, saveCache, spliceRender, describePlan } from "./incremental.js";
import { saveExportProfile } from "./profile.js";
import { applyMasterBusInPlace } from "./master-bus.js";
import { inspectRender, type RenderReport, type InspectExpectations } from "./inspect.js";
import { ensureMezzaninesForProject } from "../media/process.js";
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
 * Whether the rendered doc should produce any audible sound: an unmuted
 * audio item, or a video item with volume > 0, on a track that is neither
 * muted nor hidden. Backs the NO_AUDIO finding — a silent export from a doc
 * that never had sound is expected, not a bug.
 */
function projectHasAudibleContent(project: RenderInputProps["project"]): boolean {
  for (const track of project.tracks) {
    if (track.muted || track.hidden) continue;
    for (const item of track.items) {
      if ((item.type === "audio" || item.type === "video") && item.volume > 0) {
        return true;
      }
    }
  }
  return false;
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
 * Rough memory a render needs, in bytes, for one frame size and worker count.
 *
 * HEURISTIC, calibrated on this box rather than derived — a decoded frame is
 * only the visible part of the cost (Chromium tab, swiftshader raster surfaces,
 * the decoder's own buffers, the encoder pipeline all scale with frame area
 * too). Two measured points anchor it:
 *
 *   1080x1920 (2.07MP) FAILED with ~0.95GB free, even at concurrency 1
 *    720x1280 (0.92MP) SUCCEEDED with ~0.95GB free
 *
 * and the same 1920x1440 (2.76MP) footage exported fine hours earlier when the
 * machine had room — so this is a moving environmental limit, not a codec or
 * file property. The multiplier puts the cutoff between those two points.
 */
function estimateRenderMemoryBytes(
  width: number,
  height: number,
  concurrency: number,
): number {
  const frameBytes = Math.max(1, width) * Math.max(1, height) * 4;
  const BASE = 350 * 1024 * 1024; // browser + encoder, independent of size
  const PER_WORKER_FRAMES = 64; // in-flight + decoder + raster surfaces
  return BASE + frameBytes * PER_WORKER_FRAMES * Math.max(1, concurrency);
}

/**
 * Refuse a render that cannot fit in free memory, with an error that says so.
 *
 * Without this the failure surfaces from the compositor as
 *
 *   Compositor error: No frame found at position 36352 for source …
 *
 * which reads as a corrupt, unseekable, or wrong-codec file. It is none of
 * those: the frame exists and the file is fine, the allocation for it just
 * failed. That message cost a long investigation down through keyframe density,
 * worker concurrency, container timebases and audio streams before free memory
 * turned out to be the whole story — so the point of this guard is diagnostic
 * honesty, not cleverness. Returns the concurrency to use (reduced to fit when
 * that is enough) and throws only when even a single worker cannot fit.
 *
 * Set LYRA_SKIP_MEMORY_PREFLIGHT=1 to bypass — the estimate is a heuristic and
 * should never be the reason a render that WOULD have worked is refused.
 */
function preflightMemory(
  width: number,
  height: number,
  requested: number,
): number {
  if (process.env.LYRA_SKIP_MEMORY_PREFLIGHT === "1") return requested;
  const free = freemem();
  if (!Number.isFinite(free) || free <= 0) return requested;
  for (let c = requested; c >= 1; c--) {
    if (estimateRenderMemoryBytes(width, height, c) <= free) {
      if (c < requested) {
        console.log(
          `[lyra-engine] render memory tight (${mb(free)} free): concurrency ${requested} -> ${c}`,
        );
      }
      return c;
    }
  }
  const need = estimateRenderMemoryBytes(width, height, 1);
  throw new Error(
    `NOT_ENOUGH_MEMORY: rendering ${width}x${height} needs roughly ${mb(need)} ` +
      `but only ${mb(free)} is free. The frames are fine — the machine cannot ` +
      `hold them. Close some applications and retry, export a smaller size, or ` +
      `set LYRA_SKIP_MEMORY_PREFLIGHT=1 to try anyway.`,
  );
}

function mb(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)}MB`;
}

/**
 * Ceiling for Remotion's decoded-frame cache, in bytes.
 *
 * Sized against FREE memory rather than installed memory, because installed is
 * not what the render gets. Falls back to a conservative fixed budget when the
 * OS figure is unavailable, and is env-overridable for a dedicated render host
 * where a much larger cache is a straight speed win.
 */
function offthreadCacheBytes(): number {
  const env = Number(process.env.LYRA_OFFTHREAD_CACHE_MB);
  if (Number.isFinite(env) && env >= 32) return Math.floor(env) * 1024 * 1024;
  const freeBytes = freemem();
  // Half of what is free, clamped to [128MB, 1GB]. Half leaves room for the
  // Chromium workers themselves, which are the other big consumer.
  const half = Number.isFinite(freeBytes) && freeBytes > 0 ? freeBytes / 2 : 0;
  const clamped = Math.min(1024 * 1024 * 1024, Math.max(128 * 1024 * 1024, half));
  return Math.floor(clamped);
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
  /**
   * Override the frame-render worker count for this job (see
   * exportConcurrency). Exposed because concurrency is the prime suspect
   * whenever the compositor reports "No frame found at position": every worker
   * seeks into the same source file independently, and a project built from one
   * long clip concentrates all of that on a single file. Being able to pin a
   * single export to 1 turns that from a guess into a measurement.
   */
  concurrency?: number;
  /**
   * Draft quality: source video from the proxy rather than the original.
   *
   * Decode is the bottleneck on a 4K source — every frame decodes 2160x3840
   * regardless of the output size — so this is the one lever that changes
   * render time by an order of magnitude. Softer picture, deliberately opt-in.
   */
  draft?: boolean;
  /**
   * Render the OVERLAYS ONLY, on transparency, as ProRes 4444.
   *
   * The HDR path. Chromium composites to an 8-bit SDR framebuffer, so any
   * footage routed through it comes out tone-mapped no matter how the encoder
   * is configured — which is why an HDR source exported normally arrives
   * washed out and oversaturated. Instead: cut and scale the 10-bit original
   * in ffmpeg (HDR intact), render just the captions/graphics here with an
   * alpha channel, and composite. Video tracks are dropped from the doc for
   * this pass, so nothing HDR ever reaches the browser.
   */
  /**
   * Items to leave OUT of this render. Used by the HDR path: B-roll that is
   * itself HDR gets composited from its original in ffmpeg, so drawing it in
   * the overlay too would stack an SDR copy on top of the HDR one.
   */
  excludeItemIds?: string[];
  /**
   * Render the composition at this multiple of its native size.
   *
   * NOT the same as passing width/height: those REPLACE the canvas, so every
   * absolute-px transform and fontSize stays where it was in a bigger frame —
   * a caption pinned at y -616 on a 1920 canvas lands 34% down a 3840 one
   * instead of 17.9%, and type ends up half the intended size. `scale` is
   * Remotion's own device-pixel-ratio knob: the layout is unchanged and every
   * pixel is rendered larger.
   */
  renderScale?: number;
  /**
   * Render only [from, to] frames, inclusive.
   *
   * Exists so a small change does not cost a whole pass. Adjusting one B-roll
   * clip's brightness touches ~133 of 4143 frames; re-rendering all of them
   * takes 25 minutes to redo work that was already correct. ProRes 4444 is
   * all-intra, so a partial render splices into a previous one at any frame
   * boundary with a stream copy.
   */
  frameRange?: [number, number];
  overlayOnly?: boolean;
  /**
   * Queued by the idle pre-renderer rather than by a person.
   *
   * A background pass exists only to make the next real export cheap, so it
   * must never be in anyone's way: it yields the machine the moment a user
   * export is queued, and it is cancelled rather than queued ahead of one.
   */
  background?: boolean;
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

/**
 * Cancellation for the job currently rendering, plus the ids of queued jobs a
 * caller has asked to drop.
 *
 * Renders here run for tens of minutes, and until now the only way to stop one
 * was to restart the engine — which also kills anything else in flight and
 * leaves the row stuck until `reapInterruptedExports` marks it failed on boot.
 * Remotion exposes `makeCancelSignal()` for exactly this, so a cancel can be
 * cooperative: the render stops at its next checkpoint and the row settles as
 * "cancelled" rather than "error", which is a different thing and should read
 * differently in the UI.
 */
let activeJobId: string | null = null;
let activeCancel: (() => void) | null = null;
const cancelledIds = new Set<string>();
/** Jobs the idle pre-renderer owns, so a user export can evict them. */
const backgroundIds = new Set<string>();

/** Is the renderer occupied, and by whose work? For the idle pre-renderer. */
export function rendererState(): {
  busy: boolean;
  activeJobId: string | null;
  activeIsBackground: boolean;
  queued: number;
} {
  return {
    busy: activeJobId !== null || queue.length > 0,
    activeJobId,
    activeIsBackground: activeJobId !== null && backgroundIds.has(activeJobId),
    queued: queue.length,
  };
}

/**
 * Did this error come from our own cancel, rather than a genuine failure?
 *
 * Remotion ships `isUserCancelledRender` but only in the JS — it is not
 * re-exported from the package's type declarations (index.d.ts exposes just
 * `CancelSignal` and `makeCancelSignal`), so importing it does not typecheck.
 * Matching its own message constants is the stable alternative; `cancelledIds`
 * is checked alongside this anyway, so a wording change upstream degrades to
 * "still recognised as a cancel" rather than "reported as a crash".
 */
/**
 * Chromium died, as opposed to the render failing on its own terms.
 *
 * Remotion surfaces this as a bare "Page crashed!" (or a target/session close)
 * and it is a memory failure in practice: the same job that dies at 2 workers
 * completes at 1. Observed twice on a 2160x3840 overlay pass — once at progress
 * 0, once at ~33% — each time costing the whole pass.
 */
function isPageCrash(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /page crashed|target closed|session closed|websocket connection closed/i.test(msg);
}

function isCancelError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("got cancelled");
}

/**
 * Cancel a queued or rendering export. Returns what actually happened so the
 * caller can distinguish "stopped it" from "there was nothing to stop".
 */
export function cancelExport(jobId: string): {
  cancelled: boolean;
  state: "rendering" | "queued" | "not-found";
} {
  if (activeJobId === jobId) {
    // Always record the intent. A job can be claimed by the worker before it
    // has a cancel signal to pull, and in that window the only thing that can
    // stop it is runJob seeing its id here when it starts.
    cancelledIds.add(jobId);
    activeCancel?.();
    return { cancelled: true, state: "rendering" };
  }
  const idx = queue.findIndex((j) => j.jobId === jobId);
  if (idx >= 0) {
    queue.splice(idx, 1);
    cancelledIds.add(jobId);
    return { cancelled: true, state: "queued" };
  }
  return { cancelled: false, state: "not-found" };
}

// ProRes has to land in a .mov — an alpha ProRes stream in an .mp4 is not a
// combination most tools will open, so the overlay pass gets its own extension.
function extFor(overlayOnly?: boolean): string {
  return overlayOnly ? "mov" : "mp4";
}

function outputPathFor(jobId: string, overlayOnly?: boolean): string {
  return resolve(RENDERS_DIR, `${jobId}.${extFor(overlayOnly)}`);
}

// Status rows do not carry the render options, so resolve by what is actually
// on disk rather than threading the flag through every caller.
function outputUrlFor(jobId: string): string {
  const mov = resolve(RENDERS_DIR, `${jobId}.mov`);
  return existsSync(mov)
    ? `/media/renders/${jobId}.mov`
    : `/media/renders/${jobId}.mp4`;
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
      report: next.status === "done" ? next.report : undefined,
    });
  }
  return next;
}

/** Create a queued export and return its jobId. Kicks the worker. */
export async function enqueueExport(
  projectId: string,
  opts: ExportOpts = {},
): Promise<string> {
  // The prefix, not just the in-memory set, marks a background job: it survives
  // a restart, so a pre-render cancelled by an engine reload can still be kept
  // out of the user's export list instead of showing up there as a failure.
  const jobId = `${opts.background ? "bg" : "exp"}_${nanoid(12)}`;
  if (opts.background) {
    backgroundIds.add(jobId);
  } else {
    // A person is waiting. Drop any speculative work rather than making them
    // queue behind it — the pre-render is an optimisation, not a commitment.
    for (const queued of [...queue]) {
      if (backgroundIds.has(queued.jobId)) cancelExport(queued.jobId);
    }
    if (activeJobId && backgroundIds.has(activeJobId)) cancelExport(activeJobId);
  }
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
  // Remember what a person asked for, so the idle pre-renderer can keep that
  // exact output warm instead of producing something unspliceable.
  if (!opts.background) saveExportProfile(projectId, opts as unknown as Record<string, unknown>);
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
  report?: RenderReport;
} | null> {
  const row = await getExport(jobId);
  if (!row) return null;
  return {
    jobId: row.jobId,
    status: row.status,
    progress: row.progress,
    outputUrl: row.status === "done" ? outputUrlFor(row.jobId) : undefined,
    error: row.error,
    report: row.report,
  };
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      // Claim it synchronously. Between the shift and the point runJob sets
      // activeJobId (which is after an await) the job is in neither place, and a
      // cancel arriving in that window silently found nothing to stop — leaving
      // the row at "rendering" forever with no process behind it.
      activeJobId = job.jobId;
      try {
        await runJob(job);
      } finally {
        // runJob has early-return paths that never reach its own cleanup, and a
        // stale activeJobId reads as "the renderer is busy" forever — which
        // would stop the idle pre-renderer from ever running again.
        if (activeJobId === job.jobId) {
          activeJobId = null;
          activeCancel = null;
        }
        cancelledIds.delete(job.jobId);
        backgroundIds.delete(job.jobId);
      }
    }
  } finally {
    running = false;
  }
}

async function runJob(job: QueuedJob): Promise<void> {
  const { jobId, projectId, opts } = job;
  let row = await getExport(jobId);
  if (!row) return;

  // Dropped from the queue before it ever started.
  if (cancelledIds.has(jobId)) {
    cancelledIds.delete(jobId);
    await setStatus(row, { status: "error", progress: 0, error: "Cancelled" });
    return;
  }

  const { cancelSignal, cancel } = makeCancelSignal();
  activeJobId = jobId;
  activeCancel = cancel;

  try {
    row = await setStatus(row, { status: "rendering", progress: 0 });

    // Render-safe copies for the clips in the cut only (media/process.ts).
    // Deferred from ingest so a 10 GB upload is not re-encoded whole before
    // anyone has chosen a clip.
    await ensureMezzaninesForProject(projectId, opts.docOverride as never).catch(() => []);

    const inputProps = await buildInputProps(projectId, {
      width: opts.width,
      height: opts.height,
      fps: opts.fps,
      docOverride: opts.docOverride,
      preferProxy: opts.draft === true,
    });
    if (!inputProps) throw new Error(`project not found: ${projectId}`);

    await ensureBrowser();
    const serveUrl = await getServeUrl();

    // Overlay pass: strip every video track so no footage reaches Chromium,
    // and tell the composition to drop its black plate.
    //
    // Built BEFORE selectComposition on purpose. Remotion resolves props at
    // selectComposition and the returned composition carries them; handing
    // renderMedia a different inputProps afterwards does not fully override
    // that. Selecting with the unstripped props therefore rendered the opaque
    // plate anyway, producing a file that had a real alpha channel and was
    // 100% opaque inside it — every surface check passing while the output was
    // useless. Both calls must see the same props.
    // Strip only the BASE video track — the bottom-most one, which is the plate
    // the HDR pipeline supplies from the original footage. Everything stacked
    // above it (B-roll cutaways, captions) still has to be drawn, or the
    // overlay comes back with the cutaways missing and the composite shows the
    // talking head where a cutaway should be.
    //
    // Lower track index paints on top (ARCHITECTURE.md), so the base is the
    // video track with the HIGHEST index. With a single video track this is
    // exactly the old "drop every video track" behaviour.
    const excluded = new Set(opts.excludeItemIds ?? []);
    const baseTrackId = opts.overlayOnly
      ? [...inputProps.project.tracks]
          .filter((t: { kind: string }) => t.kind === "video")
          .sort((a: { index: number }, b: { index: number }) => b.index - a.index)[0]?.id
      : undefined;
    const renderProps = opts.overlayOnly
      ? {
          ...inputProps,
          project: {
            ...inputProps.project,
            tracks: inputProps.project.tracks
              .filter((t: { id: string }) => t.id !== baseTrackId)
              .map((t: { items: Array<{ id: string }> }) =>
                excluded.size === 0
                  ? t
                  : { ...t, items: t.items.filter((it) => !excluded.has(it.id)) },
              ),
          },
          transparent: true,
        }
      : inputProps;

    // One backend decision for the whole job: selectComposition and renderMedia
    // must agree, and the fallback has to cover both (the GPU failure shows up
    // in whichever runs first).
    const composition = await withSoftwareGlFallback(
      (chromiumOptions) =>
        selectComposition({
          serveUrl,
          id: "Timeline",
          inputProps: asProps(renderProps as RenderInputProps),
          chromiumOptions,
        }),
      `export ${jobId} selectComposition`,
    );

    // Reuse the previous pass for frames that did not change.
    //
    // Only the overlay/alpha path for now: ProRes 4444 is all-intra, so a
    // splice is a stream copy landing exactly on frame boundaries. An explicit
    // frameRange from the caller wins — it is a deliberate instruction, not
    // something to second-guess.
    let spliceFellBack: string | null = null;
    const incremental =
      opts.overlayOnly && !opts.frameRange
        ? planIncremental(projectId, inputProps.project as unknown as Parameters<typeof planIncremental>[1], {
            kind: "overlay",
            fps: composition.fps,
            width: Math.round(composition.width * (opts.renderScale ?? 1)),
            height: Math.round(composition.height * (opts.renderScale ?? 1)),
            totalFrames: composition.durationInFrames,
          })
        : null;
    if (incremental) {
      // eslint-disable-next-line no-console
      console.log(`[lyra-render] ${jobId} ${describePlan(incremental)}`);
    }

    const outputLocation = outputPathFor(jobId, opts.overlayOnly);
    // A partial render writes the patch aside; the spliced result takes the
    // real output path only once its frame count checks out.
    const renderTarget = incremental ? `${outputLocation}.patch.mov` : outputLocation;
    let lastBroadcast = 0;

    // Retry a Chromium crash at lower concurrency instead of failing the job.
    // Halving until 1 costs a restart of the pass but beats losing it outright;
    // a crash is not a deterministic failure, so re-running the same work at
    // less memory pressure usually just completes.
    const startConcurrency = preflightMemory(
      composition.width,
      composition.height,
      opts.concurrency ?? exportConcurrency(),
    );
    const runRenderWithCrashBackoff = async (
      attempt: (c: number) => Promise<unknown>,
    ): Promise<void> => {
      let c = startConcurrency;
      for (;;) {
        try {
          await attempt(c);
          return;
        } catch (err) {
          // A cancel tears Chromium down, and the error that surfaces from that
          // teardown ("Target closed", "Session closed") is indistinguishable
          // from a genuine crash by message alone. Without this check a
          // cancelled render RETRIES instead of stopping — it re-enters the
          // loop, rewrites the row to "rendering 0%", and the job never settles.
          if (cancelledIds.has(jobId)) throw err;
          if (!isPageCrash(err) || c <= 1) throw err;
          const next = Math.max(1, Math.floor(c / 2));
          // eslint-disable-next-line no-console
          console.warn(
            `[lyra-render] ${jobId}: Chromium crashed at concurrency ${c}; retrying at ${next}`,
          );
          c = next;
          await updateExport({ ...row!, status: "rendering", progress: 0 });
          broadcast(projectId, { type: "export:progress", jobId, status: "rendering", progress: 0 });
        }
      }
    };

    // A cancel that arrives during setup — mezzanines, input props, browser
    // launch — has nothing watching for it: the cancelSignal is armed but no
    // render is listening yet, and handing renderMedia an already-fired signal
    // left the job neither running nor settled, with its row stuck on
    // "rendering" forever. Checking here makes that window deterministic.
    if (cancelledIds.has(jobId)) throw new Error("Render got cancelled");

    await runRenderWithCrashBackoff((renderConcurrency) =>
      withSoftwareGlFallback((chromiumOptions) => renderMedia({
      composition,
      serveUrl,
      // ProRes 4444 is the alpha-capable codec here; CRF is an x264 concept and
      // must not be sent with it.
      ...(opts.overlayOnly
        ? { codec: "prores" as const, proResProfile: "4444" as const }
        : { codec: "h264" as const, crf: opts.crf ?? 20 }),
      outputLocation: renderTarget,
      inputProps: asProps(renderProps as RenderInputProps),
      chromiumOptions,
      concurrency: renderConcurrency,
      // Frames go straight into the encoder, so the intermediate format only
      // affects how fast Chromium can hand each frame over. JPEG encodes
      // markedly faster than PNG and its lossiness is invisible ahead of an
      // h264 pass that is about to quantise far harder than this does.
      // JPEG cannot carry alpha, and Remotion's own guidance is to use PNG
      // whenever colour transforms matter — so the overlay pass switches.
      // JPEG cannot carry alpha, and Remotion's own guidance is to use PNG
      // whenever colour transforms matter — so the overlay pass switches.
      //
      // `pixelFormat` is NOT optional here. The ProRes 4444 profile only sets
      // the container tag (ap4h); without an alpha-capable pixel format the
      // frames encode as 4:2:2 with no alpha plane, and the result looks
      // correct by every surface check — right codec, right tag, right size —
      // while every pixel comes back fully opaque.
      ...(opts.overlayOnly
        ? { imageFormat: "png" as const, pixelFormat: "yuva444p10le" as const }
        : { imageFormat: "jpeg" as const, jpegQuality: 90 }),
      // Bound the compositor's decoded-frame cache.
      //
      // Left unset, Remotion sizes this against total system memory, which is
      // the wrong quantity on a workstation that is already swapping: this box
      // has 31.7GB installed but has been observed with 0.78GB actually free
      // and 61GB committed. When the cache cannot get the memory it assumed, a
      // frame that plainly exists in the file goes missing and the render dies
      // with
      //
      //   Compositor error: No frame found at position 10752 for source …
      //
      // which reads as a corrupt or unseekable file and is nothing of the kind.
      // Measured on a 13s 1080x1920 clip: failed at 0.70s and 1.03s — the very
      // start of the video — while single-frame stills of the same composition
      // always succeeded, because one frame is a trivial allocation. Sparse
      // keyframes and worker concurrency were both ruled out first; it still
      // failed at 1 worker against a CFR re-encode with a keyframe every second.
      offthreadVideoCacheSizeInBytes: offthreadCacheBytes(),
      // BACKSTOP, not the fix: the real fix is input-props.ts serving the
      // smaller generated proxy for video so OffthreadVideo's one-time
      // full-file download rarely gets close to a timeout at all. This raises
      // Remotion's delayRender default (30s) so an unusually large asset (or
      // a proxy-less original, or a slow moment for the box) still has real
      // headroom instead of dying right at the edge like the observed
      // video_15/original.mov failure did.
      timeoutInMilliseconds: 120_000,
      // Lets cancelExport() stop a render at its next checkpoint instead of
      // requiring an engine restart.
      ...(opts.renderScale && opts.renderScale !== 1 ? { scale: opts.renderScale } : {}),
      ...(opts.frameRange
        ? { frameRange: opts.frameRange }
        : incremental
          ? { frameRange: incremental.frameRange }
          : {}),
      cancelSignal,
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
    }), `export ${jobId} renderMedia`));

    // splice the patch onto the previous pass
    //
    // If anything about the splice does not check out — a frame count that is
    // not exactly right, a missing base, an ffmpeg failure — the whole
    // incremental attempt is abandoned and the job re-renders in full. The
    // cost of being wrong here is a file that plays and is wrong somewhere in
    // the middle, which is far more expensive than the minutes saved.
    if (incremental) {
      try {
        await spliceRender({
          basePath: incremental.basePath,
          patchPath: renderTarget,
          outPath: outputLocation,
          from: incremental.frameRange[0],
          to: incremental.frameRange[1],
          fps: composition.fps,
          totalFrames: incremental.totalFrames,
        });
        await rm(renderTarget, { force: true }).catch(() => {});
      } catch (err) {
        // eslint-disable-next-line no-console
        spliceFellBack = err instanceof Error ? err.message : String(err);
        console.warn(
          `[lyra-render] ${jobId}: splice failed (${spliceFellBack}) — re-rendering in full`,
        );
        await rm(renderTarget, { force: true }).catch(() => {});
        await runRenderWithCrashBackoff((renderConcurrency) =>
          withSoftwareGlFallback((chromiumOptions) => renderMedia({
            composition,
            serveUrl,
            ...(opts.overlayOnly
              ? { codec: "prores" as const, proResProfile: "4444" as const }
              : { codec: "h264" as const, crf: opts.crf ?? 20 }),
            outputLocation,
            inputProps: asProps(renderProps as RenderInputProps),
            chromiumOptions,
            concurrency: renderConcurrency,
            ...(opts.overlayOnly
              ? { imageFormat: "png" as const, pixelFormat: "yuva444p10le" as const }
              : { imageFormat: "jpeg" as const, jpegQuality: 90 }),
            offthreadVideoCacheSizeInBytes: offthreadCacheBytes(),
            timeoutInMilliseconds: 120_000,
            ...(opts.renderScale && opts.renderScale !== 1 ? { scale: opts.renderScale } : {}),
            cancelSignal,
          }), `export ${jobId} renderMedia (full after failed splice)`));
      }
    }

    // Record what produced this file so the NEXT render can diff against it.
    // Only for the overlay path, which is the only one that can be spliced.
    if (opts.overlayOnly) {
      saveCache(projectId, {
        project: inputProps.project as unknown as Parameters<typeof saveCache>[1]["project"],
        outputPath: outputLocation,
        frames: composition.durationInFrames,
        fps: composition.fps,
        width: Math.round(composition.width * (opts.renderScale ?? 1)),
        height: Math.round(composition.height * (opts.renderScale ?? 1)),
        kind: "overlay",
        savedAt: Date.now(),
      });
    }

    // Programme limiter — the only thing that runs after renderMedia's
    // server-side audio mix, and therefore the only place a ceiling can be
    // enforced on what actually ships. Writes `<jobId>.master.mp4` and renames
    // it over `<jobId>.mp4`, so `outputPathFor(jobId)` remains the contract and
    // a crash mid-pass leaves the unlimited render in place. Never throws: a
    // limiter must not be able to fail an export that already rendered.
    // Skip for the overlay pass: it has no audio to limit, and the pass
    // re-encodes video — which would flatten the alpha channel the whole HDR
    // composite depends on.
    const master = opts.overlayOnly
      ? { applied: false as const }
      : await applyMasterBusInPlace(
      outputLocation,
      resolve(RENDERS_DIR, `${jobId}.master.mp4`),
    );
    if (master.applied) {
      // eslint-disable-next-line no-console
      console.log(
        `[lyra-render] export ${jobId} master bus: true peak ` +
          `${master.truePeakDb?.toFixed(2) ?? "?"} dBTP, ` +
          `${master.lufs?.toFixed(2) ?? "?"} LUFS`,
      );
    }

    // Post-render inspection: actually look at the finished file instead of
    // trusting that renderMedia + the limiter did the right thing. Bounded and
    // never throws (see inspect.ts) — a measurement problem must never turn a
    // successful export into a failed one.
    const expected: InspectExpectations = {
      durationSeconds: composition.durationInFrames / composition.fps,
      // Compare against what was actually RENDERED, not the composition size.
      // renderScale multiplies the output; without this a 2x export reports
      // SIZE_MISMATCH against its own canvas every single time.
      width: Math.round(composition.width * (opts.renderScale ?? 1)),
      height: Math.round(composition.height * (opts.renderScale ?? 1)),
      // An overlay pass has no voiceover (the base video track is excluded) and
      // is transparent wherever nothing is drawn.
      expectAudio: opts.overlayOnly ? false : projectHasAudibleContent(inputProps.project),
      hasAlpha: opts.overlayOnly === true,
    };
    const report: RenderReport = await inspectRender(outputLocation, expected);
    // A silent fallback is how a broken incremental path stayed hidden for a
    // whole session: the export still succeeded, so nothing ever said the
    // optimisation had stopped working.
    if (spliceFellBack) {
      report.findings.push({
        code: "INCREMENTAL_FELL_BACK",
        severity: "warn",
        message: `Partial re-render could not be spliced (${spliceFellBack}); the whole timeline was rendered instead.`,
      });
    }
    // eslint-disable-next-line no-console
    console.log(
      `[lyra-render] export ${jobId} inspected: ${report.durationSeconds?.toFixed(1) ?? "?"}s, ` +
        `${report.lufs?.toFixed(1) ?? "?"} LUFS, ${report.findings.length} finding(s)`,
    );

    row = await setStatus(row, {
      status: "done",
      progress: 1,
      outputPath: outputLocation,
      report,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A cancel is the outcome the caller asked for, not a failure — logging it
    // as an error makes a deliberate stop look like a crash.
    if (isCancelError(err) || cancelledIds.has(jobId)) {
      // eslint-disable-next-line no-console
      console.log(`[lyra-render] export ${jobId} cancelled`);
      if (row) {
        await setStatus(row, {
          status: "error",
          progress: row.progress,
          error: "Cancelled",
        });
      }
    } else {
      // eslint-disable-next-line no-console
      console.error(`[lyra-render] export ${jobId} failed:`, err);
      if (row) {
        await setStatus(row, { status: "error", progress: row.progress, error: message });
      }
    }
  } finally {
    cancelledIds.delete(jobId);
    if (activeJobId === jobId) {
      activeJobId = null;
      activeCancel = null;
    }
  }
}

/** Guard: returns true if the project exists (used by the route for 404). */
export async function projectExists(projectId: string): Promise<boolean> {
  return (await getProject(projectId)) !== null;
}
