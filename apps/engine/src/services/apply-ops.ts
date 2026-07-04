import { Project, OpError } from "@lyra/timeline";
import {
  getProject,
  saveProject,
  appendOpLog,
} from "../db/repo.js";
import { applyOp, isKnownOp } from "../ops-registry.js";
import { broadcast } from "../ws.js";
import { pushUndoSnapshot } from "./history.js";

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

/**
 * Apply a list of ops atomically to the stored project `id`, bumping the
 * version once and broadcasting a single `project:update`. Throws
 * `ApplyOpsError` on not-found / unknown-op / op failure.
 */
export async function applyOps(
  id: string,
  specs: OpSpec[],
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

  let project = row.project;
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
  });

  return { project, version: nextVersion };
}
