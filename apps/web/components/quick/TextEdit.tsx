"use client";
import * as React from "react";
import { toast } from "sonner";
import { Loader2, Scissors, Sparkles, Type } from "lucide-react";
import type { CaptionStyle, Project } from "@lyra/timeline";
import { CAPTION_TEMPLATES } from "@lyra/timeline";
import { engine, type EngineAsset, type FillerHit } from "@/lib/engine-client";
import {
  buildClips,
  composeCloseGap,
  fmtSaved,
  planRangeRemoval,
  type Clip,
} from "@/lib/transcript-edit";
import { cn } from "@/lib/utils";
import { CaptionPreview } from "@/components/quick/CaptionPreview";

/**
 * "Edit by text" — the phone-first version of the desktop `TranscriptPanel` +
 * filler sweep + caption quick-styles, sharing the same removal/ripple math
 * (`@/lib/transcript-edit`) so both surfaces cut identically.
 *
 * Self-contained: fetches its own copy of the project doc + assets (there is
 * no editor store on the Quick Cut page) and applies ops straight through
 * `engine.postOpsBatch`, refreshing local state from each response.
 */
export function TextEdit({ projectId }: { projectId: string }) {
  const [project, setProject] = React.useState<Project | null>(null);
  const [assets, setAssets] = React.useState<EngineAsset[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [sel, setSel] = React.useState<Set<string>>(new Set());
  const [fillerHits, setFillerHits] = React.useState<FillerHit[] | null>(null);
  const [activeCaptionTemplate, setActiveCaptionTemplate] = React.useState<string | null>(null);
  // Bumped after every ops batch (cut, clean-up, restyle) and after the first
  // load so `CaptionPreview` refetches a still that reflects the change.
  const [previewKey, setPreviewKey] = React.useState(0);

  const load = React.useCallback(async () => {
    try {
      const res = await engine.getProject(projectId);
      setProject(res.project);
      setAssets(res.assets);
      setPreviewKey((k) => k + 1);
    } catch {
      /* transient — the cut still shows on export */
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const clips = React.useMemo(() => buildClips(project, assets), [project, assets]);
  const clipsRef = React.useRef(clips);
  clipsRef.current = clips;

  // Fillers/silences pre-highlighted so the user sees what "Clean up" will
  // take before they tap it.
  React.useEffect(() => {
    if (clipsRef.current.length === 0) return;
    let cancelled = false;
    engine
      .detectFillers(projectId)
      .then((r) => {
        if (!cancelled) setFillerHits(r.hits);
      })
      .catch(() => {
        /* non-fatal — the strip still works without the preview */
      });
    return () => {
      cancelled = true;
    };
    // Re-run whenever the underlying clip set changes shape (a cut/clean-up).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, clips.length]);

  const wordKey = (itemId: string, idx: number) => `${itemId}#${idx}`;

  const isFillerWord = (itemId: string, w: Clip["words"][number]) =>
    !!fillerHits?.some(
      (h) =>
        h.itemId === itemId &&
        w.start < h.end - 1e-6 &&
        w.end > h.start + 1e-6,
    );

  const toggleWord = (itemId: string, idx: number) => {
    setSel((prev) => {
      const key = wordKey(itemId, idx);
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  /** Apply a removeRanges batch, then (always) close the resulting gap. */
  const applyRemoval = async (byItem: Map<string, Array<{ start: number; end: number }>>) => {
    if (!project) return null;
    const plan = planRangeRemoval(project, byItem);
    if (plan.ops.length === 0) return null;
    const cut = await engine.postOpsBatch(projectId, plan.ops);
    let finalProject = cut.project;
    if (Number.isFinite(plan.earliest)) {
      const rippleOps = composeCloseGap(finalProject, plan.trackSpans, plan.earliest);
      if (rippleOps.length) {
        const closed = await engine.postOpsBatch(projectId, rippleOps);
        finalProject = closed.project;
      }
    }
    setProject(finalProject);
    setPreviewKey((k) => k + 1);
    return plan;
  };

  const cutSelected = async () => {
    if (!project || sel.size === 0) return;
    setBusy(true);
    try {
      const byItem = new Map<string, Array<{ start: number; end: number }>>();
      let count = 0;
      for (const clip of clips) {
        for (let i = 0; i < clip.words.length; i++) {
          const w = clip.words[i]!;
          if (w.removed || !sel.has(wordKey(clip.item.id, i))) continue;
          const arr = byItem.get(clip.item.id) ?? [];
          arr.push({ start: w.start, end: w.end });
          byItem.set(clip.item.id, arr);
          count++;
        }
      }
      const plan = await applyRemoval(byItem);
      if (!plan) {
        toast.message("Nothing to cut");
        return;
      }
      toast.success(`Cut ${count} word${count === 1 ? "" : "s"} — ${fmtSaved(plan.totalRemoved)}`);
      setSel(new Set());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Cut failed");
    } finally {
      setBusy(false);
    }
  };

  const cleanUp = async () => {
    if (!project) return;
    setBusy(true);
    try {
      const res = fillerHits ?? (await engine.detectFillers(projectId)).hits;
      if (res.length === 0) {
        toast.message("No filler words or long silences found");
        return;
      }
      const byItem = new Map<string, Array<{ start: number; end: number }>>();
      for (const h of res) {
        const arr = byItem.get(h.itemId) ?? [];
        arr.push({ start: h.start, end: h.end });
        byItem.set(h.itemId, arr);
      }
      const plan = await applyRemoval(byItem);
      if (!plan) {
        toast.message("Nothing to clean up");
        return;
      }
      const fillers = res.filter((h) => h.kind === "filler").length;
      const silences = res.filter((h) => h.kind === "silence").length;
      toast.success(
        `Removed ${fillers} filler${fillers === 1 ? "" : "s"} + ${silences} silence${silences === 1 ? "" : "s"} — ${fmtSaved(plan.totalRemoved)}`,
      );
      setFillerHits(null);
      setSel(new Set());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Clean up failed");
    } finally {
      setBusy(false);
    }
  };

  const applyCaptionTemplate = async (name: string) => {
    if (!project) return;
    setBusy(true);
    try {
      const { ops, count } = await engine.planCaptions(projectId, { style: name, replace: true });
      const res = await engine.postOpsBatch(projectId, ops);
      setProject(res.project);
      setPreviewKey((k) => k + 1);
      setActiveCaptionTemplate(name);
      toast.success(`Restyled ${count} caption${count === 1 ? "" : "s"}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not restyle captions");
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 rounded-card border border-line-1 bg-bg-2 p-4 text-[12.5px] text-ink-1">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading transcript…
      </div>
    );
  }

  if (clips.length === 0) return null;

  return (
    <section className="rounded-card border border-line-1 bg-bg-2 p-3">
      <div className="mb-2 flex items-center justify-between">
        <div className="micro-label flex items-center gap-1.5">
          <Type className="h-3.5 w-3.5" /> Edit by text
        </div>
        <button
          onClick={() => void cleanUp()}
          disabled={busy}
          className="flex h-9 items-center gap-1.5 rounded-control border border-line-1 bg-bg-3 px-2.5 text-[12px] font-medium text-ink-0 disabled:opacity-50"
        >
          <Sparkles className="h-3.5 w-3.5 text-accent" /> Clean up
        </button>
      </div>

      {/* Transcript — tap a word to strike it, then Cut. */}
      <div className="max-h-56 overflow-y-auto rounded-control border border-line-0 bg-bg-1 p-2">
        {clips.map((c) => (
          <div key={c.item.id} className="flex flex-wrap gap-x-1 gap-y-1 py-1 leading-relaxed">
            {c.words.map((w, i) => {
              if (w.removed) return null;
              const key = wordKey(c.item.id, i);
              const struck = sel.has(key);
              const filler = !struck && isFillerWord(c.item.id, w);
              return (
                <button
                  key={i}
                  onClick={() => toggleWord(c.item.id, i)}
                  className={cn(
                    "min-h-[28px] select-none rounded-sm px-0.5 text-[13px] leading-[28px]",
                    struck
                      ? "text-ink-2 line-through decoration-danger/70"
                      : filler
                        ? "text-warn"
                        : "text-ink-0",
                  )}
                >
                  {w.text}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      <button
        onClick={() => void cutSelected()}
        disabled={busy || sel.size === 0}
        className="btn-accent mt-2 flex h-11 w-full items-center justify-center gap-2 rounded-control text-[13.5px] font-semibold disabled:opacity-40"
      >
        <Scissors className="h-4 w-4" />
        {sel.size > 0 ? `Cut ${sel.size} selected word${sel.size === 1 ? "" : "s"}` : "Cut selected"}
      </button>

      {/* Caption styles — tap to restyle every caption on the timeline. */}
      <div className="mt-3">
        <div className="micro-label mb-1.5">Preview</div>
        <CaptionPreview projectId={projectId} project={project} refreshKey={previewKey} />
        <div className="micro-label mb-1.5 mt-3">Caption style</div>
        <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
          {CAPTION_TEMPLATES.map((t) => (
            <button
              key={t.name}
              onClick={() => void applyCaptionTemplate(t.name)}
              disabled={busy}
              title={t.description}
              className={cn(
                "flex h-16 w-24 shrink-0 flex-col items-center justify-center gap-1 rounded-control border px-1 disabled:opacity-50",
                activeCaptionTemplate === t.name
                  ? "border-accent bg-accent-dim/25"
                  : "border-line-1 bg-bg-3",
              )}
            >
              <CaptionSwatch style={t.style} />
              <span className="w-full truncate text-center text-[9.5px] leading-none text-ink-2">
                {t.label}
              </span>
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

/** A tiny live sample of a caption style ("YOUR WORDS HERE") — font, colours,
 * outline and caps rendered for real rather than described in a label. */
function CaptionSwatch({ style: s }: { style: CaptionStyle }) {
  const word = (text: string, active: boolean) => (
    <span
      style={{
        color: active ? s.activeFill : s.fill,
        fontFamily: s.fontFamily,
        fontWeight: active ? 800 : 600,
        WebkitTextStrokeWidth: s.stroke ? Math.min(s.stroke.width, 1.5) : undefined,
        WebkitTextStrokeColor: s.stroke?.color,
        paintOrder: "stroke fill" as unknown as React.CSSProperties["paintOrder"],
      }}
    >
      {s.uppercase ? text.toUpperCase() : text}
    </span>
  );
  return (
    <div className="flex h-7 w-full items-center justify-center overflow-hidden rounded-[3px] bg-black/70">
      <div
        className="flex items-baseline gap-[3px] whitespace-nowrap text-[9.5px] leading-none"
        style={{
          background: s.background ?? undefined,
          padding: s.background ? "2px 4px" : 0,
          borderRadius: s.background ? 2 : 0,
        }}
      >
        {word("your", false)}
        {word("words", true)}
        {word("here", false)}
      </div>
    </div>
  );
}
