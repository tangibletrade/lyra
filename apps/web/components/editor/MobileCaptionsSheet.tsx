"use client";
import * as React from "react";
import { Search, Type, AlignVerticalJustifyStart, AlignVerticalJustifyEnd } from "lucide-react";
import { toast } from "sonner";
import { CAPTION_TEMPLATES, type CaptionStyle, type Item } from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { CaptionSwatch } from "./Inspector";
import { cn } from "@/lib/utils";

/**
 * Captions sheet (phone).
 *
 * The desktop flow for restyling captions is: select a clip, open the
 * Inspector, pick a swatch — then repeat for the other 80 clips, or hand-edit
 * the project style. That is unusable on a phone, and caption look is the main
 * thing people tune on a reel. So this sheet works at the TRACK level: every
 * control applies to all captions at once, batched through `runOps` so the
 * whole restyle is a single undo.
 *
 * Deliberately not a copy of anyone else's panel — it exposes what our caption
 * model actually has (per-word highlight colour, stroke, background plate,
 * uppercase) rather than a lowest-common-denominator subset.
 */

/** Vertical placements, as transform.y offsets from centre on a 1920 canvas. */
const PLACEMENTS: Array<{ id: string; label: string; y: number; icon: React.ReactNode }> = [
  { id: "top", label: "Top", y: -616, icon: <AlignVerticalJustifyStart className="h-3.5 w-3.5" /> },
  { id: "middle", label: "Middle", y: 0, icon: <Type className="h-3.5 w-3.5" /> },
  { id: "bottom", label: "Bottom", y: 616, icon: <AlignVerticalJustifyEnd className="h-3.5 w-3.5" /> },
];

function captionItems(project: ReturnType<typeof useEditorStore.getState>["project"]): Item[] {
  if (!project) return [];
  const out: Item[] = [];
  for (const t of project.tracks) {
    for (const i of t.items) if (i.type === "caption") out.push(i);
  }
  return out;
}

export function MobileCaptionsSheet() {
  const project = useEditorStore((s) => s.project);
  const runOps = useEditorStore((s) => s.runOps);
  const [query, setQuery] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const captions = React.useMemo(() => captionItems(project), [project]);
  const count = captions.length;

  // The style shown as active: whatever the majority of captions already use.
  // With 80 clips there is always a dominant style, and reading it from the
  // first clip alone would mislabel the sheet after a partial edit.
  const activeName = React.useMemo(() => {
    if (!count) return undefined;
    const tally = new Map<string, number>();
    for (const c of captions) {
      const s = (c as { style?: CaptionStyle }).style;
      if (!s) continue;
      const hit = CAPTION_TEMPLATES.find(
        (t) =>
          t.style.fill === s.fill &&
          t.style.activeFill === s.activeFill &&
          t.style.fontFamily === s.fontFamily,
      );
      if (hit) tally.set(hit.name, (tally.get(hit.name) ?? 0) + 1);
    }
    let best: string | undefined;
    let bestN = 0;
    for (const [k, n] of tally) if (n > bestN) ((best = k), (bestN = n));
    return best;
  }, [captions, count]);

  const applyToAll = React.useCallback(
    async (patch: Record<string, unknown>, what: string) => {
      if (!count || busy) return;
      setBusy(true);
      const t = toast.loading(`Applying ${what} to ${count} captions…`);
      try {
        await runOps(
          captions.map((c) => ({
            op: "editItemProperties",
            args: { itemId: c.id, patch },
          })),
        );
        toast.success(`${what} applied to ${count} captions`, { id: t });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : `Failed to apply ${what}`, { id: t });
      } finally {
        setBusy(false);
      }
    },
    [captions, count, runOps, busy],
  );

  const shown = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return CAPTION_TEMPLATES;
    return CAPTION_TEMPLATES.filter(
      (t) =>
        t.label.toLowerCase().includes(q) ||
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q),
    );
  }, [query]);

  if (!project) return null;

  return (
    <div className="flex flex-col gap-4 pb-6">
      <div className="flex items-center justify-between gap-3">
        <div className="text-[13px] text-ink-1">
          {count ? (
            <>
              <span className="font-medium text-ink-0">{count}</span> captions on the
              timeline
            </>
          ) : (
            "No captions yet"
          )}
        </div>
      </div>

      {!count && (
        // Captioning needs a transcript, which is an engine job — not something
        // to fake a button for here. Point at the thing that actually does it.
        <p className="rounded-card border border-line-1 bg-bg-2 p-3 text-[12px] leading-relaxed text-ink-2">
          Ask Claude to caption the timeline (&ldquo;add captions&rdquo;) — it reads the
          transcript and lays down word-level cues. Styling controls appear here once
          there are captions to style.
        </p>
      )}

      {count > 0 && (
        <>
          <section className="flex flex-col gap-2">
            <h3 className="text-[11px] uppercase tracking-wide text-ink-2">Placement</h3>
            <div className="flex gap-1.5">
              {PLACEMENTS.map((p) => (
                <button
                  key={p.id}
                  disabled={busy}
                  onClick={() =>
                    applyToAll(
                      { transform: { x: 0, y: p.y, scale: 1, rotation: 0, opacity: 1 } },
                      p.label.toLowerCase() + " placement",
                    )
                  }
                  className="flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-control border border-line-1 bg-bg-2 text-[12px] text-ink-1 active:bg-bg-3 disabled:opacity-50"
                >
                  {p.icon}
                  {p.label}
                </button>
              ))}
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <h3 className="text-[11px] uppercase tracking-wide text-ink-2">Case</h3>
            <div className="flex gap-1.5">
              <button
                disabled={busy}
                onClick={() => applyToAll({ style: { uppercase: true } }, "uppercase")}
                className="min-h-[44px] flex-1 rounded-control border border-line-1 bg-bg-2 text-[12px] font-semibold uppercase text-ink-1 active:bg-bg-3 disabled:opacity-50"
              >
                Uppercase
              </button>
              <button
                disabled={busy}
                onClick={() => applyToAll({ style: { uppercase: false } }, "sentence case")}
                className="min-h-[44px] flex-1 rounded-control border border-line-1 bg-bg-2 text-[12px] text-ink-1 active:bg-bg-3 disabled:opacity-50"
              >
                Sentence case
              </button>
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h3 className="text-[11px] uppercase tracking-wide text-ink-2">Style</h3>
              {activeName && (
                <span className="text-[10.5px] text-ink-2">
                  current: {CAPTION_TEMPLATES.find((t) => t.name === activeName)?.label}
                </span>
              )}
            </div>
            <label className="relative block">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-2" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search styles"
                className="h-10 w-full rounded-control border border-line-1 bg-bg-2 pl-8 pr-3 text-[13px] text-ink-0 outline-none placeholder:text-ink-2 focus:border-accent"
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              {shown.map((t) => (
                <button
                  key={t.name}
                  disabled={busy}
                  onClick={() =>
                    applyToAll(
                      { style: t.style as unknown as Record<string, unknown> },
                      t.label,
                    )
                  }
                  title={t.description}
                  aria-pressed={activeName === t.name}
                  className={cn(
                    "flex h-[84px] flex-col items-center justify-center gap-1.5 overflow-hidden rounded-card border px-2 transition-colors disabled:opacity-50",
                    activeName === t.name
                      ? "border-accent bg-accent-dim/25"
                      : "border-line-1 bg-bg-2 active:bg-bg-3",
                  )}
                >
                  <CaptionSwatch style={t.style} />
                  <span className="w-full truncate text-center text-[10.5px] leading-none text-ink-2">
                    {t.label}
                  </span>
                </button>
              ))}
              {!shown.length && (
                <p className="col-span-2 py-4 text-center text-[12px] text-ink-2">
                  No styles match &ldquo;{query}&rdquo;
                </p>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
