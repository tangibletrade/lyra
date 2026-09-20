import { getClient } from "../db/client.js";
import { dataKeyFingerprint } from "./crypto.js";
import { isCloud } from "./context.js";

/**
 * Detect a rotated DATA_KEY at boot.
 *
 * Every per-user secret (the Anthropic key, stock keys) is AES-GCM encrypted
 * with DATA_KEY. If the operator regenerates it (DEPLOY.md's secret-filling
 * sed used to do exactly that on every run, and a fresh .env on a new box does
 * too), nothing used to say so: the rows still held ciphertext, the settings
 * screen still said "Stored key", and every chat call failed with
 * NOT_CONFIGURED. Users "saved the key a million times" and it kept dying
 * with the next rotation.
 *
 * This stores a fingerprint of the key in the settings table and, when the
 * fingerprint on disk does not match the key the process booted with, logs
 * one loud line naming how many users are affected and records the rotation
 * time so the settings screen can explain the situation instead of showing a
 * key that cannot be read.
 */

const FINGERPRINT_KEY = "data_key_fingerprint";
const ROTATED_AT_KEY = "data_key_rotated_at";

export interface DataKeyCheck {
  rotated: boolean;
  affectedUsers: number;
  rotatedAt?: number;
}

let lastCheck: DataKeyCheck = { rotated: false, affectedUsers: 0 };

async function readSetting(key: string): Promise<string | undefined> {
  const db = getClient();
  const res = await db.execute({ sql: `SELECT value FROM settings WHERE key = ?`, args: [key] });
  const row = res.rows[0];
  return row ? String(row.value) : undefined;
}

async function writeSetting(key: string, value: string): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: [key, value, Date.now()],
  });
}

/** Users whose stored Anthropic key would have been encrypted under the old key. */
async function countUsersWithStoredKeys(): Promise<number> {
  const db = getClient();
  try {
    const res = await db.execute(
      `SELECT COUNT(*) AS n FROM users WHERE anthropic_key_enc IS NOT NULL AND anthropic_key_enc != ''`,
    );
    return Number((res.rows[0] as Record<string, unknown> | undefined)?.n ?? 0);
  } catch {
    return 0; // users table not created yet (local mode before any auth)
  }
}

/**
 * Compare the booted DATA_KEY against the fingerprint stored last boot. Call
 * once after initDb + ensureAuthTables. Never throws; a storage failure just
 * skips the check.
 */
export async function checkDataKeyRotation(): Promise<DataKeyCheck> {
  try {
    const current = dataKeyFingerprint();
    const stored = await readSetting(FINGERPRINT_KEY);
    if (stored === undefined) {
      await writeSetting(FINGERPRINT_KEY, current);
      const rotatedAtRaw = await readSetting(ROTATED_AT_KEY);
      lastCheck = { rotated: false, affectedUsers: 0, rotatedAt: rotatedAtRaw ? Number(rotatedAtRaw) : undefined };
      return lastCheck;
    }
    if (stored === current) {
      const rotatedAtRaw = await readSetting(ROTATED_AT_KEY);
      lastCheck = { rotated: false, affectedUsers: 0, rotatedAt: rotatedAtRaw ? Number(rotatedAtRaw) : undefined };
      return lastCheck;
    }
    const affected = await countUsersWithStoredKeys();
    const rotatedAt = Date.now();
    await writeSetting(FINGERPRINT_KEY, current);
    await writeSetting(ROTATED_AT_KEY, String(rotatedAt));
    lastCheck = { rotated: true, affectedUsers: affected, rotatedAt };
    // eslint-disable-next-line no-console
    console.error(
      `[lyra-auth] DATA_KEY changed since the last boot. ${affected} user(s) have a stored API key that can no longer be decrypted; ` +
        `they must paste it again in Chat settings${isCloud() ? "" : " (or set ANTHROPIC_API_KEY in the environment)"}. ` +
        `To avoid this, never regenerate DATA_KEY in .env once users have saved keys.`,
    );
    return lastCheck;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[lyra-auth] DATA_KEY rotation check skipped:", err instanceof Error ? err.message : err);
    return lastCheck;
  }
}

/** The result of the boot-time check, for status endpoints. */
export function dataKeyStatus(): DataKeyCheck {
  return lastCheck;
}
