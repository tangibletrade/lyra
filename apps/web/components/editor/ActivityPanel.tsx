"use client";
import * as React from "react";
import { Activity, AlertTriangle, Loader2, CheckCircle2 } from "lucide-react";
import { ENGINE_URL } from "@/lib/config";
import { useEditorStore } from "@/state/editor-store";

/**
 * "What is happening right now" — AI queue, per-asset analysis, render jobs,
 * and whether the engine is answering at all.
 *
 * Transcription, tagging and renders all ran invisibly before this: the only
 * signal was a spinner that looked identical whether work was progressing,
 * queued behind something slow, or dead. Several stalls in practice were only
 * diagnosable from server logs.
 *
 * Deliberately polled rather than pushed. A WS feed shares fate with the very
 * thing being watched — if the engine stops servicing its loop, a push channel
 * goes quiet and quiet is indistinguishable from idle. A poll that fails is
 * itself the signal, which is why `unreachable` is a first-class state here.
 */

const POLL_MS = 2500;
/** A render sitting at 0% for this long is not slow, it is orphaned. */
const STALE_RENDER_MS = 5 * 60 * 1000;

interface ActivityData {
  ai: { pending: number; running: Array<{ label: string; startedAt: number }>; queued: string[] };
  exports: Array<{
    jobId: string;
    status: string;
    progress: number;
    error?: string;
    createdAt: number;
  }>;
  analysis: Array<{ assetId: string; filename: string; stages: Record<string, string> }>;
  serverTime: number;
}

export function ActivityPanel() {
  const projectId = useEditorStore((s) => s.projectId);
  const [open, setOpen] = React.useState(false);
  const [data, setData] = React.useState<ActivityData | null>(null);
  const [unreachable, setUnreachable] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;

    const tick = async () => {
      try {
        const url = `${ENGINE_URL}/api/activity${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`;
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) throw new Error(String(res.status));
        const json = (await res.json()) as ActivityData;
        if (!cancelled) {
          setData(json);
          setUnreachable(false);
        }
      } catch {
        // A failed poll IS the finding — the engine binds its port before it is
        // able to serve, so "listening" is not the same as "working".
        if (!cancelled) setUnreachable(true);
      }
      if (!cancelled) timer = setTimeout(tick, POLL_MS);
    };

    void tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [projectId]);

  const now = Date.now();
  const activeRenders =
    data?.exports.filter((e) => e.status === "queued" || e.status === "rendering") ?? [];
  const staleRenders = activeRenders.filter((e) => now - e.createdAt > STALE_RENDER_MS);
  const failedStages =
    data?.analysis.filter((a) => Object.values(a.stages).includes("failed")) ?? [];

  const busy = (data?.ai.pending ?? 0) > 0 || activeRenders.length > 0;
  const problem = unreachable || staleRenders.length > 0 || failedStages.length > 0;

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title="Activity — queues, renders, analysis"
        aria-label="Activity"
        className={`relative flex h-8 w-8 items-center justify-center rounded-control transition-colors ${
          problem
            ? "text-danger hover:bg-bg-3"
            : busy
              ? "text-accent hover:bg-bg-3"
              : "text-ink-2 hover:bg-bg-3 hover:text-ink-0"
        }`}
      >
        {busy && !problem ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Activity className="h-4 w-4" />
        )}
        {(busy || problem) && (
          <span
            className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${
              problem ? "bg-danger" : "bg-accent"
            }`}
          />
        )}
      </button>

      {open && (
        <>
          <button
            className="fixed inset-0 z-40 cursor-default"
            aria-hidden
            onClick={() => setOpen(false)}
          />
          <div className="absolute right-0 top-9 z-50 w-80 overflow-hidden rounded-card border border-line-1 bg-bg-1 shadow-float">
            <div className="flex items-center justify-between border-b border-line-0 px-3 py-2">
              <span className="micro-label">Activity</span>
              <span
                className={`text-[10px] ${unreachable ? "text-danger" : "text-ink-2"}`}
              >
                {unreachable ? "engine not responding" : "engine ok"}
              </span>
            </div>

            <div className="max-h-[60vh] overflow-y-auto p-3 text-[11.5px]">
              {unreachable && (
                <Row
                  tone="bad"
                  title="Cannot reach the engine"
                  detail="It may be restarting, or busy loading a model. Long model loads block every request."
                />
              )}

              <Group label="AI queue">
                {data && data.ai.pending === 0 && (
                  <Row tone="idle" title="Idle" detail="No transcription or tagging running." />
                )}
                {data?.ai.running.map((r) => (
                  <Row
                    key={r.label}
                    tone="busy"
                    title={r.label}
                    detail={`running ${Math.round((now - r.startedAt) / 1000)}s`}
                  />
                ))}
                {data?.ai.queued.slice(0, 6).map((label, i) => (
                  <Row key={`${label}-${i}`} tone="idle" title={label} detail="queued" />
                ))}
                {(data?.ai.queued.length ?? 0) > 6 && (
                  <div className="px-1 py-0.5 text-ink-2">
                    +{(data?.ai.queued.length ?? 0) - 6} more queued
                  </div>
                )}
              </Group>

              {(activeRenders.length > 0 || staleRenders.length > 0) && (
                <Group label="Renders">
                  {activeRenders.map((e) => {
                    const ageMin = Math.round((now - e.createdAt) / 60000);
                    const stale = now - e.createdAt > STALE_RENDER_MS;
                    return (
                      <Row
                        key={e.jobId}
                        tone={stale ? "bad" : "busy"}
                        title={`${e.status} · ${Math.round(e.progress * 100)}%`}
                        detail={
                          stale
                            ? `${ageMin}m old with no progress — almost certainly orphaned by an engine restart`
                            : `${ageMin}m ago`
                        }
                      />
                    );
                  })}
                </Group>
              )}

              {failedStages.length > 0 && (
                <Group label="Analysis problems">
                  {failedStages.map((a) => (
                    <Row
                      key={a.assetId}
                      tone="bad"
                      title={a.filename}
                      detail={
                        Object.entries(a.stages)
                          .filter(([, v]) => v === "failed")
                          .map(([k]) => `${k} failed`)
                          .join(", ") || "failed"
                      }
                    />
                  ))}
                </Group>
              )}

              {data && data.analysis.length > 0 && failedStages.length === 0 && (
                <Group label="Analysing">
                  {data.analysis.slice(0, 8).map((a) => (
                    <Row
                      key={a.assetId}
                      tone="busy"
                      title={a.filename}
                      detail={Object.entries(a.stages)
                        .filter(([, v]) => v === "pending" || v === "running")
                        .map(([k]) => k)
                        .join(", ")}
                    />
                  ))}
                </Group>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-3 last:mb-0">
      <div className="mb-1 text-[10px] uppercase tracking-[0.06em] text-ink-2">{label}</div>
      <div className="flex flex-col gap-1">{children}</div>
    </div>
  );
}

function Row({
  tone,
  title,
  detail,
}: {
  tone: "busy" | "idle" | "bad";
  title: string;
  detail?: string;
}) {
  const icon =
    tone === "bad" ? (
      <AlertTriangle className="h-3 w-3 shrink-0 text-danger" />
    ) : tone === "busy" ? (
      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" />
    ) : (
      <CheckCircle2 className="h-3 w-3 shrink-0 text-ink-2" />
    );
  return (
    <div className="flex items-start gap-1.5 rounded-control px-1 py-0.5">
      <span className="mt-0.5">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className={tone === "bad" ? "text-danger" : "text-ink-1"}>{title}</span>
        {detail && <span className="block text-[10.5px] text-ink-2">{detail}</span>}
      </span>
    </div>
  );
}
