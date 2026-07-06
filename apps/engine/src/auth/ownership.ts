import { getClient } from "../db/client.js";
import { LOCAL_USER_ID } from "./context.js";

/**
 * Wave H1 — additive ownership migration.
 *
 * Adds `owner_id TEXT NOT NULL DEFAULT 'local'` to the tables that hold
 * per-user resources, guarded so it is idempotent at boot: we read each table's
 * columns via `PRAGMA table_info` and only `ALTER TABLE ... ADD COLUMN` when the
 * column is absent. Existing rows (from a pre-H single-user db) default to
 * `"local"`, which is exactly the implicit owner used when cloud mode is off —
 * so an existing self-host db keeps working unchanged.
 *
 * Some of these tables are created lazily by their own modules (personas,
 * user_templates, farm_runs, shares) which may not have run yet at boot; the
 * ALTER is a best-effort no-op when the table doesn't exist yet, and those
 * modules also declare the column, so ownership lands whichever way the table
 * first appears. `ensureOwnerColumns` is safe to call repeatedly.
 */

const OWNED_TABLES = [
  "projects",
  "user_templates",
  "personas",
  "farm_runs",
  "shares",
  "settings",
  "chats",
] as const;

async function tableExists(name: string): Promise<boolean> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`,
    args: [name],
  });
  return res.rows.length > 0;
}

async function hasColumn(table: string, column: string): Promise<boolean> {
  const db = getClient();
  const res = await db.execute(`PRAGMA table_info(${table})`);
  return res.rows.some((r) => String((r as Record<string, unknown>).name) === column);
}

/**
 * Add `owner_id` to any owned table that exists and lacks it. Idempotent.
 * Call at boot AFTER `initDb`, and again after lazy-table modules initialize is
 * unnecessary — those modules add the column themselves — but harmless.
 */
export async function ensureOwnerColumns(): Promise<void> {
  const db = getClient();
  for (const table of OWNED_TABLES) {
    if (!(await tableExists(table))) continue;
    if (await hasColumn(table, "owner_id")) continue;
    try {
      await db.execute(
        `ALTER TABLE ${table} ADD COLUMN owner_id TEXT NOT NULL DEFAULT '${LOCAL_USER_ID}'`,
      );
    } catch {
      // Column may have been added concurrently by the table's own module —
      // re-check and swallow if it's now present.
      if (!(await hasColumn(table, "owner_id"))) throw new Error(`Failed to add owner_id to ${table}`);
    }
  }
}
