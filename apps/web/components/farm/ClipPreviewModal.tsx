"use client";
import * as React from "react";
import { Dialog } from "@/components/ui/dialog";
import { absoluteUrl } from "@/lib/config";
import type { FarmClip } from "@/lib/engine-client";

/** Wave 18 — plays the first finished export of a farm clip, or shows per-aspect render progress. */
export function ClipPreviewModal({
  clip,
  open,
  onClose,
}: {
  clip: FarmClip | null;
  open: boolean;
  onClose: () => void;
}) {
  const doneExport = clip?.exportStatuses?.find(
    (e) => e.status === "done" && e.outputUrl,
  );

  return (
    <Dialog open={open} onClose={onClose} title={clip?.hook ?? "Preview"} className="max-w-lg">
      {!clip ? null : doneExport ? (
        <video
          key={doneExport.jobId}
          controls
          autoPlay
          src={absoluteUrl(doneExport.outputUrl)}
          className="w-full rounded-control bg-black"
        />
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-ink-2">Export still rendering…</p>
          {(clip.exportStatuses ?? []).map((e) => (
            <div key={e.jobId} className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-xs text-ink-1">
                <span>{e.aspect}</span>
                <span className="font-mono tabular-nums text-ink-2">
                  {Math.round((e.progress ?? 0) * 100)}%
                </span>
              </div>
              <div className="h-1 w-full overflow-hidden rounded-full bg-bg-2">
                <div
                  className="h-full rounded-full bg-accent transition-[width] duration-[120ms] ease-out"
                  style={{ width: `${Math.round((e.progress ?? 0) * 100)}%` }}
                />
              </div>
            </div>
          ))}
          {(!clip.exportStatuses || clip.exportStatuses.length === 0) && (
            <p className="text-xs text-ink-2">No export jobs yet.</p>
          )}
        </div>
      )}
    </Dialog>
  );
}
