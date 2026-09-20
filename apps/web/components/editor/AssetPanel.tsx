"use client";
import * as React from "react";
import {
  Upload,
  Loader2,
  Film,
  Music,
  Image as ImageIcon,
  Plus,
  Trash2,
  Type,
  Search,
  X,
  Clapperboard,
  Scissors,
  Sparkles,
  Download,
  ExternalLink,
  Play,
  Wand2,
  AlertTriangle,
} from "lucide-react";
import { toast } from "sonner";
import {
  engine,
  EngineError,
  type EngineAsset,
  type SearchResult,
  type StockProvider,
  type StockMediaType,
  type StockResult,
  type SfxEntry,
} from "@/lib/engine-client";
import { ENGINE_URL } from "@/lib/config";
import { absoluteUrl } from "@/lib/config";
import { formatDuration } from "@/lib/format";
import { itemFromAsset, newTextItem } from "@/lib/item-factory";
import { useEditorStore } from "@/state/editor-store";
import { Button } from "@/components/ui/button";
import { Timecode } from "@/components/ui/timecode";
import { useContextMenu, type MenuItem } from "@/components/ui/context-menu";
import { GenerateTab } from "./GenerateTab";

export function AssetPanel() {
  const projectId = useEditorStore((s) => s.projectId);
  const [analysingAll, setAnalysingAll] = React.useState(false);
  const allAssets = useEditorStore((s) => s.assets);
  const setAssets = useEditorStore((s) => s.setAssets);
  const runOp = useEditorStore((s) => s.runOp);
  const playhead = useEditorStore((s) => s.playhead);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const select = useEditorStore((s) => s.select);

  // Footage tab hides reference assets (they live in the Reference tab).
  const assets = React.useMemo(
    () => allAssets.filter((a) => !a.isReference),
    [allAssets],
  );

  const [tab, setTab] = React.useState<"footage" | "generate" | "stock" | "sfx">(
    "footage",
  );
  const [dragOver, setDragOver] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  // Semantic footage search (debounced GET /search).
  const [query, setQuery] = React.useState("");
  const [results, setResults] = React.useState<SearchResult[] | null>(null);
  const [searchMode, setSearchMode] = React.useState<"semantic" | "substring">(
    "semantic",
  );
  const [searching, setSearching] = React.useState(false);

  React.useEffect(() => {
    const q = query.trim();
    if (!projectId || !q) {
      setResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const handle = setTimeout(async () => {
      try {
        const r = await engine.search(projectId, q);
        setResults(r.results);
        setSearchMode(r.mode);
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 300);
    return () => clearTimeout(handle);
  }, [query, projectId]);

  const assetById = React.useMemo(
    () => new Map(allAssets.map((a) => [a.id, a])),
    [allAssets],
  );

  /**
   * Explain why an asset can't be used yet. `status: "error"` is terminal —
   * processing failed and nothing retries it on its own — so surface the reason
   * and offer the retry rather than the blanket "Still processing…", which made
   * a dead asset look permanently busy.
   */
  const notifyNotReady = (asset: EngineAsset) => {
    if (asset.status !== "error") {
      toast.message("Still processing…");
      return;
    }
    toast.error(`${asset.filename} couldn't be processed`, {
      description: asset.error ?? "The file could not be read.",
      action: projectId
        ? {
            label: "Retry",
            onClick: () => {
              void engine
                .reprocessAsset(projectId, asset.id)
                .then(() => toast.message(`Retrying ${asset.filename}…`))
                .catch((e) =>
                  toast.error(e instanceof Error ? e.message : "Retry failed"),
                );
            },
          }
        : undefined,
    });
  };

  /** Click a result: seek to its timestamp + select+add the asset trimmed there. */
  const openResult = async (r: SearchResult) => {
    const asset = assetById.get(r.assetId);
    if (!asset) return;
    if (typeof r.timestamp === "number") setPlayhead(r.timestamp);
    select([r.assetId]);
    if (asset.status !== "ready") {
      notifyNotReady(asset);
      return;
    }
    try {
      // Use the matched timestamp as the trimStart default where applicable.
      const payload = itemFromAsset(asset, playhead);
      const it = payload.item;
      if (
        typeof r.timestamp === "number" &&
        (asset.kind === "video" || asset.kind === "audio")
      ) {
        const remaining = (asset.duration ?? 0) - r.timestamp;
        if (remaining > 0.1) {
          const clipLen = Math.min(remaining, 5);
          it.start = playhead;
          it.end = playhead + clipLen;
          it.trimStart = r.timestamp;
          it.trimEnd = r.timestamp + clipLen;
        }
      }
      await runOp("addItem", payload);
      toast.success(`Added ${asset.filename}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not add clip");
    }
  };

  const upload = async (files: File[]) => {
    if (!projectId || files.length === 0) return;
    setUploading(true);
    try {
      const toastId = files.length > 1 ? toast.loading(`Uploading 1 of ${files.length}…`) : undefined;
      const created = await engine.uploadAssets(projectId, files, (done, total, current) => {
        if (toastId && done < total) {
          toast.loading(`Uploading ${done + 1} of ${total} — ${current.name}`, { id: toastId });
        }
      });
      // Merge (WS will flip them to ready).
      const map = new Map(allAssets.map((a) => [a.id, a]));
      for (const a of created) map.set(a.id, a);
      setAssets([...map.values()]);
      toast.success(`Uploaded ${created.length} file${created.length > 1 ? "s" : ""}`, {
        id: toastId,
      });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Upload failed — is the engine running?");
    } finally {
      setUploading(false);
    }
  };

  const addToTimeline = async (asset: EngineAsset) => {
    if (asset.status !== "ready") {
      notifyNotReady(asset);
      return;
    }
    try {
      await runOp("addItem", itemFromAsset(asset, playhead));
      toast.success(`Added ${asset.filename}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not add clip");
    }
  };

  const addText = async () => {
    try {
      await runOp("addItem", newTextItem(playhead));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not add text");
    }
  };

  // Kick analysis for one clip. Separate from the bulk action so a single
  // keeper can be analysed without paying for the whole folder.
  const analyseOne = async (asset: EngineAsset) => {
    if (!projectId) return;
    try {
      await engine.analyzeAsset(projectId, asset.id);
      toast.message(`Analysing ${asset.filename}…`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start analysis");
    }
  };

  const analyseAll = async () => {
    if (!projectId) return;
    setAnalysingAll(true);
    try {
      const { count, alreadyQueued } = await engine.analyzeMissing(projectId);
      toast.message(
        count > 0
          ? `Analysing ${count} clip${count === 1 ? "" : "s"}… this runs about real time per clip.`
          : alreadyQueued > 0
            ? `Already analysing ${alreadyQueued} clip${alreadyQueued === 1 ? "" : "s"}.`
            : "Nothing left to analyse.",
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start analysis");
    } finally {
      setAnalysingAll(false);
    }
  };

  const unanalysedCount = React.useMemo(() => assets.filter(isUnanalysed).length, [assets]);

  const removeAsset = async (asset: EngineAsset) => {
    if (!projectId) return;
    try {
      await engine.deleteAsset(projectId, asset.id);
      setAssets(allAssets.filter((a) => a.id !== asset.id));
    } catch {
      toast.error("Delete failed");
    }
  };

  /* ---- asset-card context menu (item 2) ---- */
  const menu = useContextMenu();

  const toggleReference = async (asset: EngineAsset) => {
    if (!projectId) return;
    try {
      const { asset: updated } = await engine.setAssetReference(
        projectId,
        asset.id,
        !asset.isReference,
      );
      setAssets(allAssets.map((a) => (a.id === updated.id ? { ...a, ...updated } : a)));
      toast.success(
        updated.isReference
          ? "Marked as reference — moved to the Ref tab"
          : "No longer a reference",
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Reference toggle failed");
    }
  };

  const removeBg = async (asset: EngineAsset) => {
    if (!projectId) return;
    const toastId = toast.loading(
      "Removing background… (first run downloads the model)",
    );
    try {
      const { asset: created } = await engine.removeBackground(projectId, asset.id);
      const map = new Map(allAssets.map((a) => [a.id, a]));
      map.set(created.id, created);
      setAssets([...map.values()]);
      toast.success(`Created ${created.filename}`, { id: toastId });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Background removal failed", {
        id: toastId,
      });
    }
  };

  const buildAssetMenu = (asset: EngineAsset): MenuItem[] => {
    const items: MenuItem[] = [
      {
        label: "Add at playhead",
        icon: <Plus />,
        disabled: asset.status !== "ready",
        onSelect: () => void addToTimeline(asset),
      },
      {
        label: asset.isReference ? "Unmark reference" : "Mark as reference",
        icon: <Clapperboard />,
        onSelect: () => void toggleReference(asset),
      },
    ];
    if (asset.kind === "image") {
      items.push({
        label: "Remove background",
        icon: <Scissors />,
        disabled: asset.status !== "ready",
        onSelect: () => void removeBg(asset),
      });
    }
    items.push(
      { kind: "separator" },
      {
        label: "Delete media",
        icon: <Trash2 />,
        danger: true,
        onSelect: () => void removeAsset(asset),
      },
    );
    return items;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between border-b border-line-0 px-3 py-2">
        <div className="flex items-center gap-1">
          <TabButton active={tab === "footage"} onClick={() => setTab("footage")}>
            Footage
          </TabButton>
          <TabButton active={tab === "generate"} onClick={() => setTab("generate")}>
            <Wand2 className="h-3 w-3" /> Generate
          </TabButton>
          <TabButton active={tab === "stock"} onClick={() => setTab("stock")}>
            <Sparkles className="h-3 w-3" /> Stock
          </TabButton>
          <TabButton active={tab === "sfx"} onClick={() => setTab("sfx")}>
            <Music className="h-3 w-3" /> SFX
          </TabButton>
        </div>
        {tab === "footage" && (
          <Button size="sm" variant="ghost" onClick={addText} title="Add text">
            <Type className="h-3.5 w-3.5" /> Text
          </Button>
        )}
      </div>

      {tab === "sfx" ? (
        <SfxTab projectId={projectId} playhead={playhead} />
      ) : tab === "generate" ? (
        <GenerateTab
          projectId={projectId}
          assets={allAssets}
          playhead={playhead}
          onAssetReady={(a) => {
            const map = new Map(allAssets.map((x) => [x.id, x]));
            map.set(a.id, a);
            setAssets([...map.values()]);
          }}
        />
      ) : tab === "stock" ? (
        <StockTab projectId={projectId} onImported={(a) => {
          const map = new Map(allAssets.map((x) => [x.id, x]));
          map.set(a.id, a);
          setAssets([...map.values()]);
        }} />
      ) : (
      <>
      <div
        className={`m-3 flex flex-col items-center gap-2 rounded-card border border-dashed p-4 text-center transition-colors ${
          dragOver ? "border-accent bg-accent-dim" : "border-line-1"
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          upload(Array.from(e.dataTransfer.files));
        }}
      >
        {uploading ? (
          <Loader2 className="h-5 w-5 animate-spin text-ink-1" />
        ) : (
          <Upload className="h-5 w-5 text-ink-2" />
        )}
        <p className="text-xs text-ink-2">Drop media here</p>
        <Button size="sm" variant="outline" onClick={() => inputRef.current?.click()}>
          <Plus className="h-3.5 w-3.5" /> Upload
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept="video/*,audio/*,image/*"
          className="hidden"
          onChange={(e) => {
            upload(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
      </div>

      {/* Semantic footage search */}
      <div className="px-3 pb-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-2" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search footage…"
            className="h-8 w-full rounded-control border border-line-1 bg-bg-2 pl-7 pr-7 text-xs text-ink-0 outline-none"
          />
          {query && (
            <button
              onClick={() => setQuery("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-control p-0.5 text-ink-2 hover:text-ink-0"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {results !== null ? (
          <SearchResults
            results={results}
            searching={searching}
            mode={searchMode}
            assetById={assetById}
            onOpen={openResult}
          />
        ) : (
          <>
            {unanalysedCount > 0 && (
              <div className="mb-2 flex items-center justify-between gap-2 rounded-card border border-line-0 bg-bg-2 px-2.5 py-2">
                <span className="min-w-0 text-[11px] text-ink-1">
                  <span className="font-medium text-ink-0">
                    {unanalysedCount} clip{unanalysedCount === 1 ? "" : "s"}
                  </span>{" "}
                  not analysed — no transcript, tags or search for {unanalysedCount === 1 ? "it" : "them"}.
                </span>
                <Button size="sm" variant="outline" onClick={analyseAll} disabled={analysingAll}>
                  {analysingAll ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  Analyse all
                </Button>
              </div>
            )}
            {assets.length === 0 && (
              <p className="mt-6 text-center text-xs text-ink-2">
                No assets yet
              </p>
            )}
            <div className="flex flex-col gap-2">
              {assets.map((a) => (
                <AssetCard
                  key={a.id}
                  asset={a}
                  onAdd={() => addToTimeline(a)}
                  onRemove={() => removeAsset(a)}
                  onMenu={(e) => menu.open(e, () => buildAssetMenu(a))}
                  onAnalyse={() => analyseOne(a)}
                />
              ))}
            </div>
          </>
        )}
      </div>
      </>
      )}
      {menu.node}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`flex items-center gap-1 rounded-control px-2 py-1 text-xs font-medium transition-colors ${
        active
          ? "bg-bg-3 text-ink-0"
          : "text-ink-2 hover:text-ink-0"
      }`}
    >
      {children}
    </button>
  );
}

function SearchResults({
  results,
  searching,
  mode,
  assetById,
  onOpen,
}: {
  results: SearchResult[];
  searching: boolean;
  mode: "semantic" | "substring";
  assetById: Map<string, EngineAsset>;
  onOpen: (r: SearchResult) => void;
}) {
  if (searching && results.length === 0) {
    return (
      <div className="mt-4 flex items-center justify-center gap-1.5 text-xs text-ink-2">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> searching…
      </div>
    );
  }
  if (results.length === 0) {
    return (
      <p className="mt-6 text-center text-xs text-ink-2">No matches</p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="micro-label">
        {results.length} result{results.length > 1 ? "s" : ""}
        {mode === "substring" ? " · text match (analysis pending)" : " · semantic"}
      </div>
      {results.map((r, i) => {
        const asset = assetById.get(r.assetId);
        const thumb = absoluteUrl(r.thumbUrl ?? asset?.thumbUrl);
        return (
          <button
            key={`${r.assetId}_${i}`}
            onClick={() => onOpen(r)}
            className="group flex items-center gap-2 rounded-card border border-line-0 bg-bg-2 p-2 text-left hover:border-accent"
            title="Seek + add at the matched moment"
          >
            <div className="flex h-10 w-14 shrink-0 items-center justify-center overflow-hidden rounded-control bg-bg-1">
              {thumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={thumb} alt="" className="h-full w-full object-cover" />
              ) : (
                <Film className="h-4 w-4 text-ink-1" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-medium text-ink-0">
                {r.filename}
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-ink-2">
                {typeof r.timestamp === "number" && (
                  <Timecode
                    seconds={r.timestamp}
                    className="rounded-control bg-bg-3 px-1 text-[11px] text-ink-1"
                  />
                )}
                <span className="truncate">
                  {r.snippet ?? r.matchType}
                </span>
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

function KindIcon({ kind }: { kind: EngineAsset["kind"] }) {
  if (kind === "audio") return <Music className="h-4 w-4 text-ink-1" />;
  if (kind === "image") return <ImageIcon className="h-4 w-4 text-ink-1" />;
  return <Film className="h-4 w-4 text-ink-1" />;
}

/**
 * Imported but never analysed.
 *
 * Importing can skip the AI pass — it runs at roughly real time per clip, so a
 * folder of B-roll is imported with it off and analysed later, once the keepers
 * are known. Nothing surfaced that state though: the clip looked finished, and
 * the features that need it (search, captions, auto-edit) just quietly did
 * less. "ready with no analysis recorded at all" is exactly that case, and it
 * is distinct from analysis having run and failed, which is reported already.
 */
function isUnanalysed(asset: EngineAsset): boolean {
  if (asset.status !== "ready") return false;
  if (asset.kind === "audio") return false; // an SFX needs no transcript or tags
  const a = asset.analysis;
  if (a?.state === "queued" || a?.state === "running") return false;
  // Judge by OUTPUT, not by whether the pipeline left markers behind. A clip
  // whose analysis was cancelled part-way carries some stage keys and still has
  // no tags — it is just as unsearchable as one that never started, and the
  // server's own analyze-missing decides the same way.
  const wantsVision = asset.kind === "video" || asset.kind === "image";
  const needsVision = wantsVision && (asset.tags?.length ?? 0) === 0;
  const needsSpeech =
    asset.kind === "video" && asset.hasAudio !== false && asset.transcript == null;
  return needsVision || needsSpeech;
}

function AssetCard({
  asset,
  onAdd,
  onRemove,
  onMenu,
  onAnalyse,
}: {
  asset: EngineAsset;
  onAdd: () => void;
  onRemove: () => void;
  onMenu?: (e: React.MouseEvent) => void;
  onAnalyse?: () => void;
}) {
  const thumb = absoluteUrl(asset.thumbUrl);
  const processing = asset.status === "processing";
  const failed = asset.status === "error";
  // Media processing finishing only means the clip is placeable — AI analysis
  // (transcription/tagging) runs afterwards on a concurrency-1 queue and can sit
  // queued for a long time. Without this the row reads as finished while the
  // transcript captions depend on has not been produced yet.
  const analysisState = asset.analysis?.state;
  const analysing =
    !processing && !failed && (analysisState === "queued" || analysisState === "running");
  // Analysis can fail while the asset stays "ready" — the proxy exists, the
  // transcript does not. The row used to fall back to "Click to add" and the
  // captions/auto-edit that depend on the transcript quietly produced less.
  // Name the failed stages so the gap is visible where the clip is.
  const failedStages = Object.entries(asset.analysis ?? {})
    .filter(([k, v]) => k !== "state" && k !== "error" && v === "failed")
    .map(([k]) => k);
  const analysisFailed = !processing && !failed && !analysing && failedStages.length > 0;
  const unanalysed = isUnanalysed(asset);
  // Name the stage actually running rather than always saying "transcribing".
  // Analysis is several stages and any of them can be the slow one — a re-index
  // after a vision-model change re-embeds frames and transcribes nothing, so a
  // fixed label there is simply untrue. Whichever stage is "pending" is the one
  // in flight; stages that never ran have no marker at all.
  const runningStage = ((): string => {
    const a = asset.analysis;
    if (!a) return "analysing";
    if (a.transcription === "pending") return "transcribing";
    if (a.vision === "pending") return "tagging frames";
    if (a.motion === "pending") return "reading motion";
    if (a.palette === "pending") return "sampling colour";
    if (a.beats === "pending") return "finding beats";
    if (a.diarization === "pending") return "separating speakers";
    if (a.scenes === "pending") return "detecting cuts";
    return "analysing";
  })();
  const statusTitle = failed
    ? (asset.error ?? "Processing failed")
    : processing
      ? "Processing…"
      : analysisState === "queued"
        ? "Queued for AI analysis"
        : analysisState === "running"
          ? `${runningStage.charAt(0).toUpperCase()}${runningStage.slice(1)}…`
          : analysisFailed
            ? (asset.analysis?.error ?? `Analysis failed: ${failedStages.join(", ")} — right-click to re-run`)
            : "Click to add at playhead";
  return (
    <div
      className="group relative flex cursor-pointer items-center gap-2 rounded-card border border-line-0 bg-bg-2 p-2 hover:border-line-1"
      onClick={onAdd}
      onContextMenu={onMenu}
      title={statusTitle}
    >
      <div className="relative flex h-10 w-14 shrink-0 items-center justify-center overflow-hidden rounded-control bg-bg-1">
        {thumb ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumb} alt="" className="h-full w-full object-cover" />
        ) : (
          <KindIcon kind={asset.kind} />
        )}
        {asset.generation && (
          <span
            className="absolute right-0.5 top-0.5 rounded-full bg-accent/90 px-1 text-[9px] font-bold leading-tight text-white"
            title={`Generated · ${asset.generation.provider}`}
          >
            ✦
          </span>
        )}
        {/* Duration pill. "Which take was the long one" is the question you
            ask most when picking from a list of near-identical clips, and it
            was previously only answerable by adding the clip and looking. */}
        {asset.duration != null && asset.duration > 0 && (
          <span className="absolute bottom-0.5 left-0.5 rounded bg-black/75 px-1 font-mono text-[9px] leading-[13px] text-white">
            {formatDuration(asset.duration)}
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium text-ink-0">
          {asset.filename}
        </div>
        <div className="text-[11px] text-ink-2">
          {failed ? (
            <span className="flex items-center gap-1 text-danger" title={asset.error}>
              <AlertTriangle className="h-3 w-3" /> failed — retry
            </span>
          ) : processing ? (
            <span className="flex items-center gap-1 text-warn">
              <Loader2 className="h-3 w-3 animate-spin" /> processing
            </span>
          ) : analysing ? (
            <span className="flex items-center gap-1 text-ink-2">
              <Loader2 className="h-3 w-3 animate-spin" />
              {analysisState === "queued" ? "queued for analysis" : `${runningStage}…`}
            </span>
          ) : analysisFailed ? (
            <span className="flex items-center gap-1 text-warn" title={asset.analysis?.error}>
              <AlertTriangle className="h-3 w-3" /> {failedStages.join(", ")} failed
            </span>
          ) : unanalysed ? (
            <span className="flex items-center gap-1 text-ink-2">
              <Sparkles className="h-3 w-3" /> not analysed
            </span>
          ) : (
            <>
              {asset.kind}
              {asset.duration ? (
                <span className="font-mono tabular-nums">
                  {" · "}
                  {formatDuration(asset.duration)}
                </span>
              ) : (
                ""
              )}
            </>
          )}
        </div>
      </div>
      {unanalysed && onAnalyse && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onAnalyse();
          }}
          className="rounded-control px-1.5 py-1 text-[11px] text-ink-2 opacity-0 hover:bg-accent/20 hover:text-accent group-hover:opacity-100"
          aria-label="Analyse this clip"
          title="Run AI analysis: transcript, tags, motion, colour"
        >
          Analyse
        </button>
      )}
      <button
        onClick={(e) => {
          e.stopPropagation();
          onRemove();
        }}
        className="rounded-control p-1 text-ink-2 opacity-0 hover:bg-danger/20 hover:text-danger group-hover:opacity-100"
        aria-label="Remove asset"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/* -------------------------------- SFX tab (17) ---------------------------- */

/**
 * Wave 17 meme SFX library tab: audition a sound (▶) and add it at the playhead.
 * The SFX are served from `data/sfx/` via the engine's /media/sfx route; adding
 * ingests the file as a project audio asset and drops it at the playhead.
 */
function SfxTab({
  projectId,
  playhead,
}: {
  projectId: string | null;
  playhead: number;
}) {
  const [sfx, setSfx] = React.useState<SfxEntry[] | null>(null);
  const [adding, setAdding] = React.useState<string | null>(null);
  const audioRef = React.useRef<HTMLAudioElement | null>(null);
  const applyRemoteProject = useEditorStore((s) => s.patchLocal);
  const project = useEditorStore((s) => s.project);

  React.useEffect(() => {
    engine
      .listSfx()
      .then((r) => setSfx(r.sfx))
      .catch(() => setSfx([]));
  }, []);

  const audition = (entry: SfxEntry) => {
    if (!audioRef.current) audioRef.current = new Audio();
    const a = audioRef.current;
    a.src = `${ENGINE_URL}${entry.url}`;
    a.currentTime = 0;
    void a.play().catch(() => {});
  };

  const add = async (entry: SfxEntry) => {
    if (!projectId) return;
    setAdding(entry.name);
    try {
      const res = await engine.addSfx(projectId, {
        name: entry.name,
        atSeconds: playhead,
      });
      if (project) applyRemoteProject(res.project);
      toast.success(`Added "${entry.name}" at ${playhead.toFixed(1)}s`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to add SFX");
    } finally {
      setAdding(null);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3">
      {sfx === null ? (
        <div className="mt-6 flex justify-center">
          <Loader2 className="h-5 w-5 animate-spin text-ink-2" />
        </div>
      ) : sfx.length === 0 ? (
        <p className="mt-6 text-center text-xs text-ink-2">
          No SFX yet. Run <code className="text-ink-1">node scripts/fetch-sfx.mjs</code> to populate the library.
        </p>
      ) : (
        <div className="flex flex-col gap-1.5">
          {sfx.map((entry) => (
            <div
              key={entry.name}
              className="flex items-center gap-2 rounded-card border border-line-0 bg-bg-2 px-2.5 py-1.5"
            >
              <button
                onClick={() => audition(entry)}
                className="rounded-control bg-bg-3 p-1.5 text-ink-1 hover:text-accent"
                title="Audition"
              >
                <Play className="h-3.5 w-3.5" />
              </button>
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-ink-0">{entry.name}</div>
                <div className="font-mono text-[10px] tabular-nums text-ink-2">
                  {entry.duration.toFixed(2)}s
                </div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => add(entry)}
                disabled={adding === entry.name}
                title="Add at playhead"
              >
                {adding === entry.name ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------ Stock tab (15-P2) ------------------------- */

const STOCK_PROVIDERS: Array<{
  key: StockProvider;
  type: StockMediaType;
  label: string;
}> = [
  { key: "pexels", type: "video", label: "Video" },
  { key: "pexels", type: "photo", label: "Photo" },
  { key: "freesound", type: "audio", label: "SFX" },
];

function StockTab({
  projectId,
  onImported,
}: {
  projectId: string | null;
  onImported: (a: EngineAsset) => void;
}) {
  const [filterIdx, setFilterIdx] = React.useState(0);
  const [query, setQuery] = React.useState("");
  const [results, setResults] = React.useState<StockResult[] | null>(null);
  const [searching, setSearching] = React.useState(false);
  const [notConfigured, setNotConfigured] = React.useState(false);
  const [importing, setImporting] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<{ pexels: boolean; freesound: boolean } | null>(null);

  const filter = STOCK_PROVIDERS[filterIdx]!;

  React.useEffect(() => {
    engine.stockStatus().then(setStatus).catch(() => setStatus(null));
  }, []);

  const providerConfigured =
    status == null
      ? true
      : filter.key === "pexels"
        ? status.pexels
        : status.freesound;

  const runSearch = React.useCallback(async () => {
    const q = query.trim();
    if (!projectId || !q) {
      setResults(null);
      return;
    }
    setSearching(true);
    setNotConfigured(false);
    try {
      const r = await engine.stockSearch({
        provider: filter.key,
        q,
        type: filter.type,
      });
      setResults(r.results);
    } catch (e) {
      if (e instanceof EngineError && e.code === "NOT_CONFIGURED") {
        setNotConfigured(true);
        setResults(null);
      } else {
        toast.error(e instanceof Error ? e.message : "Search failed");
        setResults([]);
      }
    } finally {
      setSearching(false);
    }
  }, [query, projectId, filter.key, filter.type]);

  // Re-search when the provider filter changes (if there's a query).
  React.useEffect(() => {
    if (query.trim()) void runSearch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterIdx]);

  const doImport = async (r: StockResult) => {
    if (!projectId) return;
    setImporting(r.id);
    try {
      const { asset } = await engine.stockImport(projectId, {
        provider: r.provider,
        id: r.id,
        type: r.type,
        downloadUrl: r.downloadUrl,
        filename: r.filename,
        attribution: r.attribution,
        sourceUrl: r.sourceUrl,
        author: r.author,
      });
      onImported(asset);
      toast.success(`Imported ${r.title || r.filename}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Import failed");
    } finally {
      setImporting(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* provider filter */}
      <div className="flex gap-1 px-3 pt-3">
        {STOCK_PROVIDERS.map((p, i) => (
          <button
            key={`${p.key}-${p.type}`}
            onClick={() => setFilterIdx(i)}
            className={`flex-1 rounded-control border px-2 py-1 text-[11px] font-medium transition-colors ${
              i === filterIdx
                ? "border-accent bg-accent-dim text-ink-0"
                : "border-line-1 text-ink-2 hover:text-ink-0"
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>
      <p className="px-3 pt-1 text-[10px] text-ink-2">
        {filter.key === "pexels" ? "Pexels" : "Freesound"}
      </p>

      {/* search box */}
      <div className="px-3 pb-2 pt-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-2" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void runSearch();
            }}
            placeholder={
              filter.type === "audio" ? "Search sound effects…" : "Search stock…"
            }
            className="h-8 w-full rounded-control border border-line-1 bg-bg-2 pl-7 pr-7 text-xs text-ink-0 outline-none focus:border-accent"
          />
          {query && (
            <button
              onClick={() => {
                setQuery("");
                setResults(null);
              }}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-control p-0.5 text-ink-2 hover:text-ink-0"
              aria-label="Clear"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {notConfigured || !providerConfigured ? (
          <div className="mt-6 rounded-card border border-dashed border-line-1 p-4 text-center">
            <Sparkles className="mx-auto mb-2 h-5 w-5 text-ink-2" />
            <p className="text-xs text-ink-1">
              {filter.key === "pexels" ? "Pexels" : "Freesound"} isn’t connected.
            </p>
            <p className="mt-1 text-[11px] text-ink-2">
              Add an API key in Chat settings → Integrations to search stock{" "}
              {filter.type === "audio" ? "sound effects" : "media"}.
            </p>
          </div>
        ) : searching ? (
          <div className="mt-4 flex items-center justify-center gap-1.5 text-xs text-ink-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> searching…
          </div>
        ) : results === null ? (
          <p className="mt-6 text-center text-xs text-ink-2">
            Search for {filter.type === "audio" ? "sound effects" : "footage & photos"}
          </p>
        ) : results.length === 0 ? (
          <p className="mt-6 text-center text-xs text-ink-2">No matches</p>
        ) : (
          <div className="flex flex-col gap-2">
            {results.map((r) => (
              <StockCard
                key={`${r.provider}-${r.id}`}
                result={r}
                importing={importing === r.id}
                onImport={() => doImport(r)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function StockCard({
  result,
  importing,
  onImport,
}: {
  result: StockResult;
  importing: boolean;
  onImport: () => void;
}) {
  const isAudio = result.type === "audio";
  return (
    <div className="group flex items-center gap-2 rounded-card border border-line-0 bg-bg-2 p-2">
      <div className="flex h-11 w-16 shrink-0 items-center justify-center overflow-hidden rounded-control bg-bg-1">
        {result.thumbUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={result.thumbUrl} alt="" className="h-full w-full object-cover" />
        ) : isAudio ? (
          <Music className="h-4 w-4 text-ink-1" />
        ) : (
          <Film className="h-4 w-4 text-ink-1" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium text-ink-0">
          {result.title || result.filename}
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-ink-2">
          {typeof result.duration === "number" && (
            <span className="font-mono tabular-nums">
              {result.duration.toFixed(1)}s
            </span>
          )}
          {result.author && <span className="truncate">· {result.author}</span>}
          {result.sourceUrl && (
            <a
              href={result.sourceUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="text-ink-2 hover:text-ink-0"
              title="Open source"
            >
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
        {result.previewUrl && isAudio && (
          // eslint-disable-next-line jsx-a11y/media-has-caption
          <audio
            src={result.previewUrl}
            controls
            preload="none"
            className="mt-1 h-6 w-full"
          />
        )}
      </div>
      <Button
        size="sm"
        variant="outline"
        onClick={onImport}
        disabled={importing}
        title="Import into project"
      >
        {importing ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Download className="h-3.5 w-3.5" />
        )}
      </Button>
    </div>
  );
}
