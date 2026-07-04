import { nanoid } from "nanoid";
import { getClient } from "../db/client.js";

/**
 * Persistence for Wave 9 trending presets ("viral format scout").
 *
 * The `community_presets` table is created lazily by THIS module (idempotent,
 * mirroring services/checkpoints.ts) so the diff stays additive and
 * conflict-free with concurrent schema work in db/client.ts. Every stored row
 * is a dynamic-MG preset (TSX `code` + JSON `default_props`) that already passed
 * compile + render validation in the scout pipeline.
 */

/* ------------------------------ table create ------------------------------ */

let tableReady: Promise<void> | null = null;

function ensureTable(): Promise<void> {
  if (tableReady) return tableReady;
  tableReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS community_presets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'trending',
        description TEXT NOT NULL DEFAULT '',
        source_note TEXT NOT NULL DEFAULT '',
        code TEXT NOT NULL,
        default_props TEXT NOT NULL DEFAULT '{}',
        duration_hint REAL NOT NULL DEFAULT 5,
        preview_frame INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL
      )`,
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_community_presets_status
       ON community_presets (status, created_at DESC)`,
    );
  })();
  tableReady.catch(() => {
    tableReady = null;
  });
  return tableReady;
}

/* --------------------------------- types ---------------------------------- */

export interface CommunityPreset {
  id: string;
  name: string;
  title: string;
  category: string;
  description: string;
  sourceNote: string;
  code: string;
  defaultProps: Record<string, unknown>;
  durationHint: number;
  previewFrame: number;
  status: "active" | "archived";
  createdAt: number;
}

/** The fields the scout supplies for a new preset (id/status/createdAt derived). */
export interface NewCommunityPreset {
  name: string;
  title: string;
  description: string;
  sourceNote: string;
  code: string;
  defaultProps: Record<string, unknown>;
  durationHint: number;
  previewFrame: number;
}

function rowToPreset(row: Record<string, unknown>): CommunityPreset {
  let props: Record<string, unknown> = {};
  try {
    props = JSON.parse(String(row.default_props)) as Record<string, unknown>;
  } catch {
    props = {};
  }
  return {
    id: String(row.id),
    name: String(row.name),
    title: String(row.title),
    category: String(row.category),
    description: String(row.description ?? ""),
    sourceNote: String(row.source_note ?? ""),
    code: String(row.code),
    defaultProps: props,
    durationHint: Number(row.duration_hint) || 5,
    previewFrame: Math.max(0, Math.round(Number(row.preview_frame) || 0)),
    status: String(row.status) === "archived" ? "archived" : "active",
    createdAt: Number(row.created_at),
  };
}

/* ---------------------------------- list ---------------------------------- */

/** Active community presets, newest first (includes `code`). */
export async function listActivePresets(): Promise<CommunityPreset[]> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM community_presets WHERE status = 'active'
          ORDER BY created_at DESC, id DESC`,
    args: [],
  });
  return res.rows.map((r) => rowToPreset(r as Record<string, unknown>));
}

/** All presets (any status), newest first. */
export async function listAllPresets(): Promise<CommunityPreset[]> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM community_presets ORDER BY created_at DESC, id DESC`,
    args: [],
  });
  return res.rows.map((r) => rowToPreset(r as Record<string, unknown>));
}

export async function getPreset(id: string): Promise<CommunityPreset | null> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM community_presets WHERE id = ?`,
    args: [id],
  });
  const row = res.rows[0];
  return row ? rowToPreset(row as Record<string, unknown>) : null;
}

/* -------------------------------- insert ---------------------------------- */

export async function insertPreset(
  p: NewCommunityPreset,
): Promise<CommunityPreset> {
  await ensureTable();
  const db = getClient();
  const preset: CommunityPreset = {
    id: `tp_${nanoid(10)}`,
    name: p.name,
    title: p.title,
    category: "trending",
    description: p.description,
    sourceNote: p.sourceNote,
    code: p.code,
    defaultProps: p.defaultProps ?? {},
    durationHint: p.durationHint,
    previewFrame: p.previewFrame,
    status: "active",
    createdAt: Date.now(),
  };
  await db.execute({
    sql: `INSERT INTO community_presets
      (id, name, title, category, description, source_note, code,
       default_props, duration_hint, preview_frame, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      preset.id,
      preset.name,
      preset.title,
      preset.category,
      preset.description,
      preset.sourceNote,
      preset.code,
      JSON.stringify(preset.defaultProps),
      preset.durationHint,
      preset.previewFrame,
      preset.status,
      preset.createdAt,
    ],
  });
  return preset;
}

/* ------------------------------ status ops -------------------------------- */

/** Flip a preset to archived. Returns false when the row does not exist. */
export async function archivePreset(id: string): Promise<boolean> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `UPDATE community_presets SET status = 'archived' WHERE id = ? AND status != 'archived'`,
    args: [id],
  });
  return res.rowsAffected > 0;
}

/** Hard-delete a preset row. Returns false when it did not exist. */
export async function deletePreset(id: string): Promise<boolean> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `DELETE FROM community_presets WHERE id = ?`,
    args: [id],
  });
  return res.rowsAffected > 0;
}

/**
 * Archive active presets whose created_at is older than `maxAgeMs` (60 days per
 * spec). Returns the number archived.
 */
export async function archiveOlderThan(maxAgeMs: number): Promise<number> {
  await ensureTable();
  const db = getClient();
  const cutoff = Date.now() - maxAgeMs;
  const res = await db.execute({
    sql: `UPDATE community_presets SET status = 'archived'
          WHERE status = 'active' AND created_at < ?`,
    args: [cutoff],
  });
  return res.rowsAffected;
}

/**
 * Cap the number of ACTIVE presets to `max` (24 per spec) by archiving the
 * oldest surplus. Returns the number archived.
 */
export async function capActive(max: number): Promise<number> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `UPDATE community_presets SET status = 'archived'
          WHERE id IN (
            SELECT id FROM community_presets WHERE status = 'active'
            ORDER BY created_at DESC, id DESC
            LIMIT -1 OFFSET ?
          )`,
    args: [max],
  });
  return res.rowsAffected;
}
