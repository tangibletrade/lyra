"use client";
import * as React from "react";
import { AlertTriangle, Check, Clapperboard, Download, Loader2, Minus } from "lucide-react";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";
import { engine, type AutoEditPlanResult } from "@/lib/engine-client";
import { Dialog } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/**
 * "Make a vlog" — the one-button path from uploaded footage to a finished cut.
 *
 * Everything before this dialog was a toolbox: captions here, punch-ins
 * there, an auto-edit only reachable by asking Claude. The product question
 * ("I dropped in my clips, give me 30 seconds") had no button. This is that
 * button. It calls POST /draft/vlog, which waits for analysis, cuts story
 * beats to the target, runs every finishing stage, and applies the result
 * server-side; the timeline updates over the WebSocket like any other
 * remote edit, so nothing here touches the document directly.
 *
 * What it shows afterwards is the honest version of "done": the stage
 * report, the length against the target, and — front and centre — the list
 * of things that broke, because a build can return normally with half its
 * stages skipped, and the old flow said nothing.
 */

const LENGTHS = [
  { seconds: 30, label: "30s", hint: "Shorts / Reels / TikTok" },
  { seconds: 60, label: "60s", hint: "Longer story, still one idea" },
] as const;

const STAGE_LABEL: Record<string, string> = {
  analysis: "Read footage",
  place: "Cut the story",
  framing: "Framing",
  pacing: "Pacing",
  captions: "Captions",
  castIntro: "Cast intro",
  grade: "Colour",
  punchIns: "Punch-ins",
  freeze: "Freeze frame",
  soundDesign: "Sound design",
  music: "Music",
  audio: "Audio levels",
  duration: "Length",
  check: "Final check",
};

type Phase = "idle" | "running" | "done";

export function MakeVlogDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const project = useEditorStore((s) => s.project);
  const assets = useEditorStore((s) => s.assets);
  const [target, setTarget] = React.useState<30 | 60>(30);
  const [phase, setPhase] = React.useState<Phase>("idle");
  const [result, setResult] = React.useState<AutoEditPlanResult | null>(null);
  const [startedAt, setStartedAt] = React.useState(0);
  const [now, setNow] = React.useState(0);

  React.useEffect(() => {
    if (phase !== "running") return;
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [phase]);

  const footage = React.useMemo(
    () => assets.filter((a) => (a.kind === "video" || a.kind === "image") && !a.isReference),
    [assets],
  );
  const analysing = footage.filter(
    (a) => a.analysis?.state === "queued" || a.analysis?.state === "running",
  ).length;
  const processing = footage.filter((a) => a.status === "processing").length;
  const failed = footage.filter((a) =>
    Object.entries(a.analysis ?? {}).some(([k, v]) => k !== "state" && v === "failed"),
  ).length;
  const placed = project?.tracks.some((t) =>
    t.items.some((i) => i.type === "video" || i.type === "image"),
  );

  const run = async () => {
    if (!project) return;
    setPhase("running");
    setResult(null);
    setStartedAt(Date.now());
    setNow(Date.now());
    try {
      const r = await engine.makeVlog(project.id, { targetSeconds: target });
      setResult(r);
      setPhase("done");
      if (r.summary.complete && r.summary.problems.length === 0) {
        toast.success(`Your ${target}s vlog is on the timeline — ${r.summary.durationSeconds.toFixed(1)}s.`);
      } else if (r.summary.complete) {
        toast.message(`Cut placed with ${r.summary.problems.length} issue(s) — see the report.`);
      } else {
        toast.error("Nothing was placed — see the report for why.");
      }
    } catch (e) {
      setPhase("idle");
      toast.error(e instanceof Error ? e.message : "Could not make the vlog");
    }
  };

  const elapsed = phase === "running" ? Math.max(0, Math.round((now - startedAt) / 1000)) : 0;

  return (
    <Dialog open={open} onClose={onClose} title="Make a vlog" className="max-w-lg">
      {phase !== "done" && (
        <div className="space-y-5">
          <p className="text-[13px] leading-relaxed text-ink-1">
            Cuts your footage into a story — a hook, the day in order, a proper ending — then
            captions, punch-ins, sound and levels. One undo. It replaces what is on the
            timeline.
          </p>

          <div>
            <div className="micro-label mb-2">Length</div>
            <div className="segmented h-10 w-full">
              {LENGTHS.map((l) => (
                <button
                  key={l.seconds}
                  onClick={() => setTarget(l.seconds)}
                  disabled={phase === "running"}
                  className={cn(
                    "flex flex-1 flex-col items-center justify-center rounded-[7px] px-2 leading-tight transition-colors",
                    target === l.seconds ? "segment-active" : "text-ink-1 hover:bg-bg-3 hover:text-ink-0",
                  )}
                >
                  <span className="text-[13px] font-semibold">{l.label}</span>
                  <span className="text-[10.5px] opacity-80">{l.hint}</span>
                </button>
              ))}
            </div>
          </div>

          <FootageStatus
            total={footage.length}
            processing={processing}
            analysing={analysing}
            failed={failed}
          />

          {placed && phase === "idle" && (
            <p className="text-[12px] text-warn">
              The clips already on the timeline will be replaced. Use History to get them back.
            </p>
          )}

          <button
            onClick={() => void run()}
            disabled={phase === "running" || footage.length === 0}
            className="btn-accent flex h-11 w-full items-center justify-center gap-2 rounded-control text-[13.5px] font-semibold disabled:opacity-60"
          >
            {phase === "running" ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {analysing + processing > 0 ? "Waiting for analysis…" : "Cutting…"}
                <span className="font-mono text-[12px] opacity-80">{elapsed}s</span>
              </>
            ) : (
              <>
                <Clapperboard className="h-4 w-4" /> Make {target}s vlog
              </>
            )}
          </button>
          {phase === "running" && (
            <p className="text-center text-[11.5px] text-ink-2">
              Analysis runs one clip at a time and can take a few minutes on long footage. You
              can close this — the cut lands on the timeline when it is ready.
            </p>
          )}
        </div>
      )}

      {phase === "done" && result && (
        <VlogReport
          result={result}
          onAgain={() => {
            setPhase("idle");
            setResult(null);
          }}
          onExport={() => {
            onClose();
            window.dispatchEvent(new CustomEvent("lyra:open-export"));
          }}
        />
      )}
    </Dialog>
  );
}

function FootageStatus({
  total,
  processing,
  analysing,
  failed,
}: {
  total: number;
  processing: number;
  analysing: number;
  failed: number;
}) {
  if (total === 0) {
    return (
      <div className="rounded-card border border-line-1 bg-bg-1 p-3 text-[12.5px] text-ink-1">
        No footage yet. Drop your clips into the Footage panel first.
      </div>
    );
  }
  const ready = total - processing - analysing;
  return (
    <div className="rounded-card border border-line-1 bg-bg-1 p-3 text-[12.5px]">
      <div className="flex items-center justify-between">
        <span className="text-ink-0">
          {total} clip{total === 1 ? "" : "s"}
        </span>
        <span className="font-mono text-[11px] tabular-nums text-ink-2">
          {ready} ready{analysing + processing > 0 ? ` · ${analysing + processing} analysing` : ""}
        </span>
      </div>
      {failed > 0 && (
        <div className="mt-1.5 flex items-center gap-1.5 text-warn">
          <AlertTriangle className="h-3.5 w-3.5" />
          {failed} clip{failed === 1 ? "" : "s"} failed analysis — cut as silent b-roll unless
          re-run.
        </div>
      )}
    </div>
  );
}

export function VlogReport({
  result,
  onAgain,
  onExport,
}: {
  result: AutoEditPlanResult;
  onAgain: () => void;
  onExport: () => void;
}) {
  const { summary, stages, beats, story, music } = result;
  const ok = summary.complete && summary.problems.length === 0;
  const target = summary.targetSeconds ?? 0;
  const fill = target > 0 ? Math.min(1, summary.durationSeconds / target) : 0;
  return (
    <div className="space-y-5">
      <div
        className={cn(
          "flex items-start gap-3 rounded-card border p-3.5",
          ok
            ? "border-accent-dim bg-accent-soft"
            : summary.complete
              ? "border-warn/40 bg-warn/10"
              : "border-danger/40 bg-danger/10",
        )}
      >
        {ok ? (
          <Check className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
        ) : (
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" />
        )}
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold text-ink-0">
            {ok
              ? "Your vlog is on the timeline"
              : summary.complete
                ? "Cut placed, with issues"
                : "Nothing was placed"}
          </div>
          <div className="mt-1 flex items-center gap-2 text-[12px] text-ink-1">
            <span className="font-mono tabular-nums">
              {summary.durationSeconds.toFixed(1)}s
              {target > 0 ? ` / ${target}s` : ""}
            </span>
            {target > 0 && (
              <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-bg-3">
                <span
                  className="block h-full rounded-full bg-accent"
                  style={{ width: `${Math.round(fill * 100)}%` }}
                />
              </span>
            )}
          </div>
        </div>
      </div>

      {summary.problems.length > 0 && (
        <div>
          <div className="micro-label mb-1.5">Needs attention</div>
          <ul className="space-y-1.5">
            {summary.problems.map((p) => (
              <li
                key={p.stage + p.code}
                className="rounded-card border border-line-1 bg-bg-1 px-3 py-2 text-[12px] leading-snug"
              >
                <span className="font-medium text-ink-0">{STAGE_LABEL[p.stage] ?? p.stage}</span>
                <span className="text-ink-2"> · {p.code}</span>
                <div className="mt-0.5 text-ink-1">{p.message}</div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {summary.warnings?.length > 0 && (
        <div>
          <div className="micro-label mb-1.5">Heads up</div>
          <ul className="space-y-1.5">
            {summary.warnings.map((w) => (
              <li
                key={w.stage + w.code}
                className="rounded-card border border-line-1 bg-bg-1 px-3 py-2 text-[12px] leading-snug"
              >
                <span className="font-medium text-ink-0">{STAGE_LABEL[w.stage] ?? w.stage}</span>
                <span className="text-ink-2"> · {w.code}</span>
                <div className="mt-0.5 text-ink-1">{w.message}</div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {result.checks && result.checks.some((f) => f.severity === "fixed") && (
        <p className="text-[11.5px] text-ink-2">
          Auto-fixed: {result.checks
            .filter((f) => f.severity === "fixed")
            .map((f) => f.message)
            .join(" ")}
        </p>
      )}

      {story && (
        <div className="rounded-card border border-line-1 bg-bg-1 px-3 py-2 text-[12px] leading-snug">
          <span className="font-medium text-ink-0">Story</span>
          <span className="text-ink-2"> · {story.by === "heuristic" ? "keyword heuristics" : `chosen by ${story.by}`}</span>
          {story.notes && <div className="mt-0.5 text-ink-1">{story.notes}</div>}
        </div>
      )}

      {music && (
        <div className="rounded-card border border-line-1 bg-bg-1 px-3 py-2 text-[12px] leading-snug">
          <span className="font-medium text-ink-0">Music</span>
          <span className="text-ink-2">
            {" "}· {music.brief.mood}, ~{music.brief.bpm.target} BPM
          </span>
          {music.pick ? (
            <div className="mt-0.5 text-ink-1">
              Laid <span className="text-ink-0">{music.pick.filename}</span> under the cut ({music.pick.reason}).
            </div>
          ) : music.stock && music.stock.length > 0 ? (
            <ul className="mt-1 space-y-0.5">
              {music.stock.slice(0, 3).map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-ink-1" title={s.attribution}>
                    {s.title}
                  </span>
                  {s.previewUrl && (
                    <a
                      href={s.previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="shrink-0 text-accent hover:underline"
                    >
                      preview
                    </a>
                  )}
                </li>
              ))}
              <li className="text-ink-2">Import one from the stock panel to lay it under the cut.</li>
            </ul>
          ) : (
            <div className="mt-0.5 text-ink-1">
              {music.note ?? "No track found."} Search for{" "}
              <span className="font-mono text-[11px] text-ink-0">{music.brief.query}</span>.
            </div>
          )}
        </div>
      )}

      {beats && beats.length > 0 && (
        <div>
          <div className="micro-label mb-1.5">The cut</div>
          <ol className="max-h-44 space-y-1 overflow-y-auto pr-1">
            {beats.map((b, i) => (
              <li key={i} className="flex gap-2 text-[12px] leading-snug">
                <span
                  className={cn(
                    "mt-px w-12 shrink-0 rounded-control px-1.5 text-center font-mono text-[10px] uppercase tracking-wide",
                    b.role === "hook" || b.role === "payoff"
                      ? "bg-accent-soft text-accent"
                      : "bg-bg-3 text-ink-2",
                  )}
                >
                  {b.role}
                </span>
                <span className="min-w-0 flex-1 truncate text-ink-1" title={b.text ?? b.filename}>
                  {b.text ?? <span className="italic text-ink-2">{b.filename}</span>}
                </span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-2">
                  {b.length.toFixed(1)}s
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}

      <details className="text-[12px]">
        <summary className="cursor-pointer text-ink-2 hover:text-ink-1">
          All stages ({summary.applied.length} applied, {summary.skipped.length} skipped)
        </summary>
        <ul className="mt-2 space-y-1">
          {stages.map((s) => (
            <li key={s.stage} className="flex items-start gap-2">
              {s.status === "applied" ? (
                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
              ) : (
                <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-2" />
              )}
              <span className="w-24 shrink-0 text-ink-0">{STAGE_LABEL[s.stage] ?? s.stage}</span>
              <span className="min-w-0 flex-1 text-ink-2">{s.message}</span>
            </li>
          ))}
        </ul>
      </details>

      <div className="flex gap-2">
        <button
          onClick={onAgain}
          className="flex h-10 flex-1 items-center justify-center rounded-control border border-line-1 bg-bg-3 text-[12.5px] font-medium text-ink-0 hover:bg-bg-4"
        >
          Cut again
        </button>
        <button
          onClick={onExport}
          disabled={!summary.complete}
          className="btn-accent flex h-10 flex-1 items-center justify-center gap-1.5 rounded-control text-[12.5px] font-semibold disabled:opacity-50"
        >
          <Download className="h-4 w-4" /> Export
        </button>
      </div>
    </div>
  );
}
