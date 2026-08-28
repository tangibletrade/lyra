import { Project } from "@lyra/timeline";
import { getContext, findItem } from "@lyra/timeline";
import { getProject, listProjects } from "../db/repo.js";
import { markMcpActivity } from "../services/presence.js";

/**
 * Shared MCP helpers: project binding resolution, active-project state, the
 * compact `contextLite` payload returned by every mutation tool, and the
 * JSON/error content wrappers.
 */

/* ------------------------------ active project ---------------------------- */

let activeProjectId: string | null = null;

export function setActiveProject(id: string | null): void {
  activeProjectId = id;
  // Opening/creating a project is a strong "an agent is here" signal — mark
  // presence even though this path doesn't go through resolveProjectId.
  if (id) markMcpActivity(id);
}

export function getActiveProject(): string | null {
  return activeProjectId;
}

/* --------------------------- project binding ------------------------------ */

/**
 * Resolve the project a tool should operate on, per MCP-SPEC precedence:
 *   1. explicit `projectId` param
 *   2. server-side active project (set by `openProject`)
 *   3. if exactly one project exists, use it; otherwise error.
 * Throws an Error whose message lists candidates when ambiguous.
 */
export async function resolveProjectId(explicit?: string): Promise<string> {
  if (explicit) {
    markMcpActivity(explicit);
    return explicit;
  }
  if (activeProjectId) {
    markMcpActivity(activeProjectId);
    return activeProjectId;
  }
  const all = await listProjects();
  if (all.length === 1) {
    markMcpActivity(all[0]!.id);
    return all[0]!.id;
  }
  if (all.length === 0) {
    throw new Error(
      "NO_PROJECT: No projects exist. Call createProject first.",
    );
  }
  const list = all.map((p) => `${p.id} (${p.name})`).join(", ");
  throw new Error(
    `AMBIGUOUS_PROJECT: ${all.length} projects exist; pass projectId or call openProject. Projects: ${list}`,
  );
}

/** Load a project doc, throwing a clear error if missing. */
export async function loadProject(id: string): Promise<Project> {
  const row = await getProject(id);
  if (!row) throw new Error(`NOT_FOUND: Project not found: ${id}`);
  return row.project;
}

/* ------------------------------ content wrappers -------------------------- */

/**
 * MCP tool result shape. The SDK's `CallToolResult` has a precise content union;
 * we use a permissive alias so our JSON/error/image wrappers type-check against
 * `registerTool` callbacks without re-declaring the whole union.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolResult = { content: any[]; isError?: boolean };

/** Wrap a JSON-serializable value as MCP text content. */
export function jsonContent(value: unknown): ToolResult {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(value, null, 2) },
    ],
  };
}

/** Wrap an error message as an MCP tool error result. */
export function errorContent(message: string): ToolResult {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Run a tool body, converting thrown errors into MCP error content so the
 * client sees a clean coded message instead of a transport-level failure.
 */
export async function guard(
  fn: () => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorContent(message);
  }
}

/* ------------------------------ context lite ------------------------------ */

/**
 * Compact track/item timing overview (the lightweight `getContext` shape). Sent
 * with every mutation result so agents stay oriented without a round-trip.
 */
export function contextLite(project: Project) {
  const ctx = getContext(project);
  return { project: ctx.project, tracks: ctx.tracks };
}

/**
 * Standard mutation result: new version, a human summary, the ids touched, and
 * a compact contextLite. NOT the full project doc (per MCP-SPEC).
 */
export function mutationResult(
  project: Project,
  version: number,
  summary: string,
  affectedItemIds: string[],
) {
  return jsonContent({
    version,
    summary,
    affectedItemIds,
    contextLite: contextLite(project),
  });
}

/* --------------------------- item id discovery ---------------------------- */

/**
 * Compare two projects and return the ids of items that are new in `after`
 * (used to report `affectedItemIds` for add/split/clone ops that mint ids).
 */
export function newItemIds(before: Project, after: Project): string[] {
  const prev = new Set<string>();
  for (const t of before.tracks) for (const i of t.items) prev.add(i.id);
  const out: string[] = [];
  for (const t of after.tracks) {
    for (const i of t.items) if (!prev.has(i.id)) out.push(i.id);
  }
  return out;
}

/** Assert an item exists in a project, returning it. */
export function requireItem(project: Project, itemId: string) {
  const found = findItem(project, itemId);
  if (!found) throw new Error(`ITEM_NOT_FOUND: Item not found: ${itemId}`);
  return found.item;
}
