"use client";
import * as React from "react";
import { Loader2, CheckCircle2, XCircle, Download, RectangleHorizontal, RectangleVertical, Square, FileCode2, FileText, Plus, RotateCcw, ArrowLeft } from "lucide-react";
import { toast } from "sonner";
import { engine, EngineError, type ExportAspect, type ExportMatrixJob, type ExportListItem, type RenderReport } from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { useEditorStore } from "@/state/editor-store";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Export dialog v3 (persistent exports list). Pick one or more social aspects
 * — 16:9, 9:16 (auto-reframe), 1:1 (auto-reframe) — and queue an export per
 * aspect. The vertical/square jobs auto-reframe an in-memory copy of the
 * project (the real project is never mutated).
 *
 * Unlike v2, jobs are not owned by this component's lifetime: the list is
 * rehydrated from GET /api/projects/:id/exports (the `exports` DB table,
 * scoped to this project) on every mount/open, so a render started in a
 * since-closed dialog, a previous page load, or another tab is always
 * findable here. This component stays mounted permanently (see TopBar), and
 * polls in the background regardless of `open` so progress keeps advancing
 * even while the dialog is closed.
 *
 * The engine doesn't persist per-job aspect/label/dimensions (no schema for
 * it), so that metadata is cached client-side in localStorage, keyed by
 * jobId, the moment a job is queued. Jobs the engine reports that this
 * browser never cached (another session, or the cache was cleared) still
 * show up — just as a generic "Export" row with status/progress/download.
 */

const ASPECTS: Array<{
  key: ExportAspect;
  label: string;
  hint: string;
  icon: React.ReactNode;
}> = [
  { key: "16:9", label: "Landscape 16:9", hint: "Original canvas", icon: <RectangleHorizontal className="h-4 w-4" /> },
  { key: "9:16", label: "Vertical 9:16", hint: "1080×1920 · auto-reframe", icon: <RectangleVertical className="h-4 w-4" /> },
  { key: "1:1", label: "Square 1:1", hint: "1080×1080 · auto-reframe", icon: <Square className="h-4 w-4" /> },
];

type JobStatus = "queued" | "rendering" | "done" | "error";

interface CachedMeta {
  aspect?: ExportAspect;
  label: string;
  width?: number;
  height?: number;
}

interface TrackedJob {
  jobId: string;
  meta: CachedMeta;
  status: JobStatus;
  progress: number;
  /** Rate-derived estimate, seconds remaining. Undefined until two samples. */
  etaSeconds?: number;
  /** Last progress sample, used to derive the rate across polls. */
  sample?: { p: number; t: number };
  url?: string;
  error?: string;
  createdAt: number;
  /** Set while a retry request for this row is in flight. */
  retrying?: boolean;
  report?: RenderReport;
}

const META_CACHE_KEY = "lyra:export-job-meta:v1";
const META_CACHE_MAX = 100;

function loadMetaCache(): Record<string, CachedMeta> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(META_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveJobMeta(entries: Array<{ jobId: string; meta: CachedMeta }>) {
  if (typeof window === "undefined" || entries.length === 0) return;
  try {
    const cache = loadMetaCache();
    for (const { jobId, meta } of entries) cache[jobId] = meta;
    // Cap growth: keep this best-effort — drop oldest-inserted keys past the cap.
    const keys = Object.keys(cache);
    if (keys.length > META_CACHE_MAX) {
      for (const k of keys.slice(0, keys.length - META_CACHE_MAX)) delete cache[k];
    }
    window.localStorage.setItem(META_CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* localStorage unavailable/full — metadata cache is best-effort */
  }
}

function metaFor(jobId: string, cache: Record<string, CachedMeta>): CachedMeta {
  return cache[jobId] ?? { label: "Export" };
}

function toTracked(item: ExportListItem, cache: Record<string, CachedMeta>): TrackedJob {
  return {
    jobId: item.jobId,
    meta: metaFor(item.jobId, cache),
    status: item.status,
    progress: item.progress,
    url: item.outputUrl ? absoluteUrl(item.outputUrl) : undefined,
    error: item.error,
    createdAt: item.createdAt,
    report: item.report,
  };
}

/** Compact one-line summary of a finished export's post-render inspection. */
function reportLine(report?: RenderReport): string | null {
  if (!report) return null;
  if (report.findings.length === 0) {
    const parts: string[] = [];
    if (report.durationSeconds !== undefined) parts.push(`${report.durationSeconds.toFixed(1)}s`);
    if (report.lufs !== undefined) parts.push(`${report.lufs.toFixed(1)} LUFS`);
    return parts.length > 0 ? `Checked · ${parts.join(" · ")}` : "Checked";
  }
  const first = report.findings[0]!;
  const more = report.findings.length - 1;
  return `${first.message}${more > 0 ? ` (+${more} more)` : ""}`;
}

function mergeTracked(prev: TrackedJob[], incoming: TrackedJob[]): TrackedJob[] {
  const byId = new Map(prev.map((j) => [j.jobId, j]));
  for (const job of incoming) {
    const existing = byId.get(job.jobId);
    // Preserve richer client-known metadata (e.g. from a just-started job) if
    // the server round-trip somehow raced ahead without it.
    // Derive an ETA from how far progress moved between two polls. Renders here
    // run 7-30 minutes and a bare bar tells you nothing about which — the whole
    // reason "is it exporting?" kept getting asked.
    const now = Date.now();
    const prevSample = existing?.sample;
    let etaSeconds = existing?.etaSeconds;
    let sample = prevSample;
    const active = job.status !== "done" && job.status !== "error";
    if (active) {
      if (prevSample && job.progress > prevSample.p) {
        const rate = (job.progress - prevSample.p) / ((now - prevSample.t) / 1000);
        if (rate > 1e-6) {
          const raw = (1 - job.progress) / rate;
          // smooth: per-poll rates swing wildly as frame cost varies
          etaSeconds = etaSeconds ? etaSeconds * 0.6 + raw * 0.4 : raw;
        }
        sample = { p: job.progress, t: now };
      } else if (!prevSample) {
        sample = { p: job.progress, t: now };
      }
    } else {
      etaSeconds = undefined;
      sample = undefined;
    }
    byId.set(job.jobId, {
      ...job,
      meta: existing && existing.meta.aspect && !job.meta.aspect ? existing.meta : job.meta,
      etaSeconds,
      sample,
    });
  }
  return Array.from(byId.values()).sort((a, b) => b.createdAt - a.createdAt);
}

export function ExportDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const canvasW = useEditorStore((s) => s.project?.width ?? 1080);
  const canvasH = useEditorStore((s) => s.project?.height ?? 1920);
  const [selected, setSelected] = React.useState<Set<ExportAspect>>(
    () => new Set<ExportAspect>(["16:9"]),
  );
  const [view, setView] = React.useState<"list" | "picker">("picker");
  const [loading, setLoading] = React.useState(false);
  const [unavailable, setUnavailable] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState("");
  const [jobs, setJobs] = React.useState<TrackedJob[]>([]);

  // Quality controls. These used to be server defaults with no way to reach
  // them from the editor, so choosing a resolution or a faster draft meant
  // calling the API by hand.
  const [scale, setScale] = React.useState<1 | 2>(1);
  const [quality, setQuality] = React.useState<"high" | "balanced">("balanced");
  const [draft, setDraft] = React.useState(false);
  /**
   * How much of the last render this export can reuse, and whether idle
   * pre-rendering is on. Shown here because this is the moment the user is
   * deciding whether a render is worth starting.
   */
  const [reuse, setReuse] = React.useState<{
    reusable: boolean;
    dirtyFraction: number;
    prerenderEnabled: boolean;
  } | null>(null);

  const pollTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingRef = React.useRef(false);

  const refresh = React.useCallback(async (): Promise<TrackedJob[]> => {
    if (!projectId) return [];
    const cache = loadMetaCache();
    const res = await engine.listProjectExports(projectId);
    const tracked = res.exports.map((e) => toTracked(e, cache));
    setJobs((prev) => mergeTracked(prev, tracked));
    return tracked;
  }, [projectId]);

  const schedulePoll = React.useCallback(() => {
    if (pollingRef.current) return;
    pollingRef.current = true;
    const tick = async () => {
      try {
        const tracked = await refresh();
        const stillActive = tracked.some(
          (j) => j.status === "queued" || j.status === "rendering",
        );
        if (stillActive) {
          pollTimerRef.current = setTimeout(tick, 1200);
          return;
        }
      } catch {
        // Transient engine hiccup — back off and try again rather than give up.
        pollTimerRef.current = setTimeout(tick, 3000);
        return;
      }
      pollingRef.current = false;
      pollTimerRef.current = null;
    };
    void tick();
  }, [refresh]);

  // Rehydrate on mount / whenever the project changes — this is what makes a
  // running or finished export findable after a reload, not just a reopen.
  React.useEffect(() => {
    if (!projectId) return;
    void refresh().then((tracked) => {
      setView(tracked.length > 0 ? "list" : "picker");
      const stillActive = tracked.some(
        (j) => j.status === "queued" || j.status === "rendering",
      );
      if (stillActive) schedulePoll();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  React.useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, []);

  // Re-sync (cheap) whenever the dialog is opened, so a background poll that
  // wound down while it was closed doesn't leave a stale "done" missing.
  React.useEffect(() => {
    if (open && projectId) void refresh();
  }, [open, projectId, refresh]);

  // How much of the last render this export can reuse. Read on open so the
  // figure is current when the user is deciding whether to start one.
  React.useEffect(() => {
    if (!open || !projectId) return;
    let cancelled = false;
    engine
      .renderStatus(projectId)
      .then((r) => {
        if (!cancelled) setReuse(r);
      })
      .catch(() => {
        if (!cancelled) setReuse(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectId]);

  const toggle = (a: ExportAspect) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(a)) next.delete(a);
      else next.add(a);
      return next;
    });
  };

  const start = async () => {
    if (!projectId || selected.size === 0) return;
    const aspects = ASPECTS.map((a) => a.key).filter((k) => selected.has(k));
    setLoading(true);
    setErrorMsg("");
    try {
      const crf = draft ? 26 : quality === "high" ? 18 : 21;

      // Scale and draft only exist on the single-project export route; the
      // matrix route takes aspects + crf and reframes an in-memory copy per
      // aspect. So when the export is just the canvas as-is, go direct and get
      // the full option set; anything involving a reframe still goes through
      // the matrix.
      const canvasOnly = aspects.length === 1 && aspects[0] === "16:9";
      if (canvasOnly && (scale !== 1 || draft)) {
        const w = Math.round((canvasW || 1080) * scale);
        const h = Math.round((canvasH || 1920) * scale);
        // renderScale, NOT width/height. width/height REPLACE the canvas, which
        // leaves every absolute-px transform and fontSize where it was in a
        // frame with 4x the area — a caption pinned at y -616 on a 1920 canvas
        // lands 34% down a 3840 one instead of 17.9%, and type comes out half
        // size. renderScale is Remotion's device-pixel-ratio knob: same layout,
        // more pixels. w/h below are for the label only.
        const res = await engine.exportProject(projectId, {
          renderScale: scale,
          crf,
          draft,
        });
        const label = draft ? "Draft" : `${w}×${h}`;
        saveJobMeta([{ jobId: res.jobId, meta: { label, width: w, height: h } }]);
        setJobs((prev) =>
          mergeTracked(prev, [
            {
              jobId: res.jobId,
              meta: { label, width: w, height: h },
              status: "queued",
              progress: 0,
              createdAt: Date.now(),
            },
          ]),
        );
        setView("list");
        schedulePoll();
        return;
      }

      const res = await engine.exportMatrix(projectId, { aspects, crf });
      applyNewJobs(res.jobs);
      setView("list");
      schedulePoll();
    } catch (e) {
      if (e instanceof EngineError && (e.status === 404 || e.status === 501)) {
        setUnavailable(true);
        toast.message("Renderer not ready yet");
      } else {
        setErrorMsg(describe(e));
        toast.error(describe(e));
      }
    } finally {
      setLoading(false);
    }
  };

  const applyNewJobs = (matrixJobs: ExportMatrixJob[]) => {
    const now = Date.now();
    const metaEntries = matrixJobs.map((job) => ({
      jobId: job.jobId,
      meta: { aspect: job.aspect, label: job.label, width: job.width, height: job.height },
    }));
    saveJobMeta(metaEntries);
    const fresh: TrackedJob[] = matrixJobs.map((job) => ({
      jobId: job.jobId,
      meta: { aspect: job.aspect, label: job.label, width: job.width, height: job.height },
      status: "queued",
      progress: 0,
      createdAt: now,
    }));
    setJobs((prev) => mergeTracked(prev, fresh));
  };

  const cancel = async (job: TrackedJob) => {
    try {
      await engine.cancelExport(job.jobId);
      toast.message("Export cancelled");
      // The row settles server-side at its next checkpoint, so re-read rather
      // than guessing the state here.
      void refresh();
    } catch (e) {
      // Most likely it finished between the render and the click.
      toast.error(describe(e));
      void refresh();
    }
  };

  const retry = async (job: TrackedJob) => {
    if (!projectId) return;
    setJobs((prev) => prev.map((j) => (j.jobId === job.jobId ? { ...j, retrying: true } : j)));
    try {
      if (job.meta.aspect) {
        const res = await engine.exportMatrix(projectId, { aspects: [job.meta.aspect] });
        applyNewJobs(res.jobs);
      } else {
        const res = await engine.retryExport(job.jobId);
        saveJobMeta([{ jobId: res.jobId, meta: { label: "Export" } }]);
        setJobs((prev) =>
          mergeTracked(prev, [
            {
              jobId: res.jobId,
              meta: { label: "Export" },
              status: "queued",
              progress: 0,
              createdAt: Date.now(),
            },
          ]),
        );
      }
      setView("list");
      schedulePoll();
    } catch (e) {
      toast.error(describe(e));
    } finally {
      setJobs((prev) => prev.map((j) => (j.jobId === job.jobId ? { ...j, retrying: false } : j)));
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title="Export video" className="max-w-lg">
      {unavailable ? (
        <div className="space-y-2 text-sm text-ink-1">
          <p>The renderer isn’t available yet.</p>
          <p className="text-ink-2">
            Export will light up once the engine’s render queue is running.
          </p>
        </div>
      ) : view === "list" ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-ink-1">
              {jobs.length} export{jobs.length === 1 ? "" : "s"}
            </p>
            <Button variant="outline" size="sm" onClick={() => setView("picker")}>
              <Plus className="h-3.5 w-3.5" /> New export
            </Button>
          </div>
          {jobs.length === 0 ? (
            <p className="text-sm text-ink-2">No exports yet for this project.</p>
          ) : (
            <div className="space-y-3">
              {jobs.map((js) => (
                <JobRow
                  key={js.jobId}
                  js={js}
                  onRetry={() => retry(js)}
                  onCancel={() => cancel(js)}
                />
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {jobs.length > 0 && (
            <button
              onClick={() => setView("list")}
              className="flex items-center gap-1 text-xs text-ink-2 hover:text-ink-0"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back to exports
            </button>
          )}
          <p className="text-sm text-ink-1">
            Choose one or more social formats. Vertical and square cuts
            auto-reframe your edit to keep the subject in frame — your original
            project is left untouched.
          </p>
          <div className="flex flex-col gap-2">
            {ASPECTS.map((a) => {
              const on = selected.has(a.key);
              return (
                <button
                  key={a.key}
                  onClick={() => toggle(a.key)}
                  className={`flex items-center gap-3 rounded-card border px-3 py-2 text-left transition-colors ${
                    on
                      ? "border-accent bg-accent-dim"
                      : "border-line-1 hover:border-line-1"
                  }`}
                >
                  <span
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border ${
                      on ? "border-accent bg-accent text-white" : "border-line-1"
                    }`}
                  >
                    {on && <CheckCircle2 className="h-3 w-3" />}
                  </span>
                  <span className="text-ink-1">{a.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-ink-0">
                      {a.label}
                    </span>
                    <span className="block text-[11px] text-ink-2">{a.hint}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {/* Quality controls. Resolution and draft apply to the canvas export
              only — a reframed aspect goes through the matrix route, which
              takes neither. */}
          <div className="space-y-3 rounded-lg border border-line-1 p-3">
            <div>
              <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-ink-2">
                Resolution
              </div>
              <div className="flex gap-1.5">
                {([1, 2] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setScale(s)}
                    className={`flex-1 rounded-md border px-2 py-1.5 text-xs ${
                      scale === s
                        ? "border-accent bg-accent/10 text-ink-0"
                        : "border-line-1 text-ink-2 hover:border-line-1"
                    }`}
                  >
                    {canvasW * s}×{canvasH * s}
                    <span className="ml-1 text-ink-2">{s === 2 ? "(4K)" : ""}</span>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-ink-2">
                Quality
              </div>
              <div className="flex gap-1.5">
                {(
                  [
                    ["balanced", "Balanced", "CRF 21"],
                    ["high", "High", "CRF 18"],
                  ] as const
                ).map(([k, label, hint]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setQuality(k)}
                    disabled={draft}
                    className={`flex-1 rounded-md border px-2 py-1.5 text-xs disabled:opacity-40 ${
                      quality === k && !draft
                        ? "border-accent bg-accent/10 text-ink-0"
                        : "border-line-1 text-ink-2 hover:border-line-1"
                    }`}
                  >
                    {label} <span className="text-ink-2">· {hint}</span>
                  </button>
                ))}
              </div>
            </div>

            {reuse && (
              <div className="rounded border border-line-1 px-2.5 py-2">
                <div className="text-xs font-medium text-ink-0">
                  {reuse.reusable
                    ? `${Math.round((1 - reuse.dirtyFraction) * 100)}% already rendered`
                    : "Nothing rendered yet"}
                </div>
                <p className="mt-0.5 text-[11px] leading-snug text-ink-2">
                  {reuse.reusable
                    ? "Unchanged frames are copied from the last render rather than redrawn."
                    : "This export renders every frame. After it, later exports only redo what you change."}
                </p>
                <label className="mt-1.5 flex cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    checked={reuse.prerenderEnabled}
                    onChange={(e) => {
                      const enabled = e.target.checked;
                      setReuse({ ...reuse, prerenderEnabled: enabled });
                      if (projectId) {
                        void engine.setPrerender(projectId, enabled).catch(() => {
                          setReuse((r) => (r ? { ...r, prerenderEnabled: !enabled } : r));
                        });
                      }
                    }}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block text-[11px] font-medium text-ink-0">
                      Render in the background while I edit
                    </span>
                    <span className="block text-[11px] leading-snug text-ink-2">
                      After a minute or two of no edits, renders whatever has gone
                      stale using these same settings, so there is less left to do
                      when you export. Stops the moment you start one yourself.
                    </span>
                  </span>
                </label>
              </div>
            )}

            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                checked={draft}
                onChange={(e) => setDraft(e.target.checked)}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span className="block text-xs font-medium text-ink-0">
                  Draft — much faster, softer picture
                </span>
                <span className="block text-[11px] leading-snug text-ink-2">
                  Renders from the proxy instead of the original. Decoding the
                  source dominates render time, so this is several times quicker
                  — for checking an edit, not for delivery.
                </span>
              </span>
            </label>
          </div>

          {errorMsg && (
            <div className="lyra-error-stripe flex items-center gap-2 text-sm text-danger">
              <XCircle className="h-4 w-4" /> {errorMsg}
            </div>
          )}
          <Button
            variant="primary"
            onClick={start}
            disabled={selected.size === 0 || loading}
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Download className="h-4 w-4" />
            )}
            Export {selected.size} format
            {selected.size === 1 ? "" : "s"}
          </Button>

          {/* G2 — NLE interchange exports (finish in Premiere / DaVinci). */}
          <div className="space-y-2 border-t border-line-0 pt-4">
            <p className="text-xs font-medium text-ink-1">
              Finish in another app
            </p>
            <p className="text-[11px] text-ink-2">
              Export the timeline as an edit list your NLE can open — clips,
              positions and cuts, ready to conform. Media links to your original
              files.
            </p>
            <div className="flex flex-col gap-2">
              <a
                href={projectId ? engine.nleFcpxmlUrl(projectId) : undefined}
                download
                aria-disabled={!projectId}
                className="flex items-center gap-3 rounded-card border border-line-1 px-3 py-2 text-left transition-colors hover:border-accent"
              >
                <FileCode2 className="h-4 w-4 text-ink-1" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-ink-0">
                    FCPXML (Premiere/DaVinci)
                  </span>
                  <span className="block text-[11px] text-ink-2">
                    Final Cut Pro XML 1.9 · imports into Premiere Pro & DaVinci
                    Resolve
                  </span>
                </span>
                <Download className="h-3.5 w-3.5 text-ink-2" />
              </a>
              <a
                href={projectId ? engine.nleEdlUrl(projectId) : undefined}
                download
                aria-disabled={!projectId}
                className="flex items-center gap-3 rounded-card border border-line-1 px-3 py-2 text-left transition-colors hover:border-accent"
              >
                <FileText className="h-4 w-4 text-ink-1" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-ink-0">
                    EDL
                  </span>
                  <span className="block text-[11px] text-ink-2">
                    CMX3600 edit decision list · universal single-track cuts
                  </span>
                </span>
                <Download className="h-3.5 w-3.5 text-ink-2" />
              </a>
            </div>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function JobRow({
  js,
  onRetry,
  onCancel,
}: {
  js: TrackedJob;
  onRetry: () => void;
  onCancel: () => void;
}) {
  const meta = ASPECTS.find((a) => a.key === js.meta.aspect);
  const dims = js.meta.width && js.meta.height ? `${js.meta.width}×${js.meta.height}` : null;
  return (
    <div className="rounded-card border border-line-0 bg-bg-2 p-3">
      <div className="mb-2 flex items-center justify-between">
        <span className="flex items-center gap-2 text-sm font-medium text-ink-0">
          {meta && <span className="text-ink-1">{meta.icon}</span>}
          {js.meta.label}
          {dims && (
            <span className="text-[11px] font-normal text-ink-2 tabular-nums">
              {dims}
            </span>
          )}
        </span>
        {js.status === "done" ? (
          <span className="flex items-center gap-1 text-xs text-accent">
            <CheckCircle2 className="h-3.5 w-3.5" /> done
          </span>
        ) : js.status === "error" ? (
          <span className="flex items-center gap-1 text-xs text-danger">
            <XCircle className="h-3.5 w-3.5" /> failed
          </span>
        ) : (
          <span className="flex items-center gap-1 text-xs capitalize text-ink-1">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {js.status}
          </span>
        )}
      </div>

      {js.status === "error" ? (
        <div className="space-y-2">
          <p className="text-[11px] text-danger">{js.error}</p>
          <Button variant="outline" size="sm" onClick={onRetry} disabled={js.retrying}>
            {js.retrying ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCcw className="h-3.5 w-3.5" />
            )}
            Re-export
          </Button>
        </div>
      ) : js.status === "done" && js.url ? (
        <div className="space-y-1.5">
          <a href={js.url} target="_blank" rel="noreferrer" download>
            <Button variant="primary" size="sm">
              <Download className="h-3.5 w-3.5" /> Download MP4
            </Button>
          </a>
          {reportLine(js.report) && (
            <p
              className={cn(
                "text-[11px]",
                js.report?.findings.some((f) => f.severity === "error")
                  ? "text-danger"
                  : js.report?.findings.length
                    ? "text-warn"
                    : "text-ink-2",
              )}
            >
              {reportLine(js.report)}
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-1">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-3">
            <div
              className="h-full bg-accent transition-all"
              style={{ width: `${Math.round(js.progress * 100)}%` }}
            />
          </div>
          {/* A bare bar cannot tell a 7-minute render from a 30-minute one. */}
          <div className="flex items-center justify-between text-[11px] tabular-nums text-ink-2">
            <span>{Math.round(js.progress * 100)}%</span>
            <span>
              {js.progress >= 0.999
                ? "finishing up…"
                : humanEta(js.etaSeconds)
                  ? `~${humanEta(js.etaSeconds)} left`
                  : "estimating…"}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/** "4 min", "45s" — short enough to sit beside a percentage. */
function humanEta(seconds?: number): string | null {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 90) return `${Math.max(5, Math.round(seconds / 5) * 5)}s`;
  const m = Math.round(seconds / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function describe(e: unknown): string {
  if (e instanceof EngineError) return e.message;
  if (e instanceof Error) return e.message;
  return "unknown error";
}
