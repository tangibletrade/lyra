import { getClient } from "../db/client.js";
import { getChatSettings } from "../chat/store.js";
import { isCloud } from "../auth/context.js";
import {
  getUserSettingsBlob,
  patchUserSettingsBlob,
  resolveUserAnthropicKey,
} from "../auth/user-settings.js";

/**
 * Trend-scout settings.
 *
 * In LOCAL mode these persist under a dedicated `settings` key ("trendScout")
 * in the global key/value table (created in db/client.ts initDb).
 *
 * In CLOUD mode (Wave H2) they are PER-USER: stored on the user row's
 * `settings_json.scout`, and the key used to run the scout is the current
 * user's resolved Anthropic key (per-user → shared env if LYRA_SHARED_AI=1).
 *
 * `enabled` defaults to true ONLY when an Anthropic API key is available — see
 * `isScoutEnabled`. `intervalDays` defaults to 7.
 */

export interface TrendScoutSettings {
  enabled?: boolean;
  intervalDays?: number;
  lastRun?: number;
}

const KEY = "trendScout";
export const DEFAULT_INTERVAL_DAYS = 7;

export async function getScoutSettings(): Promise<TrendScoutSettings> {
  if (isCloud()) {
    const blob = await getUserSettingsBlob();
    return { ...blob.scout };
  }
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
  if (isCloud()) {
    await patchUserSettingsBlob({ scout: next });
    return next;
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

/** Whether an Anthropic key is available for the scout. */
export async function hasApiKey(): Promise<boolean> {
  return Boolean(await resolveApiKey());
}

/**
 * Resolve the Anthropic key the scout should use.
 *   - Cloud ON: the current user's resolved key (per-user → shared env if
 *     LYRA_SHARED_AI=1).
 *   - Cloud OFF: global chat settings key → ANTHROPIC_API_KEY env.
 */
export async function resolveApiKey(): Promise<string | undefined> {
  if (isCloud()) return resolveUserAnthropicKey();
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
