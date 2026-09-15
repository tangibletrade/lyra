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
  overlayOnly?: boolean;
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
  if (activeJobId === jobId && activeCancel) {
    cancelledIds.add(jobId);
    activeCancel();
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

    // One backend decision for the whole job: selectComposition and renderMedia
    // must agree, and the fallback has to cover both (the GPU failure shows up
    // in whichever runs first).
    const composition = await withSoftwareGlFallback(
      (chromiumOptions) =>
        selectComposition({
          serveUrl,
          id: "Timeline",
          inputProps: asProps(inputProps),
          chromiumOptions,
        }),
      `export ${jobId} selectComposition`,
    );

    const outputLocation = outputPathFor(jobId, opts.overlayOnly);
    let lastBroadcast = 0;

    // Overlay pass: strip every video track so no footage reaches Chromium,
    // and tell the composition to drop its black plate.
    const renderProps = opts.overlayOnly
      ? {
          ...inputProps,
          project: {
            ...inputProps.project,
            tracks: inputProps.project.tracks.filter(
              (t: { kind: string }) => t.kind !== "video",
            ),
          },
          transparent: true,
        }
      : inputProps;

    await withSoftwareGlFallback((chromiumOptions) => renderMedia({
      composition,
      serveUrl,
      // ProRes 4444 is the alpha-capable codec here; CRF is an x264 concept and
      // must not be sent with it.
      ...(opts.overlayOnly
        ? { codec: "prores" as const, proResProfile: "4444" as const }
        : { codec: "h264" as const, crf: opts.crf ?? 20 }),
      outputLocation,
      inputProps: asProps(renderProps as RenderInputProps),
      chromiumOptions,
      concurrency: preflightMemory(
        composition.width,
        composition.height,
        opts.concurrency ?? exportConcurrency(),
      ),
      // Frames go straight into the encoder, so the intermediate format only
      // affects how fast Chromium can hand each frame over. JPEG encodes
      // markedly faster than PNG and its lossiness is invisible ahead of an
      // h264 pass that is about to quantise far harder than this does.
      // JPEG cannot carry alpha, and Remotion's own guidance is to use PNG
      // whenever colour transforms matter — so the overlay pass switches.
      // JPEG cannot carry alpha, and Remotion's own guidance is to use PNG
      // whenever colour transforms matter — so the overlay pass switches.
      // Pixel format is left to Remotion here: ProRes 4444 selects its own
      // alpha-capable format, and the valid list (yuv420p/yuv420p10le/
      // yuv422p10le/yuv444p10le/yuva420p) has no 10-bit 4:4:4 alpha entry to
      // ask for anyway.
      ...(opts.overlayOnly
        ? { imageFormat: "png" as const }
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
    }), `export ${jobId} renderMedia`);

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
      width: composition.width,
      height: composition.height,
      expectAudio: projectHasAudibleContent(inputProps.project),
    };
    const report: RenderReport = await inspectRender(outputLocation, expected);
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
