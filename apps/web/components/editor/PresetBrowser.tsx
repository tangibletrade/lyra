"use client";
import * as React from "react";
import { X, Sparkles, Flame, RefreshCw, MoreVertical, Archive } from "lucide-react";
import { toast } from "sonner";
import {
  PRESET_REGISTRY,
  type PresetDef,
  type PresetCategory,
} from "@lyra/compositions";
import type { ProjectStyle } from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { PresetThumb } from "./preset-thumb";
import { CommunityThumb } from "./community-thumb";
import {
  trendsApi,
  TrendsError,
  type CommunityPreset,
  type TrendStatus,
} from "@/lib/trends-client";

/**
 * The preset browser drawer (Wave 6, Agent D). Opened from the right icon rail's
 * Graphics button. Category tab row + a grid of cards, each with a LIVE rendered
 * thumbnail (renderPreset at previewFrame, project-style-aware). Click a card to
 * add the preset at the playhead with its durationHint. usesAssets presets get
 * asset pickers in the Inspector after they're added and selected.
 */

type TabId = "all" | "trending" | PresetCategory;

const TABS: Array<{ id: TabId; label: string }> = [
  { id: "all", label: "All" },
  { id: "trending", label: "Trending" },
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
            className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 ${
              tab === t.id
                ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/40"
                : "text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300"
            }`}
          >
            {t.id === "trending" && (
              <Flame
                className={`h-3 w-3 ${tab === "trending" ? "text-orange-400" : "text-orange-500/70"}`}
              />
            )}
            {t.label}
          </button>
        ))}
      </div>

      {tab === "trending" ? (
        <TrendingSection style={style} />
      ) : (
        <>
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
        </>
      )}
    </div>
  );
}

/* --------------------------------------------------------------------------
 * Trending tab (Wave 9I). Community presets are dynamic-code motion graphics
 * authored by the engine's trend scout. Cards render a live Thumbnail via the
 * dynamic runtime; clicking one adds a motionGraphic item with `code` COPIED
 * onto it (so timeline items never break if the preset is later archived).
 * ------------------------------------------------------------------------ */

function TrendingSection({ style }: { style?: ProjectStyle }) {
  const runOp = useEditorStore((s) => s.runOp);
  const playhead = useEditorStore((s) => s.playhead);
  const select = useEditorStore((s) => s.select);

  const [presets, setPresets] = React.useState<CommunityPreset[] | null>(null);
  const [status, setStatus] = React.useState<TrendStatus | null>(null);
  const [refreshing, setRefreshing] = React.useState(false);
  const [adding, setAdding] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    try {
      const [list, st] = await Promise.all([
        trendsApi.list(),
        trendsApi.status().catch(() => null),
      ]);
      setPresets(list.presets);
      if (st) setStatus(st);
    } catch {
      setPresets([]);
    }
  }, []);

  React.useEffect(() => {
    void load();
    // Refresh when the engine broadcasts presets:update (fired after a scout).
    const onUpdate = () => void load();
    window.addEventListener("lyra:presets-update", onUpdate);
    return () => window.removeEventListener("lyra:presets-update", onUpdate);
  }, [load]);

  const refresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await trendsApi.refresh();
      if (res.created > 0) {
        toast.success(
          `Trend scout added ${res.created} new preset${res.created === 1 ? "" : "s"}`,
        );
      } else {
        toast.message("Trend scout ran — no new formats this time", {
          description: `${res.scouted} scouted · ${res.duplicates} duplicate · ${res.rejected} rejected`,
        });
      }
      await load();
    } catch (e) {
      if (e instanceof TrendsError && e.code === "NOT_CONFIGURED") {
        toast.error("Connect an Anthropic API key in chat settings first");
      } else {
        toast.error(e instanceof Error ? e.message : "Refresh failed");
      }
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  const add = React.useCallback(
    async (preset: CommunityPreset) => {
      const start = Math.max(0, playhead);
      setAdding(preset.id);
      try {
        await runOp("addItem", {
          item: {
            type: "motionGraphic",
            // COPY the code onto the item so it survives preset archival.
            code: preset.code,
            props: preset.defaultProps ?? {},
            assetRefs: [],
            start,
            end: start + Math.max(1, preset.durationHint),
          },
        });
        selectNewestCode(preset.code, select);
        toast.success(`Added ${preset.title}`);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Could not add graphic");
      } finally {
        setAdding(null);
      }
    },
    [playhead, runOp, select],
  );

  const archive = React.useCallback(
    async (preset: CommunityPreset) => {
      try {
        await trendsApi.archive(preset.id);
        setPresets((cur) => (cur ? cur.filter((p) => p.id !== preset.id) : cur));
        toast.success(`Archived ${preset.title}`);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Archive failed");
      }
    },
    [],
  );

  // No-API-key empty state.
  if (status && !status.hasApiKey) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <Flame className="h-8 w-8 text-orange-500/60" />
        <p className="text-sm text-zinc-300">
          Connect an Anthropic API key in chat settings to enable the trend
          scout.
        </p>
        <p className="text-[11px] leading-relaxed text-zinc-500">
          The scout discovers currently-viral short-form formats and authors them
          as ready-to-use motion graphics.
        </p>
        <a
          href="https://console.anthropic.com/settings/keys"
          target="_blank"
          rel="noreferrer"
          className="text-[11px] font-medium text-violet-400 underline hover:text-violet-300"
        >
          Get an API key →
        </a>
      </div>
    );
  }

  return (
    <>
      <div className="flex shrink-0 items-center justify-between px-3 pb-1 pt-2">
        <p className="text-[11px] text-zinc-600">
          Auto-discovered viral formats. Code is copied onto the clip on add.
        </p>
        <button
          onClick={() => void refresh()}
          disabled={refreshing}
          className="flex items-center gap-1 rounded-full bg-orange-500/15 px-2 py-0.5 text-[11px] font-medium text-orange-300 ring-1 ring-orange-500/30 transition-colors hover:bg-orange-500/25 disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          title="Run the trend scout now"
        >
          <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
          {refreshing ? "Scouting…" : "Refresh trends"}
        </button>
      </div>

      <div className="lyra-scroll min-h-0 flex-1 overflow-y-auto p-2">
        {presets === null ? (
          <div className="grid grid-cols-2 gap-2">
            {[0, 1, 2, 3].map((i) => (
              <div
                key={i}
                className="aspect-[9/16] w-full animate-pulse rounded-md bg-zinc-800/50"
              />
            ))}
          </div>
        ) : presets.length === 0 ? (
          <div className="mt-10 px-4 text-center text-xs text-zinc-500">
            No trending presets yet. Hit{" "}
            <span className="text-orange-300">Refresh trends</span> to scout the
            latest viral formats.
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {presets.map((p) => (
              <TrendingCard
                key={p.id}
                preset={p}
                style={style}
                busy={adding === p.id}
                onAdd={() => void add(p)}
                onArchive={() => void archive(p)}
              />
            ))}
          </div>
        )}
      </div>
    </>
  );
}

/** Select the newest motionGraphic whose code matches (just-added). */
function selectNewestCode(code: string, select: (ids: string[]) => void) {
  const p = useEditorStore.getState().project;
  if (!p) return;
  let best: { id: string; start: number } | null = null;
  for (const t of p.tracks) {
    for (const it of t.items) {
      if (
        it.type === "motionGraphic" &&
        (it as { code?: string }).code === code
      ) {
        if (!best || it.start >= best.start) best = { id: it.id, start: it.start };
      }
    }
  }
  if (best) select([best.id]);
}

const TrendingCard = React.memo(function TrendingCard({
  preset,
  style,
  busy,
  onAdd,
  onArchive,
}: {
  preset: CommunityPreset;
  style?: ProjectStyle;
  busy: boolean;
  onAdd: () => void;
  onArchive: () => void;
}) {
  const [menuOpen, setMenuOpen] = React.useState(false);
  const date = new Date(preset.createdAt).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });

  return (
    <div className="group relative flex flex-col gap-1 rounded-lg border border-zinc-800 bg-zinc-800/40 p-1.5 transition-all duration-150 hover:border-orange-500/50">
      <button
        onClick={onAdd}
        disabled={busy}
        title={preset.description || preset.title}
        className="block text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 disabled:opacity-60"
      >
        <CommunityThumb preset={preset} style={style} />
      </button>
      <div className="flex items-start justify-between gap-1 px-0.5">
        <div className="min-w-0">
          <div className="truncate text-[11px] font-medium text-zinc-300 group-hover:text-zinc-100">
            {preset.title}
          </div>
          {preset.sourceNote && (
            <div className="truncate text-[9px] text-zinc-500" title={preset.sourceNote}>
              {preset.sourceNote}
            </div>
          )}
          <div className="text-[9px] text-zinc-600">{date}</div>
        </div>
        <div className="relative shrink-0">
          <button
            onClick={() => setMenuOpen((o) => !o)}
            className="rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
            aria-label="Preset menu"
          >
            <MoreVertical className="h-3.5 w-3.5" />
          </button>
          {menuOpen && (
            <>
              <div
                className="fixed inset-0 z-10"
                onClick={() => setMenuOpen(false)}
              />
              <div className="absolute right-0 z-20 mt-1 w-28 overflow-hidden rounded-md border border-zinc-700 bg-zinc-900 shadow-lg">
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    onArchive();
                  }}
                  className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px] text-zinc-300 hover:bg-zinc-800"
                >
                  <Archive className="h-3 w-3" /> Archive
                </button>
              </div>
            </>
          )}
        </div>
      </div>
      {busy && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-lg bg-zinc-950/50 text-[11px] text-orange-200">
          Adding…
        </div>
      )}
    </div>
  );
});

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
