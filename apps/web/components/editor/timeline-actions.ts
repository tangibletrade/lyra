import { toast } from "sonner";
import type { Item, Project } from "@lyra/timeline";
import { EngineError } from "@/lib/engine-client";
import { useEditorStore } from "@/state/editor-store";

/**
 * Shared timeline mutation helpers used by the toolbar, keyboard map, and
 * timeline interactions. Each wraps a store op call with UX-friendly error
 * handling (contract OpErrors → toasts).
 */

function allItems(project: Project): Item[] {
  return project.tracks.flatMap((t) => t.items);
}

export function findItemById(
  project: Project,
  id: string,
): Item | undefined {
  return allItems(project).find((i) => i.id === id);
}

async function safe(run: () => Promise<void>, label: string) {
  try {
    await run();
  } catch (e) {
    const msg = e instanceof Error ? e.message : "operation failed";
    toast.error(`${label}: ${msg}`);
  }
}

export function useTimelineActions() {
  const runOp = useEditorStore((s) => s.runOp);
  const runOps = useEditorStore((s) => s.runOps);

  return {
    undo: async () => {
      try {
        await useEditorStore.getState().undo();
      } catch (e) {
        if (e instanceof EngineError && e.code === "NOTHING_TO_UNDO") {
          toast.message("Nothing to undo");
        } else {
          toast.error(e instanceof Error ? e.message : "Undo failed");
        }
      }
    },

    redo: async () => {
      try {
        await useEditorStore.getState().redo();
      } catch (e) {
        if (e instanceof EngineError && e.code === "NOTHING_TO_REDO") {
          toast.message("Nothing to redo");
        } else {
          toast.error(e instanceof Error ? e.message : "Redo failed");
        }
      }
    },

    splitAtPlayhead: async () => {
      const { project, playhead, selection } = useEditorStore.getState();
      if (!project) return;
      // Split selected items that straddle the playhead; else split all under it.
      const targets = (
        selection.length
          ? (selection
              .map((id) => findItemById(project, id))
              .filter(Boolean) as Item[])
          : allItems(project)
      ).filter((i) => playhead > i.start + 0.001 && playhead < i.end - 0.001);
      if (targets.length === 0) {
        toast.message("Nothing to split at the playhead");
        return;
      }
      await safe(
        () =>
          runOps(
            targets.map((i) => ({
              op: "splitItem",
              args: { itemId: i.id, time: playhead },
            })),
          ),
        "Split",
      );
    },

    deleteSelected: async () => {
      const { selection } = useEditorStore.getState();
      if (selection.length === 0) return;
      await safe(
        () => runOp("deleteItems", { itemIds: selection }),
        "Delete",
      );
      useEditorStore.getState().clearSelection();
    },

    /**
     * Ripple delete: remove the selected items AND close the gaps they leave by
     * shifting every downstream item on each affected track left by the deleted
     * span. Single batch so it's one undo step. Only ripples same-track items
     * that start at/after the earliest deleted start on that track.
     */
    rippleDeleteSelected: async () => {
      const { selection, project } = useEditorStore.getState();
      if (!project || selection.length === 0) return;
      const selSet = new Set(selection);
      const deleted = allItems(project).filter((i) => selSet.has(i.id));
      if (deleted.length === 0) return;

      // Per track: total deleted span + the earliest deleted start.
      const byTrack = new Map<string, { span: number; from: number }>();
      for (const t of project.tracks) {
        const del = t.items.filter((i) => selSet.has(i.id));
        if (del.length === 0) continue;
        const span = del.reduce((s, i) => s + (i.end - i.start), 0);
        const from = Math.min(...del.map((i) => i.start));
        byTrack.set(t.id, { span, from });
      }

      const moveOps: Array<{ op: string; args: Record<string, unknown> }> = [];
      for (const t of project.tracks) {
        const info = byTrack.get(t.id);
        if (!info) continue;
        // Downstream survivors on this track, in start order, shift left by span.
        const downstream = t.items
          .filter((i) => !selSet.has(i.id) && i.start >= info.from)
          .sort((a, b) => a.start - b.start);
        for (const i of downstream) {
          moveOps.push({
            op: "moveItem",
            args: {
              itemId: i.id,
              start: Math.max(0, i.start - info.span),
              trackId: t.id,
            },
          });
        }
      }

      await safe(
        () =>
          runOps([
            { op: "deleteItems", args: { itemIds: selection } },
            ...moveOps,
          ]),
        "Ripple delete",
      );
      useEditorStore.getState().clearSelection();
    },

    duplicateSelected: async () => {
      const { selection, project } = useEditorStore.getState();
      if (!project || selection.length === 0) return;
      await safe(
        () =>
          runOps(
            selection.map((id) => ({ op: "cloneItem", args: { itemId: id } })),
          ),
        "Duplicate",
      );
    },

    nudgeSelected: async (deltaSeconds: number) => {
      const { selection, project } = useEditorStore.getState();
      if (!project || selection.length === 0) return;
      const ops = selection
        .map((id) => findItemById(project, id))
        .filter(Boolean)
        .map((i) => ({
          op: "moveItem",
          args: { itemId: (i as Item).id, start: Math.max(0, (i as Item).start + deltaSeconds) },
        }));
      if (ops.length) await safe(() => runOps(ops), "Nudge");
    },
  };
}
