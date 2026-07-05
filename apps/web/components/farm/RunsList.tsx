"use client";
import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ChevronDown, ChevronRight, Trash2, History } from "lucide-react";
import { cn } from "@/lib/utils";
import { engine } from "@/lib/engine-client";
import { timeAgo } from "@/lib/format";

/** Wave 18 — compact collapsible history of past farm runs. */
export function RunsList({
  activeRunId,
  onSelect,
}: {
  activeRunId: string | null;
  onSelect: (runId: string) => void;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = React.useState(false);

  const runsQuery = useQuery({
    queryKey: ["farm-runs"],
    queryFn: engine.listFarmRuns,
  });

  const del = useMutation({
    mutationFn: (id: string) => engine.deleteFarmRun(id),
    onSuccess: () => {
      toast.success("Run removed — clips kept as projects");
      qc.invalidateQueries({ queryKey: ["farm-runs"] });
    },
    onError: () => toast.error("Couldn't remove run"),
  });

  const runs = (runsQuery.data?.runs ?? []).filter((r) => r.status !== "deleted");

  return (
    <section className="rounded-card border border-hairline bg-bg-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <span className="flex items-center gap-2 text-[11px] uppercase tracking-[0.06em] text-ink-2">
          <History className="h-3.5 w-3.5" />
          Past runs
          {runs.length > 0 && (
            <span className="font-mono tabular-nums text-ink-2">({runs.length})</span>
          )}
        </span>
        {open ? (
          <ChevronDown className="h-4 w-4 text-ink-2" />
        ) : (
          <ChevronRight className="h-4 w-4 text-ink-2" />
        )}
      </button>

      {open && (
        <div className="flex flex-col gap-1 border-t border-line-0 p-2">
          {runs.length === 0 && (
            <p className="px-2 py-3 text-sm text-ink-2">No runs yet.</p>
          )}
          {runs.map((r) => (
            <div
              key={r.id}
              onClick={() => onSelect(r.id)}
              className={cn(
                "group flex cursor-pointer items-center justify-between rounded-control px-3 py-2 transition-colors duration-[120ms] ease-out hover:bg-bg-2",
                activeRunId === r.id && "bg-bg-2",
              )}
            >
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-sm text-ink-0">
                  {r.status} · {r.readyCount ?? 0}/{r.clipCount ?? 0} clips
                </span>
                <span className="text-xs text-ink-2">{timeAgo(r.updatedAt)}</span>
              </div>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  del.mutate(r.id);
                }}
                className="shrink-0 rounded-control p-1.5 text-ink-2 opacity-0 transition duration-[120ms] ease-out hover:bg-danger/20 hover:text-danger group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                aria-label="Remove run"
                title="Remove run"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
