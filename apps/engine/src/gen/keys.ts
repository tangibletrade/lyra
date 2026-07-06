import { isCloud } from "../auth/context.js";
import { resolveUserGenKeys } from "../auth/user-settings.js";
import { getChatSettings } from "../chat/store.js";
import { getClient } from "../db/client.js";

/**
 * G1 — resolve the effective provider API key for the current user/request.
 *
 *   - openai-image: the chat OpenAI key (per-user in cloud; local layers the
 *     global chat-settings key over the env).
 *   - replicate: per-user encrypted token in cloud; env/global in local.
 */

/** Global (local-mode) Replicate token stored in the generic settings table. */
async function localReplicateToken(): Promise<string | undefined> {
  try {
    const db = getClient();
    const res = await db.execute({
      sql: `SELECT value FROM settings WHERE key = ?`,
      args: ["gen"],
    });
    const row = res.rows[0];
    if (!row) return undefined;
    const parsed = JSON.parse(String(row.value)) as { replicateToken?: string };
    return parsed.replicateToken || undefined;
  } catch {
    return undefined;
  }
}

/** Persist the local-mode Replicate token in the global settings table. */
export async function setLocalReplicateToken(token: string): Promise<void> {
  const db = getClient();
  const value = JSON.stringify({ replicateToken: token.trim() || undefined });
  await db.execute({
    sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: ["gen", value, Date.now()],
  });
}

/** Effective key for a provider id in the current request context. */
export async function resolveProviderKey(
  providerId: string,
): Promise<string | undefined> {
  if (providerId === "openai-image") {
    if (isCloud()) return (await resolveUserGenKeys()).openai;
    const chat = await getChatSettings();
    return chat.openaiApiKey || process.env.OPENAI_API_KEY || undefined;
  }
  if (providerId === "replicate") {
    if (isCloud()) return (await resolveUserGenKeys()).replicate;
    return (
      (await localReplicateToken()) ||
      process.env.REPLICATE_API_TOKEN ||
      undefined
    );
  }
  // Keyless providers (pollinations, test-noise).
  return undefined;
}
