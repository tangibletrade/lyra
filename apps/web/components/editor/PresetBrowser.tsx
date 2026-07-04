"use client";
import * as React from "react";
import { X, Sparkles } from "lucide-react";
import { toast } from "sonner";
import {
  PRESET_REGISTRY,
  type PresetDef,
  type PresetCategory,
} from "@lyra/compositions";
import type { ProjectStyle } from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { PresetThumb } from "./preset-thumb";

/**
 * The preset browser drawer (Wave 6, Agent D). Opened from the right icon rail's
 * Graphics button. Category tab row + a grid of cards, each with a LIVE rendered
 * thumbnail (renderPreset at previewFrame, project-style-aware). Click a card to
 * add the preset at the playhead with its durationHint. usesAssets presets get
 * asset pickers in the Inspector after they're added and selected.
 */

type TabId = "all" | PresetCategory;

const TABS: Array<{ id: TabId; label: string }> = [
  { id: "all", label: "All" },
  { id: "text", label: "Text" },
  { id: "lower-thirds", label: "Lower Thirds" },
  { id: "info-cards", label: "Info Cards" },
  { id: "panels", label: "Panels" },
  { id: "collages", label: "Collages" },
  { id: "misc", label: "Misc" },
];

export function PresetBrowser() {
  const runOp = useEditorStore((s) => s.runOp);
  const playhead = useEditorStore((s) => s.playhead);
  const setRailDrawer = useEditorStore((s) => s.setRailDrawer);
  const select = useEditorStore((s) => s.select);
  const project = useEditorStore((s) => s.project);

  const style = (project as { style?: ProjectStyle } | null)?.style;
  const [tab, setTab] = React.useState<TabId>("all");
  const [adding, setAdding] = React.useState<string | null>(null);

  const visible = React.useMemo(
    () =>
      tab === "all"
        ? PRESET_REGISTRY
        : PRESET_REGISTRY.filter((p) => p.category === tab),
    [tab],
  );

  const add = React.useCallback(
    async (def: PresetDef) => {
      const start = Math.max(0, playhead);
      setAdding(def.name);
      try {
        const res = await runOp("addItem", {
          item: {
            type: "motionGraphic",
            code: "",
            props: { preset: def.name, ...def.defaultProps },
            assetRefs: [],
            start,
            end: start + def.durationHint,
          },
        });
        // runOp returns void; the newest motionGraphic near the playhead is ours.
        // Selecting it opens the Inspector (with asset pickers for usesAssets).
        void res;
        selectNewest(def.name);
        toast.success(
          def.usesAssets
            ? `Added ${def.title} — pick media in the Inspector`
            : `Added ${def.title}`,
        );
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Could not add graphic");
      } finally {
        setAdding(null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [playhead, runOp],
  );

  // After add, select the just-added motionGraphic for this preset (latest one).
  const selectNewest = React.useCallback(
    (presetName: string) => {
      const p = useEditorStore.getState().project;
      if (!p) return;
      let best: { id: string; start: number } | null = null;
      for (const t of p.tracks) {
        for (const it of t.items) {
          if (
            it.type === "motionGraphic" &&
            (it.props as { preset?: string } | undefined)?.preset === presetName
          ) {
            if (!best || it.start >= best.start) best = { id: it.id, start: it.start };
          }
        }
      }
      if (best) select([best.id]);
    },
    [select],
  );

  return (
    <div className="flex h-full w-[360px] shrink-0 flex-col border-l border-zinc-800 bg-zinc-900">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-zinc-800 px-3">
        <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-300">
          <Sparkles className="h-3.5 w-3.5 text-violet-400" /> Graphics
        </span>
        <button
          onClick={() => setRailDrawer(null)}
          className="rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
          aria-label="Close graphics"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Category tabs */}
      <div className="flex shrink-0 flex-wrap gap-1 border-b border-zinc-800 p-2">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 ${
              tab === t.id
                ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/40"
                : "text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <p className="shrink-0 px-3 pb-1 pt-2 text-[11px] text-zinc-600">
        Click to add at the playhead. Edit text, colors &amp; media in the
        Inspector.
      </p>

      {/* Grid */}
      <div className="lyra-scroll min-h-0 flex-1 overflow-y-auto p-2">
        {visible.length === 0 ? (
          <div className="mt-10 text-center text-xs text-zinc-600">
            No presets in this category yet.
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {visible.map((def) => (
              <PresetCard
                key={def.name}
                def={def}
                style={style}
                busy={adding === def.name}
                onAdd={() => void add(def)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const PresetCard = React.memo(function PresetCard({
  def,
  style,
  busy,
  onAdd,
}: {
  def: PresetDef;
  style?: ProjectStyle;
  busy: boolean;
  onAdd: () => void;
}) {
  return (
    <button
      onClick={onAdd}
      disabled={busy}
      title={def.description}
      className="group relative flex flex-col gap-1 rounded-lg border border-zinc-800 bg-zinc-800/40 p-1.5 text-left transition-all duration-150 hover:-translate-y-0.5 hover:border-violet-500/60 hover:shadow-lg hover:shadow-violet-500/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:opacity-60"
    >
      <PresetThumb def={def} style={style} />
      <div className="flex items-center justify-between gap-1 px-0.5">
        <span className="truncate text-[11px] font-medium text-zinc-300 group-hover:text-zinc-100">
          {def.title}
        </span>
        {def.usesAssets && (
          <span
            className="shrink-0 rounded bg-zinc-700/70 px-1 text-[9px] font-semibold uppercase tracking-wide text-zinc-400"
            title="Embeds your footage — pick media in the Inspector"
          >
            media
          </span>
        )}
      </div>
      {busy && (
        <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-zinc-950/50 text-[11px] text-violet-200">
          Adding…
        </div>
      )}
    </button>
  );
});
