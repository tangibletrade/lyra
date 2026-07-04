import { Project } from "@lyra/timeline";
import { getProject, saveProject } from "../db/repo.js";
import { broadcast } from "../ws.js";
import type { MutationSource } from "./apply-ops.js";

/**
 * Per-project undo/redo history for server-side mutations.
 *
 * STORAGE DECISION: in-memory Maps (not a DB table). It is the simpler reliable
 * option — no schema coupling, no migration, and snapshots are already-parsed
 * docs. Trade-off (documented + accepted): engine restarts lose history. Stacks
 * are capped at 50 snapshots per project.
 *
 * Semantics:
 *  - `pushUndoSnapshot(id, doc)` is called by the apply-ops service with the
 *    PRE-mutation doc right before persisting a successful mutation. Any new
 *    mutation clears the redo stack.
 *  - `undoProject` / `redoProject` restore the snapshot, ALWAYS bumping the
 *    version (never decrementing — versions are a monotonic op counter, not a
 *    history position), persist, and broadcast `project:update`.
 */

const MAX_HISTORY = 50;

const undoStacks = new Map<string, Project[]>();
const redoStacks = new Map<string, Project[]>();

function push(map: Map<string, Project[]>, id: string, doc: Project): void {
  const stack = map.get(id) ?? [];
  stack.push(doc);
  if (stack.length > MAX_HISTORY) stack.shift();
  map.set(id, stack);
}

/** Record the pre-mutation doc; called on every successful mutation. */
export function pushUndoSnapshot(projectId: string, doc: Project): void {
  push(undoStacks, projectId, doc);
  redoStacks.delete(projectId); // any new mutation invalidates redo
}

export function clearHistory(projectId: string): void {
  undoStacks.delete(projectId);
  redoStacks.delete(projectId);
}

export interface HistoryResult {
  project: Project;
  version: number;
}

/**
 * Restore a snapshot from `from`, pushing the current doc onto `to`.
 * Returns null when the source stack is empty or the project is gone.
 */
async function restore(
  projectId: string,
  from: Map<string, Project[]>,
  to: Map<string, Project[]>,
  source: MutationSource = { kind: "ui" },
  op: "undo" | "redo" = "undo",
): Promise<HistoryResult | null> {
  const stack = from.get(projectId);
  if (!stack || stack.length === 0) return null;

  const row = await getProject(projectId);
  if (!row) return null;

  const snapshot = stack.pop()!;
  push(to, projectId, row.project);

  const nextVersion = row.version + 1; // never decrement
  const project: Project = { ...snapshot, version: nextVersion };
  await saveProject(project);

  broadcast(projectId, {
    type: "project:update",
    projectId,
    version: nextVersion,
    project,
    source,
    ops: [{ op, itemIds: [] }],
  });

  return { project, version: nextVersion };
}

/** Undo the last mutation. Null when there is nothing to undo. */
export function undoProject(
  projectId: string,
  source?: MutationSource,
): Promise<HistoryResult | null> {
  return restore(projectId, undoStacks, redoStacks, source, "undo");
}

/** Redo the last undone mutation. Null when there is nothing to redo. */
export function redoProject(
  projectId: string,
  source?: MutationSource,
): Promise<HistoryResult | null> {
  return restore(projectId, redoStacks, undoStacks, source, "redo");
}
