"use client";
import * as React from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Pencil,
  Check,
  RefreshCw,
  Play,
  Download,
  ExternalLink,
  Loader2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { engine, type FarmClip } from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { formatDuration } from "@/lib/format";
import { Button } from "@/components/ui/button";

function aspectClass(aspect: string | undefined): string {
  if (aspect === "1:1") return "aspect-square";
  if (aspect === "16:9") return "aspect-video";
  return "aspect-[9/16]";
}

export function ClipCard({
  clip,
  runId,
  onPreview,
}: {
  clip: FarmClip;
  runId: string;
  onPreview: (clip: FarmClip) => void;
}) {
  const qc = useQueryClient();
  const [editingCaption, setEditingCaption] = React.useState(false);
  const [captionDraft, setCaptionDraft] = React.useState(clip.caption);

  const invalidate = () => qc.invalidateQueries({ queryKey: ["farm-run", runId] });

  const update = useMutation({
    mutationFn: (body: { caption?: string; approved?: boolean }) =>
      engine.updateFarmClip(clip.id, body),
    onSuccess: () => {
      invalidate();
    },
    onError: () => toast.error("Update failed"),
  });

  const regenerate = useMutation({
    mutationFn: () => engine.regenerateFarmClip(clip.id),
    onSuccess: () => {
      toast.success("Regenerating…");
      invalidate();
    },
    onError: () => toast.error("Regenerate failed"),
  });

  const saveCaption = () => {
    setEditingCaption(false);
    const next = captionDraft.trim();
    if (next && next !== clip.caption) {
      update.mutate(
        { caption: next },
        { onSuccess: () => toast.success("Caption saved") },
      );
    }
  };

  const primaryAspect = clip.exportStatuses?.[0]?.aspect ?? clip.exports[0]?.aspect;
  const showThumb = clip.projectId && (clip.status === "ready" || clip.status === "exporting");
  const [thumbError, setThumbError] = React.useState(false);
  const doneExports = (clip.exportStatuses ?? []).filter((e) => e.status === "done" && e.outputUrl);

  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-card border border-hairline bg-bg-1 transition-colors duration-[120ms] ease-out",
        clip.approved && "ring-1 ring-accent",
        clip.status === "error" && "border-l-2 border-l-danger",
      )}
    >
      {/* Thumbnail */}
      <div className={cn("relative w-full overflow-hidden bg-bg-2", aspectClass(primaryAspect))}>
        {showThumb && !thumbError ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={engine.frameUrl(clip.projectId, 1.4)}
            alt={clip.hook}
            onError={() => setThumbError(true)}
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-3 text-center">
            <div className="h-px w-1/2 animate-pulse rounded-full bg-line-1" />
            <span className="text-xs text-ink-2">
              {clip.status === "assembling" ? "Assembling…" : clip.status === "error" ? "Failed" : "Pending…"}
            </span>
          </div>
        )}
        {clip.approved && (
          <div className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-accent">
            <Check className="h-3 w-3 text-accent-ink" />
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col gap-2 p-3">
        <p className="truncate font-medium text-ink-0" title={clip.hook}>
          {clip.hook}
        </p>

        {/* Caption */}
        {editingCaption ? (
          <div className="flex flex-col gap-1.5">
            <textarea
              autoFocus
              value={captionDraft}
              onChange={(e) => setCaptionDraft(e.target.value)}
              rows={2}
              className="w-full resize-none rounded-control border border-accent bg-bg-0 p-1.5 text-sm text-ink-0 outline-none"
            />
            <div className="flex gap-1.5">
              <Button size="sm" variant="primary" onClick={saveCaption}>
                Save
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setCaptionDraft(clip.caption);
                  setEditingCaption(false);
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex items-start justify-between gap-2">
            <p className="line-clamp-2 flex-1 text-sm text-ink-1">{clip.caption}</p>
            <button
              onClick={() => {
                setCaptionDraft(clip.caption);
                setEditingCaption(true);
              }}
              className="shrink-0 rounded-control p-1 text-ink-2 transition-colors duration-[120ms] ease-out hover:bg-bg-2 hover:text-ink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              aria-label="Edit caption"
              title="Edit caption"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Meta row */}
        <div className="flex items-center gap-2 text-xs text-ink-2">
          <span className="rounded-control bg-bg-2 px-1.5 py-0.5 text-ink-1">
            {clip.personaName}
          </span>
          <span className="font-mono tabular-nums">{clip.score}</span>
          <span className="font-mono tabular-nums">{formatDuration(clip.durationSec)}</span>
        </div>

        {clip.status === "error" && clip.error && (
          <p className="text-xs text-danger">{clip.error}</p>
        )}

        {/* Actions */}
        <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
          <Button size="sm" variant="outline" onClick={() => onPreview(clip)} title="Preview">
            <Play className="h-3.5 w-3.5" />
          </Button>

          <Link href={`/project/${clip.projectId}`} title="Open in editor">
            <Button size="sm" variant="outline">
              <ExternalLink className="h-3.5 w-3.5" />
            </Button>
          </Link>

          <Button
            size="sm"
            variant={clip.approved ? "primary" : "outline"}
            onClick={() => update.mutate({ approved: !clip.approved })}
            title={clip.approved ? "Unapprove" : "Approve"}
          >
            <Check className="h-3.5 w-3.5" />
          </Button>

          <Button
            size="sm"
            variant="outline"
            onClick={() => regenerate.mutate()}
            disabled={regenerate.isPending}
            title="Regenerate"
          >
            {regenerate.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
          </Button>

          {doneExports.length > 0 ? (
            <div className="flex items-center gap-1">
              {doneExports.map((e) => (
                <a
                  key={e.jobId}
                  href={absoluteUrl(e.outputUrl)}
                  download
                  title={`Download ${e.aspect}`}
                  className="inline-flex h-7 items-center gap-1 rounded-control border border-line-1 px-2 text-[12px] text-ink-1 transition-colors duration-[120ms] ease-out hover:bg-bg-2 hover:text-ink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <Download className="h-3 w-3" />
                  {e.aspect}
                </a>
              ))}
            </div>
          ) : (
            <span className="text-[11px] text-ink-2">Exports rendering…</span>
          )}
        </div>
      </div>
    </div>
  );
}
