"use client";
import * as React from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { AlertTriangle, Check, Clapperboard, Loader2, Share2, Upload, Film } from "lucide-react";
import { toast } from "sonner";
import { engine, type EngineAsset, type AutoEditPlanResult, type RenderReport } from "@/lib/engine-client";
import { EngineWs } from "@/lib/engine-ws";
import { absoluteUrl } from "@/lib/config";
import { RequireAuth } from "@/state/auth-context";
import { VlogReport } from "@/components/editor/MakeVlogDialog";
import { TextEdit } from "@/components/quick/TextEdit";
import { cn } from "@/lib/utils";

/**
 * Quick Cut — the phone-first path. One screen, one thumb:
 *
 *   pick clips (or arrive here from Android's share sheet)
 *   → they upload resumably and analyse
 *   → 30s / 60s → Make vlog
 *   → the report → Export → Share (the phone's own share sheet, MP4 attached)
 *
 * No timeline, no panels. The full editor is one link away for anyone who
 * wants to touch the cut. Everything here goes through the same engine routes
 * the desktop uses; this page only sequences them.
 */

const SHARE_CACHE = "lyra-shared-v1";

type Step = "pick" | "uploading" | "ready" | "cutting" | "cut" | "exporting" | "exported";

interface Picked {
  file: File;
  asset?: EngineAsset;
  /** 0–1 bytes sent. */
  sent: number;
}

export default function QuickPage() {
  return (
    <RequireAuth>
      <React.Suspense fallback={null}>
        <QuickCut />
      </React.Suspense>
    </RequireAuth>
  );
}

function QuickCut() {
  const params = useSearchParams();
  const [step, setStep] = React.useState<Step>("pick");
  const [picked, setPicked] = React.useState<Picked[]>([]);
  const [projectId, setProjectId] = React.useState<string | null>(null);
  const [assets, setAssets] = React.useState<EngineAsset[]>([]);
  const [target, setTarget] = React.useState<30 | 60>(30);
  const [result, setResult] = React.useState<AutoEditPlanResult | null>(null);
  const [exportUrl, setExportUrl] = React.useState<string | null>(null);
  const [exportProgress, setExportProgress] = React.useState(0);
  const [exportReport, setExportReport] = React.useState<RenderReport | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);

  /* ---- refs for the WS handler, so a stray/late event can't act twice or
     on the wrong job (the fallback poll and the socket both feed the same
     transitions). ---- */
  const jobIdRef = React.useRef<string | null>(null);
  const stepRef = React.useRef<Step>(step);
  React.useEffect(() => {
    stepRef.current = step;
  }, [step]);
  const finishedJobsRef = React.useRef<Set<string>>(new Set());

  /* ---- shared files from the service worker (Android share sheet) ------ */
  React.useEffect(() => {
    const n = Number(params.get("shared") ?? 0);
    if (params.get("shareError")) toast.error("The share did not arrive — pick the clips instead.");
    if (!n || typeof caches === "undefined") return;
    (async () => {
      try {
        const cache = await caches.open(SHARE_CACHE);
        const files: File[] = [];
        for (const key of await cache.keys()) {
          const res = await cache.match(key);
          if (!res) continue;
          const name = decodeURIComponent(res.headers.get("X-Filename") ?? "shared.mp4");
          const lastModified = Number(res.headers.get("X-Last-Modified") ?? Date.now());
          const blob = await res.blob();
          files.push(new File([blob], name, { type: blob.type, lastModified }));
          await cache.delete(key);
        }
        if (files.length > 0) void addFiles(files);
      } catch {
        toast.error("Could not read the shared clips.");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---- live updates over the engine WS, with a slow poll as fallback --- */
  React.useEffect(() => {
    if (!projectId) return;
    const ws = new EngineWs(projectId, {
      onAssetUpdate: ({ asset }) => {
        setAssets((prev) => {
          const idx = prev.findIndex((a) => a.id === asset.id);
          if (idx === -1) return [...prev, asset];
          const next = prev.slice();
          next[idx] = asset;
          return next;
        });
      },
      onExportProgress: (msg) => {
        if (msg.jobId !== jobIdRef.current || stepRef.current !== "exporting") return;
        if (finishedJobsRef.current.has(msg.jobId)) return;
        setExportProgress(msg.progress ?? 0);
        if (msg.status === "done" && msg.outputUrl) {
          finishedJobsRef.current.add(msg.jobId);
          const url = absoluteUrl(msg.outputUrl)!;
          setExportUrl(url);
          setExportReport(msg.report ?? null);
          setStep("exported");
          void shareFile(url);
        } else if (msg.status === "error") {
          finishedJobsRef.current.add(msg.jobId);
          setError("Export failed");
          setStep("cut");
        }
      },
    });
    ws.connect();
    return () => ws.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  /* ---- poll analysis while a project exists (fallback for a closed
     socket — the WS above covers the common case). ------------------------ */
  React.useEffect(() => {
    if (!projectId || step === "pick" || step === "exported") return;
    let alive = true;
    const tick = async () => {
      try {
        const list = await engine.getAssets(projectId);
        if (alive) setAssets(list);
      } catch {
        /* transient */
      }
    };
    void tick();
    const id = window.setInterval(tick, 10000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [projectId, step]);

  const footage = assets.filter((a) => (a.kind === "video" || a.kind === "image") && !a.isReference);
  const analysing = footage.filter(
    (a) => a.status === "processing" || a.analysis?.state === "queued" || a.analysis?.state === "running",
  ).length;
  const failedClips = footage.filter((a) => a.status === "error").length;

  /* ---- actions --------------------------------------------------------- */
  const addFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setError(null);
    setStep("uploading");
    const entries: Picked[] = files.map((file) => ({ file, sent: 0 }));
    setPicked((prev) => [...prev, ...entries]);
    try {
      let pid = projectId;
      if (!pid) {
        const title = params.get("title")?.trim();
        const name = title || `Quick cut ${new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
        const { project } = await engine.createProject({ name, width: 1080, height: 1920, fps: 30 });
        pid = project.id;
        setProjectId(pid);
      }
      const created = await engine.uploadAssets(pid, files, (done, _total, current, fraction) => {
        setPicked((prev) =>
          prev.map((p) =>
            entries.some((e) => e.file === p.file)
              ? {
                  ...p,
                  sent:
                    p.file === current
                      ? Math.min(1, Math.max(0, (fraction * files.reduce((n, f) => n + f.size, 0) - files.slice(0, done).reduce((n, f) => n + f.size, 0)) / Math.max(1, current.size)))
                      : files.indexOf(p.file) < done
                        ? 1
                        : p.sent,
                }
              : p,
          ),
        );
      });
      setPicked((prev) =>
        prev.map((p) => {
          const idx = files.indexOf(p.file);
          return idx >= 0 ? { ...p, sent: 1, asset: created[idx] } : p;
        }),
      );
      setStep("ready");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed");
      setStep("pick");
    }
  };

  const cut = async () => {
    if (!projectId) return;
    setStep("cutting");
    setError(null);
    try {
      const r = await engine.makeVlog(projectId, { targetSeconds: target });
      setResult(r);
      setStep("cut");
      if (!r.summary.complete) toast.error("Nothing was placed — see why below.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not make the vlog");
      setStep("ready");
    }
  };

  const exportAndShare = async () => {
    if (!projectId) return;
    setStep("exporting");
    setExportProgress(0);
    setExportReport(null);
    setError(null);
    try {
      const { jobId } = await engine.startExportJob(projectId, {});
      jobIdRef.current = jobId;
      // Fallback poll only — the WS effect above normally drives the
      // "done"/"error" transition first; finishedJobsRef keeps whichever
      // fires second from acting twice.
      for (;;) {
        await new Promise((r) => setTimeout(r, 6000));
        if (finishedJobsRef.current.has(jobId)) return;
        const job = await engine.getExport(jobId);
        if (finishedJobsRef.current.has(jobId)) return;
        setExportProgress(job.progress ?? 0);
        if (job.status === "done" && job.outputUrl) {
          finishedJobsRef.current.add(jobId);
          const url = absoluteUrl(job.outputUrl)!;
          setExportUrl(url);
          setExportReport(job.report ?? null);
          setStep("exported");
          await shareFile(url);
          return;
        }
        if (job.status === "error") {
          finishedJobsRef.current.add(jobId);
          throw new Error(job.error ?? "Export failed");
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Export failed");
      setStep("cut");
    }
  };

  const shareFile = async (url: string) => {
    try {
      const blob = await (await fetch(url, { credentials: "include" })).blob();
      const file = new File([blob], `lyra-${target}s.mp4`, { type: "video/mp4" });
      const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
      if (nav.share && nav.canShare?.({ files: [file] })) {
        await nav.share({ files: [file], title: "My vlog" });
        return;
      }
    } catch {
      /* user cancelled or sharing unavailable — the download stays */
    }
  };

  /* ---- render ---------------------------------------------------------- */
  return (
    <main className="mx-auto flex min-h-[100dvh] w-full max-w-md flex-col gap-4 px-4 pb-10 pt-[max(16px,env(safe-area-inset-top))]">
      <header className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-control bg-accent text-accent-ink">
            <Clapperboard className="h-4 w-4" />
          </span>
          <div className="leading-tight">
            <div className="text-[15px] font-semibold text-ink-0">Quick cut</div>
            <div className="text-[11px] text-ink-2">Clips in, vlog out</div>
          </div>
        </div>
        <Link href="/" className="text-[12px] text-ink-2 hover:text-ink-0">
          All projects
        </Link>
      </header>

      {error && (
        <div className="flex items-start gap-2 rounded-card border border-danger/40 bg-danger/10 p-3 text-[12.5px] text-ink-0">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
          <span>{error}</span>
        </div>
      )}

      {/* 1. Clips */}
      <section className="rounded-card border border-line-1 bg-bg-2 p-3">
        <div className="mb-2 flex items-center justify-between">
          <div className="micro-label">Clips</div>
          {picked.length > 0 && (
            <span className="font-mono text-[11px] text-ink-2">
              {picked.length} · {analysing > 0 ? `${analysing} analysing` : footage.length > 0 ? "ready" : "uploading"}
            </span>
          )}
        </div>
        {picked.length === 0 ? (
          <button
            onClick={() => inputRef.current?.click()}
            className="flex min-h-[112px] w-full flex-col items-center justify-center gap-2 rounded-card border border-dashed border-line-1 bg-bg-1 text-ink-1"
          >
            <Upload className="h-5 w-5" />
            <span className="text-[13px] font-medium text-ink-0">Pick your clips</span>
            <span className="text-[11.5px] text-ink-2">or share them to Lyra from Photos</span>
          </button>
        ) : (
          <ul className="space-y-1.5">
            {picked.map((p) => {
              const live = p.asset ? assets.find((a) => a.id === p.asset!.id) ?? p.asset : undefined;
              const state = !p.asset
                ? p.sent >= 1
                  ? "finishing"
                  : "uploading"
                : live?.status === "error"
                  ? "failed"
                  : live?.status === "processing"
                    ? "processing"
                    : live?.analysis?.state === "queued" || live?.analysis?.state === "running"
                      ? "analysing"
                      : "ready";
              return (
                <li key={p.file.name + p.file.size} className="flex items-center gap-2 rounded-control bg-bg-3 px-2.5 py-2">
                  <Film className="h-4 w-4 shrink-0 text-ink-2" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12.5px] text-ink-0">{p.file.name}</div>
                    <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-bg-1">
                      <div
                        className={cn("h-full rounded-full", state === "failed" ? "bg-danger" : state === "ready" ? "bg-accent" : "bg-warn")}
                        style={{ width: `${state === "uploading" ? Math.round(p.sent * 100) : 100}%` }}
                      />
                    </div>
                  </div>
                  <span className={cn("shrink-0 text-[11px]", state === "ready" ? "text-accent" : state === "failed" ? "text-danger" : "text-ink-2")}>
                    {state === "uploading" ? `${Math.round(p.sent * 100)}%` : state}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {picked.length > 0 && step !== "uploading" && step !== "cutting" && step !== "exporting" && (
          <button onClick={() => inputRef.current?.click()} className="mt-2 text-[12px] text-accent">
            + Add more clips
          </button>
        )}
        <input
          ref={inputRef}
          type="file"
          accept="video/*,image/*"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            void addFiles(files);
          }}
        />
        {failedClips > 0 && (
          <p className="mt-2 text-[11.5px] text-danger">{failedClips} clip(s) could not be processed and will be skipped.</p>
        )}
      </section>

      {/* 2. Length + cut */}
      {step !== "pick" && step !== "cut" && step !== "exporting" && step !== "exported" && (
        <section className="rounded-card border border-line-1 bg-bg-2 p-3">
          <div className="micro-label mb-2">Length</div>
          <div className="segmented h-11 w-full">
            {[30, 60].map((s) => (
              <button
                key={s}
                onClick={() => setTarget(s as 30 | 60)}
                className={cn(
                  "flex flex-1 items-center justify-center rounded-[7px] text-[13px] font-semibold",
                  target === s ? "segment-active" : "text-ink-1",
                )}
              >
                {s}s
              </button>
            ))}
          </div>
          <button
            onClick={() => void cut()}
            disabled={step !== "ready" || footage.length === 0}
            className="btn-accent mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-control text-[14px] font-semibold disabled:opacity-60"
          >
            {step === "cutting" ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> {analysing > 0 ? "Waiting for analysis…" : "Cutting…"}
              </>
            ) : step === "uploading" ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Uploading…
              </>
            ) : (
              <>
                <Clapperboard className="h-4 w-4" /> Make {target}s vlog
              </>
            )}
          </button>
          {step === "cutting" && (
            <p className="mt-2 text-center text-[11.5px] text-ink-2">
              Transcribing runs on the server one clip at a time. Keep this open, or come back — the cut waits for you.
            </p>
          )}
        </section>
      )}

      {/* 2.5. Edit by text — only while the cut is still open for changes. */}
      {step === "cut" && projectId && <TextEdit projectId={projectId} />}

      {/* 3. Report + export */}
      {(step === "cut" || step === "exporting" || step === "exported") && result && (
        <section className="rounded-card border border-line-1 bg-bg-2 p-3">
          <VlogReport
            result={result}
            onAgain={() => {
              setResult(null);
              setStep("ready");
            }}
            onExport={() => void exportAndShare()}
          />
          {step === "exporting" && (
            <div className="mt-3">
              <div className="flex items-center justify-between text-[12px] text-ink-1">
                <span className="flex items-center gap-1.5">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Rendering…
                </span>
                <span className="font-mono">{Math.round(exportProgress * 100)}%</span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-bg-1">
                <div className="h-full rounded-full bg-accent" style={{ width: `${Math.round(exportProgress * 100)}%` }} />
              </div>
            </div>
          )}
          {step === "exported" && exportUrl && (
            <div className="mt-3 flex flex-col gap-2">
              <div className="flex items-center gap-2 text-[12.5px] text-accent">
                <Check className="h-4 w-4" /> Rendered.
              </div>
              <button
                onClick={() => void shareFile(exportUrl)}
                className="btn-accent flex h-11 w-full items-center justify-center gap-2 rounded-control text-[13.5px] font-semibold"
              >
                <Share2 className="h-4 w-4" /> Share
              </button>
              <a
                href={exportUrl}
                download
                className="flex h-10 w-full items-center justify-center rounded-control border border-line-1 bg-bg-3 text-[12.5px] font-medium text-ink-0"
              >
                Save MP4
              </a>
              {exportReport && (
                <div className="text-[11.5px]">
                  {exportReport.findings.length === 0 ? (
                    <p className="text-ink-2">
                      Checked: {exportReport.durationSeconds?.toFixed(1) ?? "?"}s
                      {exportReport.lufs !== undefined ? ` · ${exportReport.lufs.toFixed(1)} LUFS` : ""}
                    </p>
                  ) : (
                    <ul className="space-y-0.5">
                      {exportReport.findings.map((f, i) => (
                        <li key={i} className={f.severity === "error" ? "text-danger" : "text-warn"}>
                          {f.message}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {projectId && (
        <Link
          href={`/project/${projectId}`}
          className="text-center text-[12px] text-ink-2 underline-offset-2 hover:text-ink-0 hover:underline"
        >
          Open in the full editor
        </Link>
      )}
    </main>
  );
}
