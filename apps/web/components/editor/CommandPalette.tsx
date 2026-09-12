"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import {
  Scissors,
  Copy,
  Trash2,
  Type,
  Download,
  Clapperboard,
  ImageIcon,
  Save,
  Sparkles,
  MessageSquare,
  Undo2,
  Redo2,
  FolderOpen,
  FileText,
  Film,
  Music,
  Image as ImageAssetIcon,
  Search,
  Delete,
  Keyboard,
} from "lucide-react";
import { toast } from "sonner";
import { PRESET_REGISTRY, type PresetDef } from "@lyra/compositions";
import { useEditorStore } from "@/state/editor-store";
import { useTimelineActions } from "./timeline-actions";
import { bindingHint } from "./bindings";
import { newTextItem, itemFromAsset } from "@/lib/item-factory";
import { engine, type SearchResult } from "@/lib/engine-client";
import { KeyHint } from "@/components/ui/tooltip";
import { Timecode } from "@/components/ui/timecode";

/**
 * Command palette (DESIGN-SPEC UX mechanics item 1). Opens on the
 * `lyra:command-palette` window event (bound to Ctrl/Cmd+K in bindings.ts).
 * Fuzzy-matches actions, graphics presets, and project media (engine semantic
 * search); shows shortcut hints from the bindings registry; remembers the last
 * few executed actions (localStorage) and lists them first.
 */

const RECENTS_KEY = "lyra.paletteRecents";
const MAX_RECENTS = 6;

interface PaletteAction {
  id: string;
  title: string;
  keywords: string;
  icon: React.ReactNode;
  /** Binding id for the shortcut hint (defaults to `id`). */
  bindingId?: string;
  run: () => void;
}

/* ---- fuzzy matching ------------------------------------------------------ */

/** Subsequence fuzzy score; higher is better, null = no match. */
function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (q.length === 0) return 0;
  const idx = t.indexOf(q);
  if (idx >= 0) return 100 - idx; // contiguous match wins
  let ti = 0;
  let score = 0;
  let streak = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found === -1) return null;
    streak = found === ti ? streak + 1 : 1;
    score += streak * 2 - (found - ti > 4 ? 1 : 0);
    ti = found + 1;
  }
  return score;
}

function loadRecents(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENTS_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function pushRecent(id: string) {
  try {
    const next = [id, ...loadRecents().filter((x) => x !== id)].slice(0, MAX_RECENTS);
    window.localStorage.setItem(RECENTS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

/* ---- rows ---------------------------------------------------------------- */

type Row =
  | { kind: "header"; label: string }
  | { kind: "action"; action: PaletteAction }
  | { kind: "preset"; def: PresetDef }
  | { kind: "media"; result: SearchResult };

export function CommandPalette() {
  const router = useRouter();
  const actions = useTimelineActions();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [active, setActive] = React.useState(0);
  const [recents, setRecents] = React.useState<string[]>([]);
  const [mediaResults, setMediaResults] = React.useState<SearchResult[]>([]);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);

  // Open via the global event (bound to Ctrl/Cmd+K).
  React.useEffect(() => {
    const onOpen = () => {
      setQuery("");
      setActive(0);
      setMediaResults([]);
      setRecents(loadRecents());
      setOpen(true);
    };
    window.addEventListener("lyra:command-palette", onOpen);
    return () => window.removeEventListener("lyra:command-palette", onOpen);
  }, []);

  React.useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  /* ---- the action list ---- */
  const allActions = React.useMemo<PaletteAction[]>(() => {
    const st = () => useEditorStore.getState();
    return [
      {
        id: "split",
        title: "Split at playhead",
        keywords: "cut razor blade divide",
        icon: <Scissors />,
        run: () => void actions.splitAtPlayhead(),
      },
      {
        id: "duplicate",
        title: "Duplicate selection",
        keywords: "clone copy",
        icon: <Copy />,
        run: () => void actions.duplicateSelected(),
      },
      {
        id: "delete",
        title: "Delete selection",
        keywords: "remove clip",
        icon: <Trash2 />,
        run: () => void actions.deleteSelected(),
      },
      {
        id: "rippleDelete",
        title: "Ripple delete (close gap)",
        keywords: "remove gap close shift",
        icon: <Delete />,
        run: () => void actions.rippleDeleteSelected(),
      },
      {
        id: "addText",
        title: "Add text",
        keywords: "title caption type headline",
        icon: <Type />,
        run: () => {
          void st()
            .runOp("addItem", newTextItem(st().playhead))
            .then(() => toast.success("Added text"))
            .catch((e) =>
              toast.error(e instanceof Error ? e.message : "Could not add text"),
            );
        },
      },
      {
        id: "makeVlog",
        title: "Make a 30s / 60s vlog",
        keywords: "auto edit cut story assemble vlog short reel tiktok",
        icon: <Clapperboard />,
        run: () => window.dispatchEvent(new CustomEvent("lyra:make-vlog")),
      },
      {
        id: "export",
        title: "Export MP4",
        keywords: "render video download output",
        icon: <Download />,
        run: () => window.dispatchEvent(new CustomEvent("lyra:open-export")),
      },
      {
        id: "thumbnail",
        title: "Open thumbnail studio",
        keywords: "cover youtube design still",
        icon: <ImageIcon />,
        run: () => {
          const id = st().projectId;
          if (id) router.push(`/project/${id}/thumbnail`);
        },
      },
      {
        id: "saveCheckpoint",
        title: "Save checkpoint",
        keywords: "snapshot version history save",
        icon: <Save />,
        run: () => window.dispatchEvent(new CustomEvent("lyra:save-checkpoint")),
      },
      {
        id: "graphics",
        title: "Browse graphics presets",
        keywords: "motion graphic lower third title sticker",
        icon: <Sparkles />,
        run: () => st().setRailDrawer("presets"),
      },
      {
        id: "toggleChat",
        title: "Toggle AI copilot",
        keywords: "claude chat assistant ai",
        icon: <MessageSquare />,
        run: () => window.dispatchEvent(new CustomEvent("lyra:toggle-chat")),
      },
      {
        id: "shortcuts",
        title: "Keyboard shortcuts",
        keywords: "help keys bindings hotkeys",
        icon: <Keyboard />,
        run: () => window.dispatchEvent(new CustomEvent("lyra:shortcuts")),
      },
      {
        id: "undo",
        title: "Undo",
        keywords: "revert back",
        icon: <Undo2 />,
        run: () => void actions.undo(),
      },
      {
        id: "redo",
        title: "Redo",
        keywords: "forward again",
        icon: <Redo2 />,
        run: () => void actions.redo(),
      },
      {
        id: "openFootage",
        title: "Show footage panel",
        keywords: "media assets files upload library",
        icon: <FolderOpen />,
        run: () => st().requestLeftTab("assets"),
      },
      {
        id: "openScript",
        title: "Show transcript",
        keywords: "script words speech captions",
        icon: <FileText />,
        run: () => st().requestLeftTab("transcript"),
      },
    ];
  }, [actions, router]);

  /* ---- media search (debounced engine call) ---- */
  React.useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setMediaResults([]);
      return;
    }
    const projectId = useEditorStore.getState().projectId;
    if (!projectId) return;
    const handle = window.setTimeout(async () => {
      try {
        const r = await engine.search(projectId, q, 5);
        setMediaResults(r.results.slice(0, 5));
      } catch {
        setMediaResults([]);
      }
    }, 250);
    return () => window.clearTimeout(handle);
  }, [query, open]);

  /* ---- build the visible row list ---- */
  const rows = React.useMemo<Row[]>(() => {
    const q = query.trim();
    const out: Row[] = [];

    if (!q) {
      const byId = new Map(allActions.map((a) => [a.id, a]));
      const recentActions = recents
        .map((id) => byId.get(id))
        .filter((a): a is PaletteAction => Boolean(a));
      if (recentActions.length > 0) {
        out.push({ kind: "header", label: "Recent" });
        for (const a of recentActions) out.push({ kind: "action", action: a });
      }
      out.push({ kind: "header", label: "Actions" });
      for (const a of allActions) {
        if (!recentActions.includes(a)) out.push({ kind: "action", action: a });
      }
      return out;
    }

    const scoredActions = allActions
      .map((a) => ({ a, s: fuzzyScore(q, `${a.title} ${a.keywords}`) }))
      .filter((x): x is { a: PaletteAction; s: number } => x.s != null)
      .sort((x, y) => y.s - x.s);
    if (scoredActions.length > 0) {
      out.push({ kind: "header", label: "Actions" });
      for (const { a } of scoredActions) out.push({ kind: "action", action: a });
    }

    const scoredPresets = PRESET_REGISTRY.map((def) => ({
      def,
      s: fuzzyScore(q, `${def.title} ${def.description} ${def.category}`),
    }))
      .filter((x): x is { def: PresetDef; s: number } => x.s != null)
      .sort((x, y) => y.s - x.s)
      .slice(0, 6);
    if (scoredPresets.length > 0) {
      out.push({ kind: "header", label: "Presets" });
      for (const { def } of scoredPresets) out.push({ kind: "preset", def });
    }

    if (mediaResults.length > 0) {
      out.push({ kind: "header", label: "Media" });
      for (const r of mediaResults) out.push({ kind: "media", result: r });
    }
    return out;
  }, [query, allActions, recents, mediaResults]);

  const selectable = React.useMemo(
    () => rows.map((r, i) => ({ r, i })).filter(({ r }) => r.kind !== "header"),
    [rows],
  );

  // Clamp active when the list changes.
  React.useEffect(() => {
    setActive((a) => Math.min(a, Math.max(0, selectable.length - 1)));
  }, [selectable.length]);

  // Keep the active row in view.
  React.useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>("[data-active='true']");
    el?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const close = React.useCallback(() => setOpen(false), []);

  const runRow = React.useCallback(
    (row: Row) => {
      if (row.kind === "header") return;
      close();
      if (row.kind === "action") {
        pushRecent(row.action.id);
        row.action.run();
        return;
      }
      const st = useEditorStore.getState();
      if (row.kind === "preset") {
        const start = Math.max(0, st.playhead);
        void st
          .runOp("addItem", {
            item: {
              type: "motionGraphic",
              code: "",
              props: { preset: row.def.name, ...row.def.defaultProps },
              assetRefs: [],
              start,
              end: start + Math.max(1, row.def.durationHint),
            },
          })
          .then(() => toast.success(`Added ${row.def.title}`))
          .catch((e) =>
            toast.error(e instanceof Error ? e.message : "Could not add preset"),
          );
        return;
      }
      // media
      const asset = st.assets.find((a) => a.id === row.result.assetId);
      if (!asset) return;
      if (asset.status !== "ready") {
        // "error" is terminal — don't imply it will finish on its own.
        if (asset.status === "error") {
          toast.error(`${asset.filename} couldn't be processed`, {
            description: asset.error ?? "Retry it from the Media panel.",
          });
        } else {
          toast.message("Still processing…");
        }
        return;
      }
      void st
        .runOp("addItem", itemFromAsset(asset, st.playhead))
        .then(() => toast.success(`Added ${asset.filename}`))
        .catch((e) =>
          toast.error(e instanceof Error ? e.message : "Could not add clip"),
        );
    },
    [close],
  );

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (selectable.length ? (a + 1) % selectable.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) =>
        selectable.length ? (a - 1 + selectable.length) % selectable.length : 0,
      );
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = selectable[active];
      if (target) runRow(target.r);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[90] flex items-start justify-center bg-black/60 p-4 pt-[12vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      data-command-palette
    >
      <div
        className="w-full max-w-xl overflow-hidden rounded-modal border border-line-1 bg-bg-1 shadow-float"
        onKeyDown={onKeyDown}
      >
        <div className="flex items-center gap-2 border-b border-line-0 px-3">
          <Search className="h-4 w-4 shrink-0 text-ink-2" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            placeholder="Type a command, preset, or media search…"
            className="h-11 w-full bg-transparent text-sm text-ink-0 outline-none placeholder:text-ink-2"
            style={{ boxShadow: "none" }}
          />
          <KeyHint hint="Esc" />
        </div>

        <div ref={listRef} className="lyra-scroll max-h-[52vh] overflow-y-auto py-1">
          {rows.length === 0 && (
            <div className="px-3 py-8 text-center text-xs text-ink-2">
              No matches
            </div>
          )}
          {rows.map((row, i) => {
            if (row.kind === "header") {
              return (
                <div key={`h-${row.label}-${i}`} className="micro-label px-3 pb-1 pt-2">
                  {row.label}
                </div>
              );
            }
            const selIdx = selectable.findIndex((s) => s.i === i);
            const isActive = selIdx === active;
            const common =
              "flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12.5px] transition-colors";
            const tone = isActive ? "bg-bg-2 text-ink-0" : "text-ink-1";
            if (row.kind === "action") {
              const hint = bindingHint(row.action.bindingId ?? row.action.id);
              return (
                <button
                  key={`a-${row.action.id}`}
                  data-active={isActive || undefined}
                  className={`${common} ${tone}`}
                  onMouseEnter={() => selIdx >= 0 && setActive(selIdx)}
                  onClick={() => runRow(row)}
                >
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center text-ink-2 [&>svg]:h-4 [&>svg]:w-4">
                    {row.action.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{row.action.title}</span>
                  {hint && <KeyHint hint={hint} />}
                </button>
              );
            }
            if (row.kind === "preset") {
              return (
                <button
                  key={`p-${row.def.name}`}
                  data-active={isActive || undefined}
                  className={`${common} ${tone}`}
                  onMouseEnter={() => selIdx >= 0 && setActive(selIdx)}
                  onClick={() => runRow(row)}
                >
                  <Sparkles className="h-4 w-4 shrink-0 text-ink-2" />
                  <span className="min-w-0 flex-1 truncate">{row.def.title}</span>
                  <span className="shrink-0 text-[11px] text-ink-2">
                    {row.def.category}
                  </span>
                </button>
              );
            }
            const kindIcon =
              row.result.kind === "audio" ? (
                <Music className="h-4 w-4 shrink-0 text-ink-2" />
              ) : row.result.kind === "image" ? (
                <ImageAssetIcon className="h-4 w-4 shrink-0 text-ink-2" />
              ) : (
                <Film className="h-4 w-4 shrink-0 text-ink-2" />
              );
            return (
              <button
                key={`m-${row.result.assetId}-${i}`}
                data-active={isActive || undefined}
                className={`${common} ${tone}`}
                onMouseEnter={() => selIdx >= 0 && setActive(selIdx)}
                onClick={() => runRow(row)}
              >
                {kindIcon}
                <span className="min-w-0 flex-1 truncate">{row.result.filename}</span>
                {typeof row.result.timestamp === "number" && (
                  <Timecode
                    seconds={row.result.timestamp}
                    className="text-[11px] text-ink-2"
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-3 border-t border-line-0 px-3 py-1.5 text-[11px] text-ink-2">
          <span className="flex items-center gap-1">
            <KeyHint hint="↑+↓" /> navigate
          </span>
          <span className="flex items-center gap-1">
            <KeyHint hint="Enter" /> run
          </span>
        </div>
      </div>
    </div>
  );
}
