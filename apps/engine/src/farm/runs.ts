import { nanoid } from "nanoid";
import { getClient } from "../db/client.js";
import { currentUserId, LOCAL_USER_ID } from "../auth/context.js";

/**
 * Wave 18 — Clip Farm persistence: `farm_runs` + `farm_clips`.
 *
 * A *run* is one "farm this footage" job: a set of source asset ids in a source
 * project, the personas requested, and the params (clips per persona). It moves
 * through statuses as mining + assembly progress. Each finished moment×persona
 * becomes a *clip* row: a REAL Lyra project (project_id) with its score, hook,
 * caption, the export job ids per aspect, and an approval flag.
 *
 * Both tables are created lazily by THIS module (idempotent CREATE TABLE IF NOT
 * EXISTS, mirroring personas/store.ts + services/checkpoints.ts) so the diff
 * stays additive and conflict-free with the core schema in db/client.ts.
 *
 * Deleting a run NEVER deletes the generated projects (they're the payoff) — it
 * only flags the clip rows so the board can hide/label them.
 */

/* --------------------------------- types ---------------------------------- */

export type FarmRunStatus =
  | "queued"
  | "mining"
  | "assembling"
  | "done"
  | "error"
  | "deleted";

export type FarmClipStatus =
  | "assembling"
  | "exporting"
  | "ready"
  | "error"
  | "flagged"; // run deleted — project kept

export interface FarmRunParams {
  clipsPerPersona: number;
  /** Optional temperature bump used when regenerating with variation. */
  variation?: number;
}

export interface FarmRun {
  id: string;
  /** The source (inbox) project the assets live in. */
  sourceProjectId: string;
  sourceAssetIds: string[];
  personas: string[];
  params: FarmRunParams;
  /**
   * The source project's `isReference` asset, if any, resolved once at run
   * start (orchestrator.ts). Never present in `sourceAssetIds` — surfaced here
   * so the board/API can show that a run is reference-matched.
   */
  referenceAssetId: string | null;
  status: FarmRunStatus;
  /** Progress note surfaced on the board (e.g. "Mining 3 moments…"). */
  note: string;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface FarmClipExport {
  aspect: string;
  jobId: string;
}

export interface FarmClip {
  id: string;
  runId: string;
  /** The REAL Lyra project this clip is. */
  projectId: string;
  persona: string;
  personaName: string;
  score: number;
  hook: string;
  caption: string;
  /** Source segment [start,end] in the source asset timeline (seconds). */
  segmentStart: number;
  segmentEnd: number;
  durationSec: number;
  /** Video item id of the main segment (for thumbnails / regen). */
  mainItemId: string | null;
  exports: FarmClipExport[];
  status: FarmClipStatus;
  approved: boolean;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewFarmRun {
  sourceProjectId: string;
  sourceAssetIds: string[];
  personas: string[];
  params: FarmRunParams;
  /** Resolved reference asset id (null when the inbox has no reference video). */
  referenceAssetId?: string | null;
}

export interface NewFarmClip {
  runId: string;
  projectId: string;
  persona: string;
  personaName: string;
  score: number;
  hook: string;
  caption: string;
  segmentStart: number;
  segmentEnd: number;
  durationSec: number;
  mainItemId?: string | null;
  status?: FarmClipStatus;
}

/* ------------------------------ table create ------------------------------ */

let tableReady: Promise<void> | null = null;

function ensureTables(): Promise<void> {
  if (tableReady) return tableReady;
  tableReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS farm_runs (
        id TEXT PRIMARY KEY,
        source_project_id TEXT NOT NULL,
        source_asset_ids TEXT NOT NULL DEFAULT '[]',
        personas TEXT NOT NULL DEFAULT '[]',
        params TEXT NOT NULL DEFAULT '{}',
        reference_asset_id TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        note TEXT NOT NULL DEFAULT '',
        error TEXT,
        owner_id TEXT NOT NULL DEFAULT '${LOCAL_USER_ID}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    // Reference-aware farm (this item): additive column for runs created before
    // the reference video pass shipped.
    try {
      const info = await db.execute(`PRAGMA table_info(farm_runs)`);
      const hasCol = info.rows.some(
        (r) => String((r as Record<string, unknown>).name) === "reference_asset_id",
      );
      if (!hasCol) {
        await db.execute(`ALTER TABLE farm_runs ADD COLUMN reference_asset_id TEXT`);
      }
    } catch {
      // best-effort; a fresh table already has the column
    }
    await db.execute(
      `CREATE TABLE IF NOT EXISTS farm_clips (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        persona TEXT NOT NULL,
        persona_name TEXT NOT NULL DEFAULT '',
        score INTEGER NOT NULL DEFAULT 0,
        hook TEXT NOT NULL DEFAULT '',
        caption TEXT NOT NULL DEFAULT '',
        segment_start REAL NOT NULL DEFAULT 0,
        segment_end REAL NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        main_item_id TEXT,
        exports TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'assembling',
        approved INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_farm_clips_run ON farm_clips(run_id)`,
    );
  })();
  tableReady.catch(() => {
    tableReady = null;
  });
  return tableReady;
}

/* --------------------------------- row map -------------------------------- */

function parseJson<T>(v: unknown, fallback: T): T {
  try {
    const parsed = JSON.parse(String(v));
    return parsed == null ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

function rowToRun(row: Record<string, unknown>): FarmRun {
  return {
    id: String(row.id),
    sourceProjectId: String(row.source_project_id),
    sourceAssetIds: parseJson<string[]>(row.source_asset_ids, []),
    personas: parseJson<string[]>(row.personas, []),
    params: parseJson<FarmRunParams>(row.params, { clipsPerPersona: 1 }),
    referenceAssetId: row.reference_asset_id == null ? null : String(row.reference_asset_id),
    status: (String(row.status) as FarmRunStatus) || "queued",
    note: String(row.note ?? ""),
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function rowToClip(row: Record<string, unknown>): FarmClip {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    projectId: String(row.project_id),
    persona: String(row.persona),
    personaName: String(row.persona_name ?? ""),
    score: Number(row.score) || 0,
    hook: String(row.hook ?? ""),
    caption: String(row.caption ?? ""),
    segmentStart: Number(row.segment_start) || 0,
    segmentEnd: Number(row.segment_end) || 0,
    durationSec: Number(row.duration_sec) || 0,
    mainItemId: row.main_item_id == null ? null : String(row.main_item_id),
    exports: parseJson<FarmClipExport[]>(row.exports, []),
    status: (String(row.status) as FarmClipStatus) || "assembling",
    approved: Number(row.approved) === 1,
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

/* ---------------------------------- runs ---------------------------------- */

export async function createRun(input: NewFarmRun): Promise<FarmRun> {
  await ensureTables();
  const db = getClient();
  const now = Date.now();
  const run: FarmRun = {
    id: `farm_${nanoid(10)}`,
    sourceProjectId: input.sourceProjectId,
    sourceAssetIds: input.sourceAssetIds,
    personas: input.personas,
    params: input.params,
    referenceAssetId: input.referenceAssetId ?? null,
    status: "queued",
    note: "",
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  await db.execute({
    sql: `INSERT INTO farm_runs
      (id, source_project_id, source_asset_ids, personas, params, reference_asset_id, status, note, error, owner_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, ?)`,
    args: [
      run.id,
      run.sourceProjectId,
      JSON.stringify(run.sourceAssetIds),
      JSON.stringify(run.personas),
      JSON.stringify(run.params),
      run.referenceAssetId,
      run.status,
      currentUserId(),
      now,
      now,
    ],
  });
  return run;
}

export async function getRun(id: string): Promise<FarmRun | null> {
  await ensureTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM farm_runs WHERE id = ? AND owner_id = ?`,
    args: [id, currentUserId()],
  });
  const row = res.rows[0];
  return row ? rowToRun(row as Record<string, unknown>) : null;
}

export async function listRuns(): Promise<FarmRun[]> {
  await ensureTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM farm_runs WHERE owner_id = ? ORDER BY created_at DESC`,
    args: [currentUserId()],
  });
  return res.rows.map((r) => rowToRun(r as Record<string, unknown>));
}

export async function updateRun(
  id: string,
  patch: Partial<Pick<FarmRun, "status" | "note" | "error">>,
): Promise<void> {
  await ensureTables();
  const db = getClient();
  const current = await getRun(id);
  if (!current) return;
  const next = {
    status: patch.status ?? current.status,
    note: patch.note ?? current.note,
    error: patch.error !== undefined ? patch.error : current.error,
  };
  await db.execute({
    sql: `UPDATE farm_runs SET status = ?, note = ?, error = ?, updated_at = ? WHERE id = ?`,
    args: [next.status, next.note, next.error, Date.now(), id],
  });
}

/** Flag a run deleted and flag its clips (projects are kept). */
export async function deleteRun(id: string): Promise<boolean> {
  await ensureTables();
  const run = await getRun(id);
  if (!run) return false;
  const db = getClient();
  const now = Date.now();
  await db.execute({
    sql: `UPDATE farm_runs SET status = 'deleted', updated_at = ? WHERE id = ?`,
    args: [now, id],
  });
  await db.execute({
    sql: `UPDATE farm_clips SET status = 'flagged', updated_at = ? WHERE run_id = ? AND status != 'error'`,
    args: [now, id],
  });
  return true;
}

/* --------------------------------- clips ---------------------------------- */

export async function createClip(input: NewFarmClip): Promise<FarmClip> {
  await ensureTables();
  const db = getClient();
  const now = Date.now();
  const clip: FarmClip = {
    id: `clip_${nanoid(10)}`,
    runId: input.runId,
    projectId: input.projectId,
    persona: input.persona,
    personaName: input.personaName,
    score: Math.round(input.score),
    hook: input.hook,
    caption: input.caption,
    segmentStart: input.segmentStart,
    segmentEnd: input.segmentEnd,
    durationSec: input.durationSec,
    mainItemId: input.mainItemId ?? null,
    exports: [],
    status: input.status ?? "assembling",
    approved: false,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  await db.execute({
    sql: `INSERT INTO farm_clips
      (id, run_id, project_id, persona, persona_name, score, hook, caption,
       segment_start, segment_end, duration_sec, main_item_id, exports, status,
       approved, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 0, NULL, ?, ?)`,
    args: [
      clip.id,
      clip.runId,
      clip.projectId,
      clip.persona,
      clip.personaName,
      clip.score,
      clip.hook,
      clip.caption,
      clip.segmentStart,
      clip.segmentEnd,
      clip.durationSec,
      clip.mainItemId,
      clip.status,
      now,
      now,
    ],
  });
  return clip;
}

// Clips are scoped through their owning run (H1): a clip is visible only if the
// caller owns the run it belongs to.
const CLIP_OWNED = `EXISTS (SELECT 1 FROM farm_runs r WHERE r.id = farm_clips.run_id AND r.owner_id = ?)`;

export async function getClip(id: string): Promise<FarmClip | null> {
  await ensureTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM farm_clips WHERE id = ? AND ${CLIP_OWNED}`,
    args: [id, currentUserId()],
  });
  const row = res.rows[0];
  return row ? rowToClip(row as Record<string, unknown>) : null;
}

export async function listClips(runId?: string): Promise<FarmClip[]> {
  await ensureTables();
  const db = getClient();
  const res = runId
    ? await db.execute({
        sql: `SELECT * FROM farm_clips WHERE run_id = ? AND ${CLIP_OWNED} ORDER BY score DESC, created_at ASC`,
        args: [runId, currentUserId()],
      })
    : await db.execute({
        sql: `SELECT * FROM farm_clips WHERE ${CLIP_OWNED} ORDER BY created_at DESC`,
        args: [currentUserId()],
      });
  return res.rows.map((r) => rowToClip(r as Record<string, unknown>));
}

export async function updateClip(
  id: string,
  patch: Partial<
    Pick<
      FarmClip,
      "caption" | "hook" | "status" | "approved" | "error" | "exports" | "projectId" | "mainItemId" | "score"
    >
  >,
): Promise<FarmClip | null> {
  await ensureTables();
  const current = await getClip(id);
  if (!current) return null;
  const next: FarmClip = {
    ...current,
    caption: patch.caption ?? current.caption,
    hook: patch.hook ?? current.hook,
    status: patch.status ?? current.status,
    approved: patch.approved !== undefined ? patch.approved : current.approved,
    error: patch.error !== undefined ? patch.error : current.error,
    exports: patch.exports ?? current.exports,
    projectId: patch.projectId ?? current.projectId,
    mainItemId: patch.mainItemId !== undefined ? patch.mainItemId : current.mainItemId,
    score: patch.score !== undefined ? Math.round(patch.score) : current.score,
    updatedAt: Date.now(),
  };
  const db = getClient();
  await db.execute({
    sql: `UPDATE farm_clips SET caption = ?, hook = ?, status = ?, approved = ?,
      error = ?, exports = ?, project_id = ?, main_item_id = ?, score = ?, updated_at = ?
      WHERE id = ?`,
    args: [
      next.caption,
      next.hook,
      next.status,
      next.approved ? 1 : 0,
      next.error,
      JSON.stringify(next.exports),
      next.projectId,
      next.mainItemId,
      next.score,
      next.updatedAt,
      id,
    ],
  });
  return next;
}
