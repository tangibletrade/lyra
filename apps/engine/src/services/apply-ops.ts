import { Project, OpError, findItem, autoAnchor } from "@lyra/timeline";
import {
  getProject,
  saveProject,
  appendOpLog,
} from "../db/repo.js";
import { applyOp, isKnownOp } from "../ops-registry.js";
import { broadcast } from "../ws.js";
import { pushUndoSnapshot } from "./history.js";
import { maybeAutoCheckpoint } from "./checkpoints.js";

/**
 * Shared timeline-mutation service.
 *
 * This is the ONE code path that mutates a stored project: validate op names,
 * apply each pure op to the loaded doc, bump the version once, persist, append
 * to the op log, and broadcast a `project:update` over WS so any open editor
 * tab updates live. Both the REST `/ops` routes and the MCP tools call it, so
 * an MCP mutation is byte-for-byte identical to a UI edit and every writer goes
 * through the same single point.
 */

export interface OpSpec {
  op: string;
  args?: unknown;
}

/** Typed error surfaced by `applyOps` for callers to map to HTTP / MCP errors. */
export class ApplyOpsError extends Error {
  code: string;
  /** Suggested HTTP status (404 not found, 400 unknown op, 422 op failure). */
  httpStatus: number;
  constructor(code: string, message: string, httpStatus: number) {
    super(message);
    this.name = "ApplyOpsError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ApplyOpsResult {
  project: Project;
  version: number;
}

export interface MutationSource {
  kind: "ui" | "mcp" | "chat";
  label?: string;
}

export interface AppliedOpSummary {
  op: string;
  itemIds: string[];
}

export interface ApplyOpsOptions {
  source?: MutationSource;
}

/**
 * Apply a list of ops atomically to the stored project `id`, bumping the
 * version once and broadcasting a single `project:update`. Throws
 * `ApplyOpsError` on not-found / unknown-op / op failure.
 */
export async function applyOps(
  id: string,
  specs: OpSpec[],
  options: ApplyOpsOptions = {},
): Promise<ApplyOpsResult> {
  const row = await getProject(id);
  if (!row) {
    throw new ApplyOpsError("NOT_FOUND", `Project not found: ${id}`, 404);
  }

  // Validate op names first (unknown op → 400).
  for (const spec of specs) {
    if (!spec || typeof spec.op !== "string" || !isKnownOp(spec.op)) {
      throw new ApplyOpsError(
        "UNKNOWN_OP",
        `Unknown op: ${spec?.op ?? "(missing)"}`,
        400,
      );
    }
  }

  const before = row.project;
  let project = before;
  try {
    for (const spec of specs) {
      project = applyOp(project, spec.op, spec.args);
    }
  } catch (err) {
    if (err instanceof OpError) {
      throw new ApplyOpsError(err.code, err.message, 422);
    }
    throw err;
  }

  // Keep overlays attached to the footage they annotate.
  //
  // An overlay's position is a timeline second but its meaning is a moment in
  // the footage, so every move or retime of the picture pulled the two apart —
  // a price card onto a different dish, a caption onto different words. This
  // repairs that as part of the edit rather than leaving it to be noticed
  // later. Items with no anchor are untouched, so existing projects are
  // unaffected until something pins them.
  project = autoAnchor(
    before,
    project,
    specs.map((sp) => (sp.args as { itemId?: string })?.itemId).filter((x): x is string => !!x),
  );

  // Wave 7F auto-checkpoint policy: durably snapshot the PRE-mutation doc
  // before this mutation lands (every 20 ops, or 5-min-stale with ops since).
  // Never throws — a checkpoint failure must not block the edit.
  await maybeAutoCheckpoint(id, row.project, row.version);

  // Snapshot the pre-mutation doc for server-side undo (clears redo stack).
  pushUndoSnapshot(id, row.project);

  const nextVersion = row.version + 1;
  project = { ...project, version: nextVersion };
  await saveProject(project);
  for (const spec of specs) {
    await appendOpLog(id, nextVersion, spec.op, spec.args);
  }

  broadcast(id, {
    type: "project:update",
    projectId: id,
    version: nextVersion,
    project,
    source: options.source ?? { kind: "ui" },
    ops: summarizeAppliedOps(specs, before, project),
  });

  return { project, version: nextVersion };
}

function summarizeAppliedOps(
  specs: OpSpec[],
  before: Project,
  after: Project,
): AppliedOpSummary[] {
  const newIds = new Set(
    allItemIds(after).filter((id) => !findItem(before, id)),
  );
  return specs.map((spec) => ({
    op: spec.op,
    itemIds: affectedItemIds(spec, before, after, newIds),
  }));
}

function allItemIds(project: Project): string[] {
  return project.tracks.flatMap((track) => track.items.map((item) => item.id));
}

function affectedItemIds(
  spec: OpSpec,
  before: Project,
  after: Project,
  newIds: Set<string>,
): string[] {
  const args =
    spec.args && typeof spec.args === "object"
      ? (spec.args as Record<string, unknown>)
      : {};
  const ids = new Set<string>();

  const add = (value: unknown) => {
    if (typeof value === "string") ids.add(value);
  };
  add(args.itemId);
  if (Array.isArray(args.itemIds)) args.itemIds.forEach(add);

  if (spec.op === "addItem" || spec.op === "cloneItem" || spec.op === "splitItem") {
    newIds.forEach((id) => ids.add(id));
  }

  if (spec.op === "removeRanges") {
    newIds.forEach((id) => ids.add(id));
  }

  return [...ids].filter((id) => findItem(before, id) || findItem(after, id));
}
