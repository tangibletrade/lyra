"use client";
import * as React from "react";
import {
  X,
  Star,
  RotateCcw,
  Trash2,
  Save,
  Loader2,
  Dot,
} from "lucide-react";
import { toast } from "sonner";
import { engine, type HistoryEntry } from "@/lib/engine-client";
import { useEditorStore } from "@/state/editor-store";
import { timeAgo } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/**
 * History drawer (Wave 7F). Opened from the TopBar clock button. Shows the
 * merged history feed (checkpoints + recent ops, newest first): manual
 * checkpoints starred, autos subtle, ops as a faint activity trail. Restore
 * goes through a confirm dialog and the engine auto-checkpoints the current
 * state first, so restoring is always reversible.
 *
 * Also exports `useCheckpointShortcut` — the global Ctrl+S / Cmd+S "save
 * checkpoint" binding (mounted by TopBar so it works with the drawer closed).
 */

/** Save a manual checkpoint with a "Saved ✓" toast. Shared by Ctrl+S + button. */
export async function saveCheckpointNow(
  projectId: string,
  name?: string,
): Promise<boolean> {
  try {
    await engine.saveCheckpoint(projectId, name);
    toast.success("Saved ✓");
    return true;
  } catch (e) {
    toast.error(e instanceof Error ? e.message : "Save failed");
    return false;
  }
}

/**
 * Global "save checkpoint" trigger. The Ctrl/Cmd+S key chord itself lives in the
 * central bindings registry, which emits `lyra:save-checkpoint`; the command
 * palette emits the same event. This hook just performs the save so the drawer
 * can stay closed.
 */
export function useCheckpointShortcut() {
  const projectId = useEditorStore((s) => s.projectId);
  React.useEffect(() => {
    const onSave = () => {
      if (projectId) void saveCheckpointNow(projectId);
    };
    window.addEventListener("lyra:save-checkpoint", onSave);
    return () => window.removeEventListener("lyra:save-checkpoint", onSave);
  }, [projectId]);
}

export function HistoryDrawer({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const version = useEditorStore((s) => s.version);
  const applyRemoteProject = useEditorStore((s) => s.applyRemoteProject);

  const [entries, setEntries] = React.useState<HistoryEntry[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null); // checkpoint id
  const [confirmId, setConfirmId] = React.useState<string | null>(null);
  const [, setTick] = React.useState(0); // re-render for relative times

  const refresh = React.useCallback(async () => {
    if (!projectId) return;
    try {
      const res = await engine.getHistory(projectId);
      setEntries(res.entries);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load history");
    }
  }, [projectId]);

  // Load on open and whenever the doc version changes while open.
  React.useEffect(() => {
    if (!open) return;
    setLoading(true);
    void refresh().finally(() => setLoading(false));
  }, [open, version, refresh]);

  // Keep relative times fresh.
  React.useEffect(() => {
    if (!open) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 30_000);
    return () => window.clearInterval(id);
  }, [open]);

  if (!open || !projectId) return null;

  const save = async () => {
    setBusy("save");
    const ok = await saveCheckpointNow(projectId);
    setBusy(null);
    if (ok) void refresh();
  };

  const restore = async (checkpointId: string) => {
    setConfirmId(null);
    setBusy(checkpointId);
    try {
      const res = await engine.restoreCheckpoint(projectId, checkpointId);
      applyRemoteProject(res.version, res.project);
      toast.success("Checkpoint restored");
      void refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Restore failed");
    } finally {
      setBusy(null);
    }
  };

  const remove = async (checkpointId: string) => {
    setBusy(checkpointId);
    try {
      await engine.deleteCheckpoint(projectId, checkpointId);
      setEntries((prev) =>
        prev.filter((e) => !(e.type === "checkpoint" && e.id === checkpointId)),
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Delete failed");
    } finally {
      setBusy(null);
    }
  };

  const confirmEntry = entries.find(
    (e): e is Extract<HistoryEntry, { type: "checkpoint" }> =>
      e.type === "checkpoint" && e.id === confirmId,
  );

  return (
    <div className="fixed bottom-0 right-0 top-12 z-40 flex w-full max-w-[92vw] flex-col border-l border-line-0 bg-bg-1 pb-[env(safe-area-inset-bottom,0px)] shadow-float md:w-[340px] md:max-w-none md:pb-0">
      <div className="flex items-center justify-between border-b border-line-0 px-3 py-2">
        <span className="text-sm font-semibold text-ink-0">History</span>
        <div className="flex items-center gap-1.5">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void save()}
            disabled={busy === "save"}
            title="Save checkpoint (Ctrl+S)"
          >
            {busy === "save" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            Save checkpoint
          </Button>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close history">
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {loading && entries.length === 0 ? (
          <div className="flex items-center justify-center py-10 text-ink-2">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        ) : entries.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs text-ink-2">
            No history yet — make an edit or press Ctrl+S to save a checkpoint.
          </p>
        ) : (
          <ul className="flex flex-col">
            {entries.map((entry, i) =>
              entry.type === "checkpoint" ? (
                <li
                  key={entry.id}
                  className={cn(
                    "group flex items-center gap-2 rounded-card px-2 py-1.5 transition-colors",
                    entry.auto ? "hover:bg-bg-2" : "bg-bg-2 hover:bg-bg-3",
                  )}
                >
                  {entry.auto ? (
                    <Dot className="h-4 w-4 shrink-0 text-ink-2" />
                  ) : (
                    <Star className="h-3.5 w-3.5 shrink-0 fill-accent text-accent" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div
                      className={cn(
                        "truncate text-xs",
                        entry.auto ? "text-ink-1" : "font-medium text-ink-0",
                      )}
                    >
                      {entry.name}
                    </div>
                    <div
                      className="timecode text-[11px] text-ink-2"
                      title={new Date(entry.at).toLocaleString()}
                    >
                      v{entry.version} · {timeAgo(entry.at)}
                    </div>
                  </div>
                  {busy === entry.id ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-2" />
                  ) : (
                    <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                      <button
                        className="rounded-control p-1 text-ink-1 transition-colors hover:bg-bg-3 hover:text-ink-0"
                        onClick={() => setConfirmId(entry.id)}
                        title="Restore this checkpoint"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </button>
                      <button
                        className="rounded-control p-1 text-ink-2 transition-colors hover:bg-bg-3 hover:text-danger"
                        onClick={() => void remove(entry.id)}
                        title="Delete checkpoint"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </span>
                  )}
                </li>
              ) : (
                <li
                  key={`op-${entry.version}-${entry.at}-${i}`}
                  className="flex items-center gap-2 px-2 py-1"
                  title={new Date(entry.at).toLocaleString()}
                >
                  <span className="ml-1.5 h-1 w-1 shrink-0 rounded-full bg-line-1" />
                  <span className="min-w-0 flex-1 truncate text-[11px] text-ink-2">
                    {entry.op}
                  </span>
                  <span className="timecode shrink-0 text-[11px] text-ink-2">
                    v{entry.version} · {timeAgo(entry.at)}
                  </span>
                </li>
              ),
            )}
          </ul>
        )}
      </div>

      <div className="border-t border-line-0 px-3 py-2 text-[11px] leading-relaxed text-ink-2">
        Auto checkpoints are taken every ~20 edits (newest 50 kept). Manual
        saves (★) are kept forever.
      </div>

      <Dialog
        open={confirmId !== null}
        onClose={() => setConfirmId(null)}
        title="Restore checkpoint?"
      >
        <div className="flex flex-col gap-4">
          <p className="text-xs leading-relaxed text-ink-1">
            The project will be rolled back to{" "}
            <span className="font-medium text-ink-0">
              {confirmEntry ? `"${confirmEntry.name}" (v${confirmEntry.version})` : "this checkpoint"}
            </span>
            . Your current state is checkpointed first, so you can always come
            back.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setConfirmId(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => confirmId && void restore(confirmId)}
            >
              <RotateCcw className="h-3.5 w-3.5" /> Restore
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
