"use client";
import * as React from "react";
import { Loader2, CheckCircle2, XCircle, Download, RectangleHorizontal, RectangleVertical, Square, FileCode2, FileText } from "lucide-react";
import { toast } from "sonner";
import { engine, EngineError, type ExportAspect, type ExportMatrixJob } from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { useEditorStore } from "@/state/editor-store";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

/**
 * Export dialog v2 (Wave 15-P2). Pick one or more social aspects — 16:9,
 * 9:16 (auto-reframe), 1:1 (auto-reframe) — and queue an export per aspect. The
 * vertical/square jobs auto-reframe an in-memory copy of the project (the real
 * project is never mutated). Each aspect renders its own progress + download.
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

type JobState = {
  job: ExportMatrixJob;
  status: "queued" | "rendering" | "done" | "error";
  progress: number;
  url?: string;
  error?: string;
};

export function ExportDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const [selected, setSelected] = React.useState<Set<ExportAspect>>(
    () => new Set<ExportAspect>(["16:9"]),
  );
  const [phase, setPhase] = React.useState<
    "idle" | "starting" | "running" | "unavailable" | "error"
  >("idle");
  const [errorMsg, setErrorMsg] = React.useState("");
  const [jobs, setJobs] = React.useState<JobState[]>([]);
  const pollRef = React.useRef<ReturnType<typeof setInterval> | null>(null);

  React.useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  // Reset when re-opened.
  React.useEffect(() => {
    if (open) {
      setPhase("idle");
      setJobs([]);
      setErrorMsg("");
    }
  }, [open]);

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
    // Preserve canonical order.
    const aspects = ASPECTS.map((a) => a.key).filter((k) => selected.has(k));
    setPhase("starting");
    try {
      const res = await engine.exportMatrix(projectId, { aspects });
      const initial: JobState[] = res.jobs.map((job) => ({
        job,
        status: "queued",
        progress: 0,
      }));
      setJobs(initial);
      setPhase("running");

      pollRef.current = setInterval(async () => {
        const settled = await Promise.all(
          initial.map(async (js) => {
            try {
              const s = await engine.getExport(js.job.jobId);
              return { jobId: js.job.jobId, s };
            } catch {
              return { jobId: js.job.jobId, s: null };
            }
          }),
        );
        setJobs((prev) =>
          prev.map((js) => {
            const found = settled.find((x) => x.jobId === js.job.jobId);
            if (!found || !found.s) return js;
            const s = found.s;
            return {
              ...js,
              status: s.status,
              progress: s.progress ?? js.progress,
              url: s.status === "done" ? absoluteUrl(s.outputUrl) : js.url,
              error: s.status === "error" ? s.error ?? "render failed" : js.error,
            };
          }),
        );
        // Stop polling once all jobs are terminal.
        const done = settled.every(
          (x) => x.s && (x.s.status === "done" || x.s.status === "error"),
        );
        if (done && pollRef.current) {
          clearInterval(pollRef.current);
          pollRef.current = null;
        }
      }, 1000);
    } catch (e) {
      if (e instanceof EngineError && (e.status === 404 || e.status === 501)) {
        setPhase("unavailable");
        toast.message("Renderer not ready yet");
      } else {
        setErrorMsg(describe(e));
        setPhase("error");
      }
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title="Export video" className="max-w-lg">
      {phase === "idle" && (
        <div className="space-y-4">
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
          <Button
            variant="primary"
            onClick={start}
            disabled={selected.size === 0}
          >
            <Download className="h-4 w-4" /> Export {selected.size} format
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

      {phase === "starting" && (
        <div className="flex items-center gap-2 text-sm text-ink-1">
          <Loader2 className="h-4 w-4 animate-spin" /> Queuing exports…
        </div>
      )}

      {phase === "running" && (
        <div className="space-y-3">
          {jobs.map((js) => (
            <JobRow key={js.job.jobId} js={js} />
          ))}
        </div>
      )}

      {phase === "unavailable" && (
        <div className="space-y-2 text-sm text-ink-1">
          <p>The renderer isn’t available yet.</p>
          <p className="text-ink-2">
            Export will light up once the engine’s render queue is running.
          </p>
        </div>
      )}

      {phase === "error" && (
        <div className="space-y-3">
          <div className="lyra-error-stripe flex items-center gap-2 text-sm text-danger">
            <XCircle className="h-4 w-4" /> {errorMsg}
          </div>
          <Button variant="outline" onClick={() => setPhase("idle")}>
            Try again
          </Button>
        </div>
      )}
    </Dialog>
  );
}

function JobRow({ js }: { js: JobState }) {
  const meta = ASPECTS.find((a) => a.key === js.job.aspect);
  return (
    <div className="rounded-card border border-line-0 bg-bg-2 p-3">
      <div className="mb-2 flex items-center justify-between">
        <span className="flex items-center gap-2 text-sm font-medium text-ink-0">
          <span className="text-ink-1">{meta?.icon}</span>
          {js.job.label}
          <span className="text-[11px] font-normal text-ink-2 tabular-nums">
            {js.job.width}×{js.job.height}
          </span>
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
        <p className="text-[11px] text-danger">{js.error}</p>
      ) : js.status === "done" && js.url ? (
        <a href={js.url} target="_blank" rel="noreferrer" download>
          <Button variant="primary" size="sm">
            <Download className="h-3.5 w-3.5" /> Download MP4
          </Button>
        </a>
      ) : (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-3">
          <div
            className="h-full bg-accent transition-all"
            style={{ width: `${Math.round(js.progress * 100)}%` }}
          />
        </div>
      )}
    </div>
  );
}

function describe(e: unknown): string {
  if (e instanceof EngineError) return e.message;
  if (e instanceof Error) return e.message;
  return "unknown error";
}
