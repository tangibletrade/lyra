"use client";
import * as React from "react";
import { Loader2, Sparkles, Wand2, ImageIcon, Film, X } from "lucide-react";
import { toast } from "sonner";
import {
  engine,
  type EngineAsset,
  type GenProviderInfo,
  type GenKind,
} from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { Button } from "@/components/ui/button";

/**
 * G1 — the "Generate" tab. A clip can be a PROMPT that generates its own media.
 * Prompt box + kind/provider picker + optional first/last-frame + ref image
 * pickers → generates into the project. The finished asset streams in via WS
 * (asset:update); we also poll the job so the tab shows completion inline.
 */

interface InFlight {
  jobId: string;
  prompt: string;
  provider: string;
  status: "queued" | "running" | "done" | "error";
  assetId?: string;
  error?: string;
}

export function GenerateTab({
  projectId,
  assets,
  playhead,
  onAssetReady,
}: {
  projectId: string | null;
  assets: EngineAsset[];
  playhead: number;
  onAssetReady: (asset: EngineAsset) => void;
}) {
  const [prompt, setPrompt] = React.useState("");
  const [kind, setKind] = React.useState<GenKind>("image");
  const [providers, setProviders] = React.useState<GenProviderInfo[]>([]);
  const [provider, setProvider] = React.useState<string>("");
  const [model, setModel] = React.useState("");
  const [firstFrame, setFirstFrame] = React.useState<string>("");
  const [lastFrame, setLastFrame] = React.useState<string>("");
  const [refs, setRefs] = React.useState<string[]>([]);
  const [addToTimeline, setAddToTimeline] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [jobs, setJobs] = React.useState<InFlight[]>([]);

  const imageAssets = React.useMemo(
    () => assets.filter((a) => a.kind === "image" && a.status === "ready"),
    [assets],
  );

  React.useEffect(() => {
    let alive = true;
    engine
      .genProviders()
      .then((r) => {
        if (!alive) return;
        setProviders(r.providers);
        if (!provider && r.providers[0]) setProvider(r.providers[0].id);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedProvider = providers.find((p) => p.id === provider);
  const kindProviders = providers.filter((p) => p.kinds.includes(kind));

  // Keep provider valid for the chosen kind.
  React.useEffect(() => {
    if (selectedProvider && !selectedProvider.kinds.includes(kind)) {
      const fallback = providers.find((p) => p.kinds.includes(kind));
      if (fallback) setProvider(fallback.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  /** Poll a job until done/error, then surface the asset. */
  const track = React.useCallback(
    (jobId: string, meta: { prompt: string; provider: string }) => {
      setJobs((j) => [
        { jobId, prompt: meta.prompt, provider: meta.provider, status: "queued" },
        ...j,
      ]);
      let tries = 0;
      const tick = async () => {
        try {
          const { job } = await engine.getGenJob(jobId);
          setJobs((j) =>
            j.map((x) =>
              x.jobId === jobId
                ? { ...x, status: job.status, assetId: job.resultAssetId ?? undefined, error: job.error ?? undefined }
                : x,
            ),
          );
          if (job.status === "done" || job.status === "error") {
            if (job.status === "done" && job.resultAssetId && projectId) {
              const list = await engine.getAssets(projectId);
              const a = list.find((x) => x.id === job.resultAssetId);
              if (a) onAssetReady(a);
            }
            if (job.status === "error") toast.error(job.error ?? "Generation failed");
            return;
          }
        } catch {
          /* keep polling */
        }
        if (tries++ < 120) setTimeout(tick, 1000);
      };
      setTimeout(tick, 800);
    },
    [projectId, onAssetReady],
  );

  const submit = async () => {
    if (!projectId || !prompt.trim()) return;
    setBusy(true);
    try {
      const { job } = await engine.generate(projectId, {
        kind,
        prompt: prompt.trim(),
        provider: provider || undefined,
        model: model.trim() || undefined,
        firstFrameAssetId: firstFrame || undefined,
        lastFrameAssetId: lastFrame || undefined,
        refImageAssetIds: refs.length ? refs : undefined,
        addToTimeline: addToTimeline ? playhead : null,
      });
      track(job.id, { prompt: job.recipe.prompt, provider: job.recipe.provider });
      toast.success(`Generating via ${job.recipe.provider}…`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start generation");
    } finally {
      setBusy(false);
    }
  };

  const toggleRef = (id: string) =>
    setRefs((r) => (r.includes(id) ? r.filter((x) => x !== id) : [...r, id]));

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
      {/* Prompt */}
      <label className="micro-label mb-1">Prompt</label>
      <textarea
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") void submit();
        }}
        placeholder="a red apple on a wooden table…"
        rows={3}
        className="w-full resize-none rounded-control border border-line-1 bg-bg-2 p-2 text-xs text-ink-0 outline-none focus:border-accent"
      />

      {/* Kind + provider */}
      <div className="mt-2 flex items-center gap-2">
        <div className="flex rounded-control border border-line-1 bg-bg-2 p-0.5">
          <KindBtn active={kind === "image"} onClick={() => setKind("image")}>
            <ImageIcon className="h-3 w-3" /> Image
          </KindBtn>
          <KindBtn active={kind === "video"} onClick={() => setKind("video")}>
            <Film className="h-3 w-3" /> Video
          </KindBtn>
        </div>
        <select
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
          className="h-7 flex-1 rounded-control border border-line-1 bg-bg-2 px-1.5 text-xs text-ink-0 outline-none"
        >
          {kindProviders.map((p) => (
            <option key={p.id} value={p.id} disabled={p.requiresKey && !p.configured}>
              {p.label}
              {p.requiresKey && !p.configured ? " (needs key)" : ""}
            </option>
          ))}
        </select>
      </div>
      {selectedProvider && (
        <p className="mt-1 text-[11px] text-ink-2">{selectedProvider.note}</p>
      )}

      {/* Model slug (Replicate / OpenAI) */}
      {selectedProvider?.requiresKey && (
        <input
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder={
            provider === "replicate"
              ? "model slug, e.g. black-forest-labs/flux-schnell"
              : "model (optional)"
          }
          className="mt-2 h-7 w-full rounded-control border border-line-1 bg-bg-2 px-1.5 text-xs text-ink-0 outline-none"
        />
      )}

      {/* Frame + ref anchors (image assets) */}
      {imageAssets.length > 0 && (
        <details className="mt-2 rounded-control border border-line-0 bg-bg-2 p-2">
          <summary className="cursor-pointer text-[11px] text-ink-2">
            Frame &amp; reference anchors ({imageAssets.length} images)
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            <FramePick label="First frame" value={firstFrame} onChange={setFirstFrame} assets={imageAssets} />
            {kind === "video" && (
              <FramePick label="Last frame" value={lastFrame} onChange={setLastFrame} assets={imageAssets} />
            )}
            <div>
              <div className="micro-label mb-1">Reference images</div>
              <div className="flex flex-wrap gap-1.5">
                {imageAssets.map((a) => (
                  <button
                    key={a.id}
                    onClick={() => toggleRef(a.id)}
                    title={a.filename}
                    className={`h-9 w-12 overflow-hidden rounded-control border ${
                      refs.includes(a.id) ? "border-accent" : "border-line-1"
                    }`}
                  >
                    {a.thumbUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={absoluteUrl(a.thumbUrl)} alt="" className="h-full w-full object-cover" />
                    ) : (
                      <ImageIcon className="m-auto h-4 w-4 text-ink-2" />
                    )}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </details>
      )}

      <label className="mt-2 flex items-center gap-1.5 text-[11px] text-ink-2">
        <input
          type="checkbox"
          checked={addToTimeline}
          onChange={(e) => setAddToTimeline(e.target.checked)}
        />
        Add to timeline at playhead
      </label>

      <Button
        className="mt-2"
        size="sm"
        onClick={() => void submit()}
        disabled={busy || !prompt.trim() || !projectId}
      >
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wand2 className="h-3.5 w-3.5" />}
        Generate
      </Button>

      {/* In-flight / recent jobs */}
      {jobs.length > 0 && (
        <div className="mt-3 flex flex-col gap-1.5">
          <div className="micro-label">Generations</div>
          {jobs.map((j) => (
            <div
              key={j.jobId}
              className="flex items-center gap-2 rounded-control border border-line-0 bg-bg-2 p-1.5 text-[11px]"
            >
              {j.status === "done" ? (
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" />
              ) : j.status === "error" ? (
                <X className="h-3.5 w-3.5 shrink-0 text-danger" />
              ) : (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-ink-2" />
              )}
              <span className="min-w-0 flex-1 truncate text-ink-1" title={j.prompt}>
                {j.prompt}
              </span>
              <span className="shrink-0 text-ink-2">{j.status}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function KindBtn({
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
      className={`flex items-center gap-1 rounded-control px-2 py-1 text-[11px] ${
        active ? "bg-bg-3 text-ink-0" : "text-ink-2 hover:text-ink-0"
      }`}
    >
      {children}
    </button>
  );
}

function FramePick({
  label,
  value,
  onChange,
  assets,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  assets: EngineAsset[];
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-16 shrink-0 text-[11px] text-ink-2">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-7 flex-1 rounded-control border border-line-1 bg-bg-1 px-1.5 text-xs text-ink-0 outline-none"
      >
        <option value="">none</option>
        {assets.map((a) => (
          <option key={a.id} value={a.id}>
            {a.filename}
          </option>
        ))}
      </select>
    </div>
  );
}
