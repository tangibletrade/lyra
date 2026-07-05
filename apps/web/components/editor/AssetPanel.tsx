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
} from "lucide-react";
import { toast } from "sonner";
import {
  engine,
  type EngineAsset,
  type SearchResult,
} from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { formatDuration } from "@/lib/format";
import { itemFromAsset, newTextItem } from "@/lib/item-factory";
import { useEditorStore } from "@/state/editor-store";
import { Button } from "@/components/ui/button";
import { Timecode } from "@/components/ui/timecode";
import { useContextMenu, type MenuItem } from "@/components/ui/context-menu";

export function AssetPanel() {
  const projectId = useEditorStore((s) => s.projectId);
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

  /** Click a result: seek to its timestamp + select+add the asset trimmed there. */
  const openResult = async (r: SearchResult) => {
    const asset = assetById.get(r.assetId);
    if (!asset) return;
    if (typeof r.timestamp === "number") setPlayhead(r.timestamp);
    select([r.assetId]);
    if (asset.status !== "ready") {
      toast.message("Still processing…");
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
      const created = await engine.uploadAssets(projectId, files);
      // Merge (WS will flip them to ready).
      const map = new Map(allAssets.map((a) => [a.id, a]));
      for (const a of created) map.set(a.id, a);
      setAssets([...map.values()]);
      toast.success(`Uploaded ${created.length} file${created.length > 1 ? "s" : ""}`);
    } catch (e) {
      toast.error("Upload failed — is the engine running?");
    } finally {
      setUploading(false);
    }
  };

  const addToTimeline = async (asset: EngineAsset) => {
    if (asset.status !== "ready") {
      toast.message("Still processing…");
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
        <span className="micro-label">
          Assets
        </span>
        <Button size="sm" variant="ghost" onClick={addText} title="Add text">
          <Type className="h-3.5 w-3.5" /> Text
        </Button>
      </div>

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
                />
              ))}
            </div>
          </>
        )}
      </div>
      {menu.node}
    </div>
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

function AssetCard({
  asset,
  onAdd,
  onRemove,
  onMenu,
}: {
  asset: EngineAsset;
  onAdd: () => void;
  onRemove: () => void;
  onMenu?: (e: React.MouseEvent) => void;
}) {
  const thumb = absoluteUrl(asset.thumbUrl);
  const processing = asset.status !== "ready";
  return (
    <div
      className="group relative flex cursor-pointer items-center gap-2 rounded-card border border-line-0 bg-bg-2 p-2 hover:border-line-1"
      onClick={onAdd}
      onContextMenu={onMenu}
      title={processing ? "Processing…" : "Click to add at playhead"}
    >
      <div className="flex h-10 w-14 shrink-0 items-center justify-center overflow-hidden rounded-control bg-bg-1">
        {thumb ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumb} alt="" className="h-full w-full object-cover" />
        ) : (
          <KindIcon kind={asset.kind} />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium text-ink-0">
          {asset.filename}
        </div>
        <div className="text-[11px] text-ink-2">
          {processing ? (
            <span className="flex items-center gap-1 text-warn">
              <Loader2 className="h-3 w-3 animate-spin" /> processing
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
