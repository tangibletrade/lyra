"use client";
import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { UploadCloud, Sparkles, Minus, Plus, Loader2, Film, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { engine, type EngineAsset, type Persona } from "@/lib/engine-client";
import { Button } from "@/components/ui/button";

/**
 * Wave 18 — Clip Farm setup panel: drop footage into a fresh "farm inbox"
 * project, pick personas, set clips-per-persona, and kick off a run.
 */
export function FarmSetup({
  onRunStarted,
}: {
  onRunStarted: (runId: string) => void;
}) {
  const [inboxId, setInboxId] = React.useState<string | null>(null);
  const [dragOver, setDragOver] = React.useState(false);
  const [dragOverRef, setDragOverRef] = React.useState(false);
  const [selectedPersonas, setSelectedPersonas] = React.useState<string[]>([]);
  const [clipsPerPersona, setClipsPerPersona] = React.useState(1);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const referenceInputRef = React.useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();

  const personasQuery = useQuery({
    queryKey: ["personas"],
    queryFn: engine.listPersonas,
  });

  const assetsQuery = useQuery({
    queryKey: ["farm-inbox-assets", inboxId],
    queryFn: () => engine.getAssets(inboxId as string),
    enabled: !!inboxId,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return 2000;
      return data.some((a) => a.status === "processing") ? 2000 : false;
    },
  });

  const createInboxAndUpload = useMutation({
    mutationFn: async (files: File[]) => {
      let id = inboxId;
      if (!id) {
        const res = await engine.createFarmInbox();
        id = res.project.id;
        setInboxId(id);
      }
      return engine.uploadAssets(id, files);
    },
    onSuccess: () => {
      toast.success("Footage uploaded — processing…");
    },
    onError: () => toast.error("Upload failed"),
  });

  // The reference video is inspiration, not footage: it uploads into the SAME
  // inbox (so the orchestrator can find it alongside the footage) but is
  // marked via the existing `isReference` flag (engine.setAssetReference) —
  // the run itself never lists it in assetIds, and the engine excludes it from
  // mining even if it somehow were included (farm/mining.ts).
  const uploadReference = useMutation({
    mutationFn: async (file: File) => {
      let id = inboxId;
      if (!id) {
        const res = await engine.createFarmInbox();
        id = res.project.id;
        setInboxId(id);
      }
      const [created] = await engine.uploadAssets(id, [file]);
      if (!created) throw new Error("Upload returned no asset");
      await engine.setAssetReference(id, created.id, true);
      return id;
    },
    onSuccess: (id) => {
      toast.success("Reference video added — matching its caption style");
      void queryClient.invalidateQueries({ queryKey: ["farm-inbox-assets", id] });
    },
    onError: () => toast.error("Reference upload failed"),
  });

  const removeReference = useMutation({
    mutationFn: async (asset: EngineAsset) => {
      if (!inboxId) return;
      await engine.setAssetReference(inboxId, asset.id, false);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["farm-inbox-assets", inboxId] });
    },
    onError: () => toast.error("Couldn't remove reference"),
  });

  const runFarm = useMutation({
    mutationFn: () =>
      engine.startFarmRun({
        sourceProjectId: inboxId as string,
        personas: selectedPersonas,
        clipsPerPersona,
      }),
    onSuccess: (res) => {
      toast.success("Farming started");
      onRunStarted(res.run.id);
    },
    onError: () => toast.error("Couldn't start the farm run"),
  });

  const handleFiles = (fileList: FileList | File[]) => {
    const files = Array.from(fileList).filter(
      (f) => f.type.startsWith("video/") || f.type.startsWith("audio/"),
    );
    if (files.length === 0) return;
    createInboxAndUpload.mutate(files);
  };

  const allAssets = assetsQuery.data ?? [];
  // The reference video is excluded from the footage list/count — it's style
  // inspiration, never something the run mines or places on a timeline.
  const assets = allAssets.filter((a) => !a.isReference);
  const referenceAsset = allAssets.find((a) => a.isReference);
  const readyCount = assets.filter((a) => a.status === "ready").length;
  const togglePersona = (id: string) =>
    setSelectedPersonas((prev) =>
      prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id],
    );

  const canRun = readyCount > 0 && selectedPersonas.length > 0 && !runFarm.isPending;

  return (
    <section className="flex flex-col gap-6 rounded-card border border-hairline bg-bg-1 p-6">
      {/* Drop zone */}
      <div>
        <div className="mb-2 text-[11px] uppercase tracking-[0.06em] text-ink-2">
          Footage
        </div>
        <div
          role="button"
          tabIndex={0}
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") fileInputRef.current?.click();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer.files?.length) handleFiles(e.dataTransfer.files);
          }}
          className={cn(
            "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-card border border-dashed border-hairline bg-bg-0 px-6 py-10 text-center transition-colors duration-[120ms] ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
            dragOver && "border-accent bg-accent/5",
          )}
        >
          <UploadCloud className="h-7 w-7 text-ink-2" />
          <p className="text-sm text-ink-1">
            Drop footage here to farm it into clips
          </p>
          <p className="text-xs text-ink-2">Video or audio — click to browse</p>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="video/*,audio/*"
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) handleFiles(e.target.files);
              e.target.value = "";
            }}
          />
        </div>

        {assets.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {assets.map((a) => (
              <AssetChip key={a.id} asset={a} />
            ))}
          </div>
        )}
      </div>

      {/* Reference video (optional) */}
      <div>
        <div className="mb-2 text-[11px] uppercase tracking-[0.06em] text-ink-2">
          Reference video (optional)
        </div>
        {referenceAsset ? (
          <div
            className="flex items-center gap-2 rounded-control border border-line-1 bg-bg-0 px-3 py-2"
            title={referenceAsset.filename}
          >
            <Film className="h-4 w-4 shrink-0 text-ai" />
            <span className="min-w-0 flex-1 truncate text-sm text-ink-1">
              {referenceAsset.filename}
            </span>
            <span className="shrink-0 text-[11px] text-ink-2">
              clips will match its caption style
            </span>
            <button
              type="button"
              onClick={() => removeReference.mutate(referenceAsset)}
              disabled={removeReference.isPending}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-ink-2 hover:bg-bg-2 hover:text-ink-0"
              aria-label="Remove reference video"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <div
            role="button"
            tabIndex={0}
            onClick={() => referenceInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") referenceInputRef.current?.click();
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOverRef(true);
            }}
            onDragLeave={() => setDragOverRef(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOverRef(false);
              const file = e.dataTransfer.files?.[0];
              if (file) uploadReference.mutate(file);
            }}
            className={cn(
              "flex cursor-pointer items-center justify-center gap-2 rounded-card border border-dashed border-hairline bg-bg-0 px-6 py-4 text-center transition-colors duration-[120ms] ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
              dragOverRef && "border-accent bg-accent/5",
            )}
          >
            {uploadReference.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin text-ink-2" />
            ) : (
              <Film className="h-4 w-4 text-ink-2" />
            )}
            <p className="text-xs text-ink-2">
              Drop a reference video to match its pacing, caption look, and structure
            </p>
            <input
              ref={referenceInputRef}
              type="file"
              accept="video/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) uploadReference.mutate(file);
                e.target.value = "";
              }}
            />
          </div>
        )}
      </div>

      {/* Personas */}
      <div>
        <div className="mb-2 text-[11px] uppercase tracking-[0.06em] text-ink-2">
          Personas
        </div>
        {personasQuery.isLoading && (
          <div className="flex items-center gap-2 text-sm text-ink-2">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading personas…
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {personasQuery.data?.personas.map((p) => (
            <PersonaChip
              key={p.id}
              persona={p}
              selected={selectedPersonas.includes(p.id)}
              onToggle={() => togglePersona(p.id)}
            />
          ))}
        </div>
      </div>

      {/* Clips per persona + run */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="mb-2 text-[11px] uppercase tracking-[0.06em] text-ink-2">
            Clips per persona
          </div>
          <div className="flex items-center gap-1 rounded-control border border-line-1 bg-bg-0 p-1">
            <button
              type="button"
              onClick={() => setClipsPerPersona((n) => Math.max(1, n - 1))}
              className="flex h-7 w-7 items-center justify-center rounded-control text-ink-2 transition-colors duration-[120ms] ease-out hover:bg-bg-2 hover:text-ink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              aria-label="Decrease clips per persona"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <span className="w-6 text-center font-mono text-sm tabular-nums text-ink-0">
              {clipsPerPersona}
            </span>
            <button
              type="button"
              onClick={() => setClipsPerPersona((n) => Math.min(5, n + 1))}
              className="flex h-7 w-7 items-center justify-center rounded-control text-ink-2 transition-colors duration-[120ms] ease-out hover:bg-bg-2 hover:text-ink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              aria-label="Increase clips per persona"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <Button
          variant="primary"
          disabled={!canRun}
          onClick={() => runFarm.mutate()}
          title={
            canRun
              ? "Start mining viral clips"
              : "Need at least one ready asset and one selected persona"
          }
        >
          {runFarm.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Sparkles className="h-4 w-4 text-ai" />
          )}
          Run Clip Farm
        </Button>
      </div>
    </section>
  );
}

function AssetChip({ asset }: { asset: EngineAsset }) {
  const processing = asset.status === "processing";
  return (
    <div
      className="flex flex-col gap-1 rounded-control border border-line-1 bg-bg-0 px-2.5 py-1.5"
      title={asset.filename}
    >
      <span className="max-w-[10rem] truncate text-xs text-ink-1">
        {asset.filename}
      </span>
      <div className="relative h-px w-full overflow-hidden rounded-full bg-line-0">
        {processing ? (
          <div className="absolute inset-y-0 left-0 w-1/3 animate-pulse rounded-full bg-ai" />
        ) : (
          <div className="absolute inset-0 rounded-full bg-accent" />
        )}
      </div>
    </div>
  );
}

function PersonaChip({
  persona,
  selected,
  onToggle,
}: {
  persona: Persona;
  selected: boolean;
  onToggle: () => void;
}) {
  const aspect = persona.platforms[0]?.aspect;
  return (
    <button
      type="button"
      onClick={onToggle}
      title={persona.description}
      className={cn(
        "flex items-center gap-2 rounded-control border px-3 py-1.5 text-left text-sm transition-colors duration-[120ms] ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        selected
          ? "border-accent bg-accent/10 text-ink-0"
          : "border-line-1 bg-bg-0 text-ink-1 hover:bg-bg-2",
      )}
    >
      <span className="font-medium">{persona.name}</span>
      <span className="flex items-center gap-0.5" aria-hidden>
        {Array.from({ length: 3 }).map((_, i) => (
          <span
            key={i}
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              i < persona.memeIntensity ? "bg-ai" : "bg-line-1",
            )}
          />
        ))}
      </span>
      {aspect && (
        <span className="font-mono text-[11px] tabular-nums text-ink-2">
          {aspect}
        </span>
      )}
    </button>
  );
}
