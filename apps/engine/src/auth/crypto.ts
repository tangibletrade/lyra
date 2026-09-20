import {
  scryptSync,
  randomBytes,
  timingSafeEqual,
  createHmac,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";

/**
 * Wave H1 — cryptographic primitives, all from `node:crypto` (NO new deps —
 * bcrypt / jsonwebtoken are explicitly disallowed).
 *
 *   - Password hashing: scrypt with a per-password random salt.
 *   - Session/MCP tokens: opaque random bytes; we ALSO sign the session cookie
 *     value with HMAC-SHA256 so a tampered/forged cookie is rejected before we
 *     even hit the DB (the sessions table remains the revocation source).
 *   - At-rest secret encryption: AES-256-GCM keyed by `DATA_KEY` (used by H2 to
 *     store each user's Anthropic key; the helper lands now).
 */

/* ------------------------------ passwords -------------------------------- */

const SCRYPT_KEYLEN = 64;

/** Hash a password → `scrypt$<saltHex>$<hashHex>` (self-describing). */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

/** Verify a password against a stored `scrypt$salt$hash` string (constant-time). */
export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1]!, "hex");
  const expected = Buffer.from(parts[2]!, "hex");
  let actual: Buffer;
  try {
    actual = scryptSync(password, salt, expected.length);
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/* -------------------------------- tokens --------------------------------- */

/** A URL-safe opaque token (32 random bytes → base64url). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/* --------------------------- signed session cookie ------------------------ */

function sessionSecret(): string {
  // A stable per-deploy secret. Falls back to a fixed dev value when unset so
  // local runs work; production sets SESSION_SECRET in the environment.
  return process.env.SESSION_SECRET || "lyra-dev-session-secret";
}

/**
 * Wrap a raw session token as a signed cookie value `<token>.<sigB64url>`.
 * The signature is HMAC-SHA256 over the token, so a forged token (not minted by
 * us) fails `verifySessionCookie` without a DB round-trip.
 */
export function signSessionCookie(token: string): string {
  const sig = createHmac("sha256", sessionSecret()).update(token).digest("base64url");
  return `${token}.${sig}`;
}

/** Verify + unwrap a signed cookie value → the raw token, or null if bad. */
export function verifySessionCookie(value: string): string | null {
  const dot = value.lastIndexOf(".");
  if (dot <= 0) return null;
  const token = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  const expected = createHmac("sha256", sessionSecret())
    .update(token)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return null;
  if (!timingSafeEqual(a, b)) return null;
  return token;
}

/* -------------------------- at-rest encryption --------------------------- */

/**
 * Derive a 32-byte AES key from `DATA_KEY`. A missing DATA_KEY falls back to a
 * fixed dev key so local runs never crash — production sets DATA_KEY.
 */
function dataKey(): Buffer {
  const raw = process.env.DATA_KEY || "lyra-dev-data-key";
  // Stretch/normalize to exactly 32 bytes via scrypt over a fixed salt.
  return scryptSync(raw, "lyra-data-key-salt", 32);
}

/**
 * Fail fast at boot (H2): in CLOUD mode a real `DATA_KEY` is REQUIRED — every
 * per-user secret (Anthropic + stock keys) is encrypted at rest with it, and
 * the dev fallback would silently make those secrets portable/forgeable across
 * deploys. Throws a clear error when `LYRA_CLOUD=1` and `DATA_KEY` is unset.
 * A no-op in local mode (the dev fallback is fine for a single-user box).
 */
export function assertDataKeyForCloud(): void {
  if (process.env.LYRA_CLOUD !== "1") return;
  const raw = process.env.DATA_KEY;
  if (!raw || raw.trim() === "") {
    throw new Error(
      "DATA_KEY is required when LYRA_CLOUD=1: per-user secrets are encrypted at rest with it. " +
        "Set a strong random DATA_KEY (e.g. `openssl rand -hex 32`) in the environment and restart.",
    );
  }
}

/**
 * AES-256-GCM encrypt a UTF-8 string → `<ivHex>:<tagHex>:<cipherHex>`. Used for
 * at-rest per-user secrets (e.g. the Anthropic key in H2).
 */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dataKey(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

/**
 * A short, stable fingerprint of the CURRENT DATA_KEY (HMAC over a constant,
 * so the key itself is never derivable from it). Stored at boot and compared
 * on the next boot: a change means every secret encrypted before it can no
 * longer be read (see auth/data-key-guard.ts).
 */
export function dataKeyFingerprint(): string {
  return createHmac("sha256", dataKey()).update("lyra-data-key-fingerprint").digest("hex").slice(0, 16);
}

/** Decrypt a value produced by `encryptSecret`. Returns null on any failure. */
export function decryptSecret(payload: string): string | null {
  const parts = payload.split(":");
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0]!, "hex");
    const tag = Buffer.from(parts[1]!, "hex");
    const enc = Buffer.from(parts[2]!, "hex");
    const decipher = createDecipheriv("aes-256-gcm", dataKey(), iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
    return dec.toString("utf8");
  } catch {
    return null;
  }
}
