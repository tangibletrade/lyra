import { Project } from "@lyra/timeline";
import { nanoid } from "nanoid";
import { getClient } from "../db/client.js";
import { getProject, saveProject, appendOpLog } from "../db/repo.js";
import { broadcast } from "../ws.js";
import { pushUndoSnapshot } from "./history.js";
import type { MutationSource } from "./apply-ops.js";

/**
 * Checkpoints — the DURABLE versioning layer (Wave 7F).
 *
 * In-memory undo/redo (services/history.ts) is fast but dies with the process;
 * checkpoints are full doc snapshots persisted in SQLite, so they survive
 * restarts. Policy:
 *   - AUTO checkpoints are taken inside `applyOps` (via `maybeAutoCheckpoint`)
 *     with the PRE-mutation doc when ≥20 ops landed since the last checkpoint,
 *     or when the last checkpoint is >5 min old and at least one op landed
 *     since. Autos are pruned to the newest 50 per project.
 *   - MANUAL checkpoints (`createCheckpoint`, auto=0) are unlimited.
 *   - `restoreCheckpoint` first auto-checkpoints the CURRENT state ("Before
 *     restore"), then replaces the doc, bumps the version (monotonic — never
 *     decrements), persists, logs a `restoreCheckpoint` op, and broadcasts
 *     `project:update` — so a restore is itself undoable and visible live.
 *
 * The table is created lazily by this module (idempotent) to keep the diff
 * additive and conflict-free with concurrent schema work in db/client.ts.
 */

const AUTO_CHECKPOINT_OPS = 20;
const AUTO_CHECKPOINT_STALE_MS = 5 * 60 * 1000;
const AUTO_KEEP = 50;
const HISTORY_LIMIT = 100;

/* ------------------------------ table create ------------------------------ */

let tableReady: Promise<void> | null = null;

function ensureTable(): Promise<void> {
  if (tableReady) return tableReady;
  tableReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        doc TEXT NOT NULL,
        auto INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )`,
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_checkpoints_project
       ON checkpoints (project_id, created_at DESC)`,
    );
  })();
  // Allow a retry if the create itself failed (e.g. transient lock).
  tableReady.catch(() => {
    tableReady = null;
  });
  return tableReady;
}

/* --------------------------------- types ---------------------------------- */

/** Checkpoint metadata (never carries the doc — docs are heavy). */
export interface CheckpointMeta {
  id: string;
  projectId: string;
  version: number;
  name: string;
  auto: boolean;
  createdAt: number;
}

export type HistoryEntry =
  | { type: "op"; op: string; version: number; at: number }
  | {
      type: "checkpoint";
      id: string;
      name: string;
      auto: boolean;
      version: number;
      at: number;
    };

function rowToMeta(row: Record<string, unknown>): CheckpointMeta {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    version: Number(row.version),
    name: String(row.name),
    auto: Number(row.auto) === 1,
    createdAt: Number(row.created_at),
  };
}

/* --------------------------------- list ----------------------------------- */

/** List checkpoints for a project, newest first, without docs. */
export async function listCheckpoints(
  projectId: string,
): Promise<CheckpointMeta[]> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT id, project_id, version, name, auto, created_at
          FROM checkpoints WHERE project_id = ?
          ORDER BY created_at DESC, id DESC`,
    args: [projectId],
  });
  return res.rows.map((r) => rowToMeta(r as Record<string, unknown>));
}

/* -------------------------------- create ---------------------------------- */

/** Insert a checkpoint row from an already-loaded doc (no re-read). */
async function insertCheckpoint(
  projectId: string,
  name: string,
  doc: Project,
  version: number,
  auto: boolean,
): Promise<CheckpointMeta> {
  await ensureTable();
  const db = getClient();
  const meta: CheckpointMeta = {
    id: `chk_${nanoid(10)}`,
    projectId,
    version,
    name,
    auto,
    createdAt: Date.now(),
  };
  await db.execute({
    sql: `INSERT INTO checkpoints (id, project_id, version, name, doc, auto, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      meta.id,
      projectId,
      version,
      name,
      JSON.stringify(doc),
      auto ? 1 : 0,
      meta.createdAt,
    ],
  });
  if (auto) await pruneAutoCheckpoints(projectId);
  return meta;
}

/**
 * Create a MANUAL checkpoint (auto=0, unlimited) of the current stored doc.
 * Returns null when the project does not exist.
 */
export async function createCheckpoint(
  projectId: string,
  name?: string,
): Promise<CheckpointMeta | null> {
  const row = await getProject(projectId);
  if (!row) return null;
  const label = (name ?? "").trim() || "Manual save";
  return insertCheckpoint(projectId, label, row.project, row.version, false);
}

/** Keep only the newest `AUTO_KEEP` auto checkpoints per project. */
async function pruneAutoCheckpoints(projectId: string): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `DELETE FROM checkpoints
          WHERE project_id = ? AND auto = 1 AND id NOT IN (
            SELECT id FROM checkpoints
            WHERE project_id = ? AND auto = 1
            ORDER BY created_at DESC, id DESC
            LIMIT ?
          )`,
    args: [projectId, projectId, AUTO_KEEP],
  });
}

/* ---------------------------- auto policy hook ----------------------------- */

/**
 * Auto-checkpoint policy, called by `applyOps` with the PRE-mutation doc right
 * before persisting a mutation. Creates an "Auto" checkpoint when:
 *   - ≥20 ops landed since the last checkpoint, OR
 *   - the last checkpoint (or, if none, "the beginning of time") is older than
 *     5 minutes AND at least one op landed since.
 * Never throws — a checkpoint failure must not block the edit.
 */
export async function maybeAutoCheckpoint(
  projectId: string,
  preDoc: Project,
  preVersion: number,
): Promise<CheckpointMeta | null> {
  try {
    await ensureTable();
    const db = getClient();
    const lastRes = await db.execute({
      sql: `SELECT version, created_at FROM checkpoints
            WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
      args: [projectId],
    });
    const last = lastRes.rows[0] as
      | { version: unknown; created_at: unknown }
      | undefined;
    const sinceVersion = last ? Number(last.version) : 0;
    const opsRes = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM op_log WHERE project_id = ? AND version > ?`,
      args: [projectId, sinceVersion],
    });
    const opsSince = Number((opsRes.rows[0] as { n: unknown } | undefined)?.n ?? 0);
    const stale =
      !last || Date.now() - Number(last.created_at) > AUTO_CHECKPOINT_STALE_MS;

    if (opsSince >= AUTO_CHECKPOINT_OPS || (stale && opsSince > 0)) {
      return await insertCheckpoint(projectId, "Auto", preDoc, preVersion, true);
    }
    return null;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[checkpoints] auto-checkpoint failed:", err);
    return null;
  }
}

/* -------------------------------- restore --------------------------------- */

export interface RestoreResult {
  project: Project;
  version: number;
  /** The auto checkpoint of the pre-restore state (restore is undoable). */
  preRestoreCheckpoint: CheckpointMeta;
}

export class CheckpointError extends Error {
  code: string;
  httpStatus: number;
  constructor(code: string, message: string, httpStatus: number) {
    super(message);
    this.name = "CheckpointError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/**
 * Restore `checkpointId`: auto-checkpoint the current state first, then
 * replace the doc, bump the version, persist, log, broadcast. Throws
 * `CheckpointError` (NOT_FOUND / CHECKPOINT_NOT_FOUND) on missing rows.
 */
export async function restoreCheckpoint(
  projectId: string,
  checkpointId: string,
  source: MutationSource = { kind: "ui" },
): Promise<RestoreResult> {
  await ensureTable();
  const db = getClient();

  const row = await getProject(projectId);
  if (!row) {
    throw new CheckpointError("NOT_FOUND", `Project not found: ${projectId}`, 404);
  }

  const chkRes = await db.execute({
    sql: `SELECT doc, name FROM checkpoints WHERE id = ? AND project_id = ?`,
    args: [checkpointId, projectId],
  });
  const chk = chkRes.rows[0] as { doc: unknown; name: unknown } | undefined;
  if (!chk) {
    throw new CheckpointError(
      "CHECKPOINT_NOT_FOUND",
      `Checkpoint not found: ${checkpointId}`,
      404,
    );
  }

  // 1. Checkpoint the pre-restore state so the restore itself is undoable.
  const preRestoreCheckpoint = await insertCheckpoint(
    projectId,
    "Before restore",
    row.project,
    row.version,
    true,
  );

  // Also feed the in-memory undo stack (Ctrl+Z reverses the restore too).
  pushUndoSnapshot(projectId, row.project);

  // 2. Replace the doc; version ALWAYS bumps (monotonic op counter).
  const snapshot = Project.parse(JSON.parse(String(chk.doc)));
  const nextVersion = row.version + 1;
  const project: Project = { ...snapshot, id: projectId, version: nextVersion };
  await saveProject(project);
  await appendOpLog(projectId, nextVersion, "restoreCheckpoint", {
    checkpointId,
    checkpointName: String(chk.name),
  });

  // 3. Broadcast so every open editor tab swaps to the restored doc live.
  broadcast(projectId, {
    type: "project:update",
    projectId,
    version: nextVersion,
    project,
    source,
    ops: [{ op: "restoreCheckpoint", itemIds: [] }],
  });

  return { project, version: nextVersion, preRestoreCheckpoint };
}

/* -------------------------------- delete ---------------------------------- */

/** Delete one checkpoint. Returns false when it did not exist. */
export async function deleteCheckpoint(
  projectId: string,
  checkpointId: string,
): Promise<boolean> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `DELETE FROM checkpoints WHERE id = ? AND project_id = ?`,
    args: [checkpointId, projectId],
  });
  return res.rowsAffected > 0;
}

/** Remove all checkpoints for a project (project deletion hygiene). */
export async function deleteProjectCheckpoints(
  projectId: string,
): Promise<void> {
  await ensureTable();
  const db = getClient();
  await db.execute({
    sql: `DELETE FROM checkpoints WHERE project_id = ?`,
    args: [projectId],
  });
}

/* -------------------------------- history --------------------------------- */

/**
 * Recent history: op_log entries merged with checkpoint markers, newest first,
 * capped at `limit` (default 100).
 */
export async function getHistory(
  projectId: string,
  limit = HISTORY_LIMIT,
): Promise<HistoryEntry[]> {
  await ensureTable();
  const db = getClient();
  const opsRes = await db.execute({
    sql: `SELECT op, version, created_at FROM op_log
          WHERE project_id = ? ORDER BY id DESC LIMIT ?`,
    args: [projectId, limit],
  });
  const ops: HistoryEntry[] = opsRes.rows.map((r) => ({
    type: "op" as const,
    op: String(r.op),
    version: Number(r.version),
    at: Number(r.created_at),
  }));
  const checkpoints: HistoryEntry[] = (await listCheckpoints(projectId))
    .slice(0, limit)
    .map((c) => ({
      type: "checkpoint" as const,
      id: c.id,
      name: c.name,
      auto: c.auto,
      version: c.version,
      at: c.createdAt,
    }));
  return [...checkpoints, ...ops]
    .sort((a, b) =>
      b.at !== a.at
        ? b.at - a.at
        : b.version !== a.version
          ? b.version - a.version
          : a.type === "checkpoint"
            ? -1
            : 1,
    )
    .slice(0, limit);
}
