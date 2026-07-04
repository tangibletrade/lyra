"use client";
import * as React from "react";
import { Upload, Loader2, Film, Trash2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { engine, type EngineAsset } from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { useEditorStore } from "@/state/editor-store";
import { Button } from "@/components/ui/button";

/**
 * Reference tab (Wave 5). Upload or mark videos as style references. Reference
 * assets use `isReference` and are excluded from the Footage/Assets tab. Shows
 * the AI style report (from GET /reference-report) for the selected reference.
 * "Reference videos guide the AI's style — they never appear on your timeline."
 */
export function ReferencePanel() {
  const projectId = useEditorStore((s) => s.projectId);
  const assets = useEditorStore((s) => s.assets);
  const setAssets = useEditorStore((s) => s.setAssets);
  const applyAssetUpdate = useEditorStore((s) => s.applyAssetUpdate);

  const [uploading, setUploading] = React.useState(false);
  const [dragOver, setDragOver] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const references = assets.filter((a) => a.isReference);
  const nonReferences = assets.filter((a) => !a.isReference && a.kind === "video");

  const uploadRefs = async (files: File[]) => {
    if (!projectId || files.length === 0) return;
    setUploading(true);
    try {
      const created = await engine.uploadAssets(projectId, files);
      const map = new Map(assets.map((a) => [a.id, a]));
      for (const a of created) map.set(a.id, { ...a, isReference: true });
      setAssets([...map.values()]);
      // Mark each as reference on the server.
      await Promise.all(
        created.map((a) =>
          engine.setAssetReference(projectId, a.id, true).catch(() => {}),
        ),
      );
      toast.success(`Added ${created.length} reference${created.length > 1 ? "s" : ""}`);
    } catch {
      toast.error("Upload failed — is the engine running?");
    } finally {
      setUploading(false);
    }
  };

  const toggleReference = async (asset: EngineAsset, isRef: boolean) => {
    if (!projectId) return;
    try {
      const { asset: updated } = await engine.setAssetReference(
        projectId,
        asset.id,
        isRef,
      );
      applyAssetUpdate(updated);
    } catch {
      toast.error("Update failed");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-zinc-800 px-3 py-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
          Reference
        </span>
        <p className="mt-1 text-[11px] leading-snug text-zinc-500">
          Reference videos guide the AI&apos;s style — they never appear on your
          timeline.
        </p>
      </div>

      <div
        className={`m-3 flex flex-col items-center gap-2 rounded-lg border border-dashed p-4 text-center transition-colors ${
          dragOver ? "border-violet-500 bg-violet-500/10" : "border-zinc-700"
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          uploadRefs(Array.from(e.dataTransfer.files));
        }}
      >
        {uploading ? (
          <Loader2 className="h-5 w-5 animate-spin text-zinc-400" />
        ) : (
          <Upload className="h-5 w-5 text-zinc-500" />
        )}
        <p className="text-xs text-zinc-500">Drop a reference video</p>
        <Button size="sm" variant="outline" onClick={() => inputRef.current?.click()}>
          Upload reference
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept="video/*"
          className="hidden"
          onChange={(e) => {
            uploadRefs(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {references.length === 0 && (
          <p className="mt-2 text-center text-xs text-zinc-600">
            No references yet
          </p>
        )}
        <div className="flex flex-col gap-2">
          {references.map((a) => (
            <ReferenceCard
              key={a.id}
              asset={a}
              projectId={projectId}
              onUnmark={() => toggleReference(a, false)}
            />
          ))}
        </div>

        {nonReferences.length > 0 && (
          <div className="mt-4">
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-600">
              Mark existing footage as reference
            </div>
            <div className="flex flex-col gap-1.5">
              {nonReferences.map((a) => (
                <button
                  key={a.id}
                  onClick={() => toggleReference(a, true)}
                  className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-800/40 px-2 py-1.5 text-left hover:border-zinc-700"
                >
                  <Film className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-300">
                    {a.filename}
                  </span>
                  <Sparkles className="h-3 w-3 shrink-0 text-zinc-600" />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ReferenceCard({
  asset,
  projectId,
  onUnmark,
}: {
  asset: EngineAsset;
  projectId: string | null;
  onUnmark: () => void;
}) {
  const thumb = absoluteUrl(asset.thumbUrl);
  const [report, setReport] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [open, setOpen] = React.useState(false);

  const loadReport = async () => {
    if (!projectId || report != null) {
      setOpen((o) => !o);
      return;
    }
    setLoading(true);
    setOpen(true);
    try {
      const r = await engine.referenceReport(projectId, asset.id);
      setReport(r.report);
    } catch {
      setReport("Style report unavailable yet — analysis may still be running.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-800/40">
      <div className="flex items-center gap-2 p-2">
        <div className="flex h-10 w-14 shrink-0 items-center justify-center overflow-hidden rounded bg-zinc-900">
          {thumb ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={thumb} alt="" className="h-full w-full object-cover" />
          ) : (
            <Film className="h-4 w-4 text-zinc-400" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-zinc-200">
            {asset.filename}
          </div>
          <button
            onClick={loadReport}
            className="text-[11px] text-violet-400 hover:text-violet-300"
          >
            {open ? "Hide style report" : "View AI style report"}
          </button>
        </div>
        <button
          onClick={onUnmark}
          className="rounded p-1 text-zinc-500 hover:bg-red-600/20 hover:text-red-400"
          aria-label="Unmark reference"
          title="Remove from references"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
      {open && (
        <div className="border-t border-zinc-800 px-2.5 py-2">
          {loading ? (
            <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
              <Loader2 className="h-3 w-3 animate-spin" /> building report…
            </div>
          ) : (
            <pre className="whitespace-pre-wrap break-words text-[11px] leading-snug text-zinc-400">
              {report}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
