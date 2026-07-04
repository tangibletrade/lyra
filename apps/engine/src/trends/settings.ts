import { getClient } from "../db/client.js";
import { getChatSettings } from "../chat/store.js";

/**
 * Trend-scout settings, persisted under their own `settings` key ("trendScout")
 * so this diff never collides with chat/store.ts. Reuses the existing `settings`
 * key/value table (created in db/client.ts initDb).
 *
 * `enabled` defaults to true ONLY when an Anthropic API key is available (env or
 * chat settings) — see `isScoutEnabled`. `intervalDays` defaults to 7.
 */

export interface TrendScoutSettings {
  enabled?: boolean;
  intervalDays?: number;
  lastRun?: number;
}

const KEY = "trendScout";
export const DEFAULT_INTERVAL_DAYS = 7;

export async function getScoutSettings(): Promise<TrendScoutSettings> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT value FROM settings WHERE key = ?`,
    args: [KEY],
  });
  const row = res.rows[0];
  if (!row) return {};
  try {
    return JSON.parse(String(row.value)) as TrendScoutSettings;
  } catch {
    return {};
  }
}

export async function updateScoutSettings(
  patch: TrendScoutSettings,
): Promise<TrendScoutSettings> {
  const current = await getScoutSettings();
  const next: TrendScoutSettings = { ...current };
  if ("enabled" in patch) next.enabled = patch.enabled;
  if ("intervalDays" in patch && typeof patch.intervalDays === "number") {
    next.intervalDays = Math.max(1, Math.round(patch.intervalDays));
  }
  if ("lastRun" in patch && typeof patch.lastRun === "number") {
    next.lastRun = patch.lastRun;
  }
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: [KEY, JSON.stringify(next), Date.now()],
  });
  return next;
}

/** Mark a scout run as just completed (stamps lastRun = now). */
export async function markScoutRun(at = Date.now()): Promise<void> {
  await updateScoutSettings({ lastRun: at });
}

/** Whether an Anthropic key is available (chat settings → env). */
export async function hasApiKey(): Promise<boolean> {
  if (process.env.ANTHROPIC_API_KEY) return true;
  const chat = await getChatSettings();
  return Boolean(chat.apiKey);
}

/** Resolve the Anthropic key the scout should use (settings → env). */
export async function resolveApiKey(): Promise<string | undefined> {
  const chat = await getChatSettings();
  return chat.apiKey || process.env.ANTHROPIC_API_KEY || undefined;
}

/**
 * Effective enabled state: explicit setting wins; otherwise default true only if
 * a key is configured. When no key exists, the scout is never enabled.
 */
export async function isScoutEnabled(): Promise<boolean> {
  const s = await getScoutSettings();
  const keyed = await hasApiKey();
  if (s.enabled === false) return false;
  if (s.enabled === true) return keyed; // still needs a key to actually run
  return keyed; // default: on iff keyed
}

export function intervalMs(s: TrendScoutSettings): number {
  const days = s.intervalDays && s.intervalDays > 0 ? s.intervalDays : DEFAULT_INTERVAL_DAYS;
  return days * 24 * 60 * 60 * 1000;
}
