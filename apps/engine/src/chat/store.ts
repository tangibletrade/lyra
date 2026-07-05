import { getClient } from "../db/client.js";

/**
 * Persistence for Wave 7 chat: global settings (bring-your-own-key model
 * config) and per-project chat history. Tables are created in db/client.ts's
 * `initDb`. The API key is stored in plaintext locally — this is a self-hosted,
 * single-user app — but it is masked in every GET response (see settings.ts).
 */

/* ------------------------------- settings --------------------------------- */

export interface ChatSettings {
  /** Preferred backend; unset = auto (anthropic → openai → ollama). */
  provider?: "anthropic" | "openai" | "ollama";
  apiKey?: string;
  model?: string;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  openaiModel?: string;
  ollamaBaseUrl?: string;
  ollamaModel?: string;
}

const SETTINGS_KEY = "chat";

export async function getChatSettings(): Promise<ChatSettings> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT value FROM settings WHERE key = ?`,
    args: [SETTINGS_KEY],
  });
  const row = res.rows[0];
  if (!row) return {};
  try {
    return JSON.parse(String(row.value)) as ChatSettings;
  } catch {
    return {};
  }
}

/** Merge a partial patch onto the stored chat settings. */
export async function updateChatSettings(
  patch: ChatSettings,
): Promise<ChatSettings> {
  const current = await getChatSettings();
  const next: ChatSettings = { ...current };
  // Only overwrite fields explicitly present in the patch; empty string clears.
  for (const k of [
    "provider",
    "apiKey",
    "model",
    "openaiApiKey",
    "openaiBaseUrl",
    "openaiModel",
    "ollamaBaseUrl",
    "ollamaModel",
  ] as const) {
    if (k in patch) {
      const v = patch[k];
      if (v === undefined || v === "") delete next[k];
      else (next as Record<string, string>)[k] = v;
    }
  }
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: [SETTINGS_KEY, JSON.stringify(next), Date.now()],
  });
  return next;
}

/* ------------------------------- chat log --------------------------------- */

export interface ChatMessageRow {
  role: "user" | "assistant";
  /** JSON-serialized content (string or Anthropic content-block array). */
  content: unknown;
  createdAt: number;
}

const HISTORY_LIMIT = 50;

/** Append one message to a project's chat history. */
export async function appendChatMessage(
  projectId: string,
  role: "user" | "assistant",
  content: unknown,
): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO chats (project_id, role, content, created_at) VALUES (?, ?, ?, ?)`,
    args: [projectId, role, JSON.stringify(content), Date.now()],
  });
}

/** Load a project's most recent messages (oldest → newest), capped. */
export async function loadChatHistory(
  projectId: string,
  limit = HISTORY_LIMIT,
): Promise<ChatMessageRow[]> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT role, content, created_at FROM chats
          WHERE project_id = ? ORDER BY id DESC LIMIT ?`,
    args: [projectId, limit],
  });
  const rows = res.rows.map((r) => ({
    role: String(r.role) as "user" | "assistant",
    content: safeParse(String(r.content)),
    createdAt: Number(r.created_at),
  }));
  return rows.reverse();
}

/** Prune a project's history to the newest `limit` messages. */
export async function pruneChatHistory(
  projectId: string,
  limit = HISTORY_LIMIT,
): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `DELETE FROM chats WHERE project_id = ? AND id NOT IN (
            SELECT id FROM chats WHERE project_id = ? ORDER BY id DESC LIMIT ?
          )`,
    args: [projectId, projectId, limit],
  });
}

/** Clear a project's chat history entirely. */
export async function clearChatHistory(projectId: string): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `DELETE FROM chats WHERE project_id = ?`,
    args: [projectId],
  });
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
