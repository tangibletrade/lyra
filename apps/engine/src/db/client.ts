import { createClient, type Client } from "@libsql/client";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR } from "../paths.js";

/**
 * libsql client for the engine's single SQLite database (`data/lyra.db`).
 * The engine is the only writer. WAL mode is enabled at boot for concurrent
 * reads during long-running media/render work.
 */

let _client: Client | null = null;

export function getClient(): Client {
  if (_client) return _client;
  mkdirSync(DATA_DIR, { recursive: true });
  const dbPath = resolve(DATA_DIR, "lyra.db");
  // libsql wants a file: URL. Normalize Windows backslashes to forward slashes.
  const url = `file:${dbPath.replace(/\\/g, "/")}`;
  _client = createClient({ url });
  return _client;
}

/** Create tables (CONTRACT.md schema) + enable WAL. Idempotent. */
export async function initDb(): Promise<void> {
  const db = getClient();
  await db.execute("PRAGMA journal_mode=WAL;");
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        doc TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS assets (
        id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        filename TEXT NOT NULL,
        status TEXT NOT NULL,
        meta TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, id)
      )`,
      `CREATE TABLE IF NOT EXISTS op_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        op TEXT NOT NULL,
        args TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS exports (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        progress REAL NOT NULL DEFAULT 0,
        output_path TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        report TEXT
      )`,
      // Wave 7 (Agent E): global key/value settings (chat API key, model…).
      `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      // Wave 7 (Agent E): per-project chat history (user/assistant turns).
      `CREATE TABLE IF NOT EXISTS chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      // Durable record of queued/running AI analysis. The in-memory aiQueue
      // holds closures, so before this table every engine restart (which `tsx
      // watch` does on any file save) silently dropped the whole backlog —
      // assets were left un-analyzed with no error and nothing to retry them.
      // Rows are inserted on enqueue and deleted on completion; whatever
      // survives a restart is re-queued at boot (see ai/analyze.ts).
      // UNIQUE(project_id, asset_id) makes enqueueing idempotent — analysis is
      // a full re-run, so a second request for an already-scheduled asset is a
      // no-op rather than duplicated work.
      `CREATE TABLE IF NOT EXISTS ai_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        owner_id TEXT,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (project_id, asset_id)
      )`,
    ],
    "write",
  );
}
