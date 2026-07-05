"use client";
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, KeyRound, Film } from "lucide-react";
import { engine, type FarmClip } from "@/lib/engine-client";
import { ClipCard } from "@/components/farm/ClipCard";
import { ClipPreviewModal } from "@/components/farm/ClipPreviewModal";
import { useFarmSocket } from "@/components/farm/useFarmSocket";

const ACTIVE_STATUSES = new Set(["queued", "mining", "assembling"]);

const STATUS_LABEL: Record<string, string> = {
  queued: "Queued",
  mining: "Mining moments",
  assembling: "Assembling clips",
  done: "Done",
  error: "Error",
  deleted: "Removed",
};

/** Wave 18 — progress board for the active (or selected) farm run + its clip grid. */
export function FarmBoard({ runId }: { runId: string }) {
  const qc = useQueryClient();
  const [previewClip, setPreviewClip] = React.useState<FarmClip | null>(null);

  const runQuery = useQuery({
    queryKey: ["farm-run", runId],
    queryFn: () => engine.getFarmRun(runId),
    refetchInterval: (query) => {
      const status = query.state.data?.run.status;
      return status && ACTIVE_STATUSES.has(status) ? 3000 : false;
    },
  });

  useFarmSocket({
    onFarmProgress: (msg) => {
      if (msg.runId !== runId) return;
      qc.invalidateQueries({ queryKey: ["farm-run", runId] });
    },
    onExportProgress: () => {
      qc.invalidateQueries({ queryKey: ["farm-run", runId] });
    },
  });

  if (runQuery.isLoading) {
    return (
      <div className="flex items-center gap-2 py-10 text-ink-2">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading run…
      </div>
    );
  }

  if (runQuery.isError || !runQuery.data) {
    return (
      <div className="rounded-card border border-hairline bg-bg-1 py-10 text-center text-ink-2">
        Couldn't load this run.
      </div>
    );
  }

  const { run, clips } = runQuery.data;

  if (run.status === "error" && run.error === "NOT_CONFIGURED") {
    return (
      <div className="flex flex-col items-center gap-3 rounded-card border border-hairline bg-bg-1 py-16 text-center">
        <KeyRound className="h-8 w-8 text-ink-2" />
        <p className="text-ink-1">
          Clip Farm needs an Anthropic API key to mine viral moments.
        </p>
        <p className="text-sm text-ink-2">Add one in chat settings.</p>
      </div>
    );
  }

  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center justify-between rounded-card border border-hairline bg-bg-1 px-4 py-3">
        <div className="flex items-center gap-2">
          {ACTIVE_STATUSES.has(run.status) && (
            <Loader2 className="h-4 w-4 animate-spin text-ai" />
          )}
          <span className="text-sm font-medium text-ink-0">
            {STATUS_LABEL[run.status] ?? run.status}
          </span>
          {run.note && <span className="text-sm text-ink-2">— {run.note}</span>}
        </div>
        <span className="font-mono text-xs tabular-nums text-ink-2">
          {run.readyCount ?? clips.filter((c) => c.status === "ready").length}/
          {run.clipCount ?? clips.length} ready
        </span>
      </div>

      {run.status === "error" && run.error && run.error !== "NOT_CONFIGURED" && (
        <div className="rounded-card border border-hairline bg-bg-1 px-4 py-3 text-sm text-danger">
          {run.error}
        </div>
      )}

      {clips.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-card border border-dashed border-hairline py-16 text-center">
          <Film className="h-7 w-7 text-ink-2" />
          <p className="text-ink-2">Clips will appear here as they're mined.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {clips.map((clip) => (
            <ClipCard
              key={clip.id}
              clip={clip}
              runId={runId}
              onPreview={setPreviewClip}
            />
          ))}
        </div>
      )}

      <ClipPreviewModal
        clip={previewClip}
        open={!!previewClip}
        onClose={() => setPreviewClip(null)}
      />
    </section>
  );
}
