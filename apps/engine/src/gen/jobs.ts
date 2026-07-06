import { nanoid } from "nanoid";
import { getClient } from "../db/client.js";
import { currentUserId, LOCAL_USER_ID } from "../auth/context.js";
import type { GenerationRecipe } from "./types.js";

/**
 * G1 — GenJob persistence (`gen_jobs`), owner-scoped like farm_runs.
 *
 * A job is one "generate this recipe" request. It moves queued → running →
 * done|error, and on success references the created `result_asset_id`. The
 * table is created lazily here (idempotent CREATE TABLE IF NOT EXISTS) so the
 * diff stays additive and conflict-free with the core schema.
 */

export type GenJobStatus = "queued" | "running" | "done" | "error";

export interface GenJob {
  id: string;
  projectId: string;
  status: GenJobStatus;
  recipe: GenerationRecipe;
  resultAssetId: string | null;
  /** Optional timeline placement time (seconds) when the caller asked to add. */
  addToTimeline: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

let tableReady: Promise<void> | null = null;

function ensureTable(): Promise<void> {
  if (tableReady) return tableReady;
  tableReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS gen_jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        recipe TEXT NOT NULL DEFAULT '{}',
        result_asset_id TEXT,
        add_to_timeline REAL,
        error TEXT,
        owner_id TEXT NOT NULL DEFAULT '${LOCAL_USER_ID}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_gen_jobs_project ON gen_jobs(project_id)`,
    );
  })();
  tableReady.catch(() => {
    tableReady = null;
  });
  return tableReady;
}

function rowToJob(row: Record<string, unknown>): GenJob {
  let recipe: GenerationRecipe;
  try {
    recipe = JSON.parse(String(row.recipe)) as GenerationRecipe;
  } catch {
    recipe = { provider: "", prompt: "", kind: "image", createdAt: 0 };
  }
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    status: (String(row.status) as GenJobStatus) || "queued",
    recipe,
    resultAssetId: row.result_asset_id == null ? null : String(row.result_asset_id),
    addToTimeline: row.add_to_timeline == null ? null : Number(row.add_to_timeline),
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

export interface NewGenJob {
  projectId: string;
  recipe: GenerationRecipe;
  addToTimeline?: number | null;
}

export async function createGenJob(input: NewGenJob): Promise<GenJob> {
  await ensureTable();
  const db = getClient();
  const now = Date.now();
  const job: GenJob = {
    id: `gen_${nanoid(10)}`,
    projectId: input.projectId,
    status: "queued",
    recipe: input.recipe,
    resultAssetId: null,
    addToTimeline: input.addToTimeline ?? null,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  await db.execute({
    sql: `INSERT INTO gen_jobs
      (id, project_id, status, recipe, result_asset_id, add_to_timeline, error, owner_id, created_at, updated_at)
      VALUES (?, ?, 'queued', ?, NULL, ?, NULL, ?, ?, ?)`,
    args: [
      job.id,
      job.projectId,
      JSON.stringify(job.recipe),
      job.addToTimeline,
      currentUserId(),
      now,
      now,
    ],
  });
  return job;
}

export async function getGenJob(id: string): Promise<GenJob | null> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM gen_jobs WHERE id = ? AND owner_id = ?`,
    args: [id, currentUserId()],
  });
  const row = res.rows[0];
  return row ? rowToJob(row as Record<string, unknown>) : null;
}

export async function updateGenJob(
  id: string,
  patch: Partial<Pick<GenJob, "status" | "resultAssetId" | "error">>,
): Promise<void> {
  await ensureTable();
  const db = getClient();
  const current = await getGenJob(id);
  if (!current) return;
  const next = {
    status: patch.status ?? current.status,
    resultAssetId:
      patch.resultAssetId !== undefined ? patch.resultAssetId : current.resultAssetId,
    error: patch.error !== undefined ? patch.error : current.error,
  };
  await db.execute({
    sql: `UPDATE gen_jobs SET status = ?, result_asset_id = ?, error = ?, updated_at = ? WHERE id = ?`,
    args: [next.status, next.resultAssetId, next.error, Date.now(), id],
  });
}
