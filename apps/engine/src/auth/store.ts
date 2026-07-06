import { nanoid } from "nanoid";
import { getClient } from "../db/client.js";
import {
  hashPassword,
  verifyPassword,
  randomToken,
} from "./crypto.js";

/**
 * Wave H1 — auth persistence: `users`, `sessions`, `invites`.
 *
 * These three tables are created lazily by THIS module (idempotent CREATE TABLE
 * IF NOT EXISTS, mirroring personas/store.ts + services/checkpoints.ts) so the
 * diff stays additive and conflict-free with the core schema in db/client.ts.
 *
 * Sessions are opaque revocable tokens (a row per login); revoking = deleting
 * the row. The cookie carries an HMAC-signed form of the token (see crypto.ts)
 * so forged cookies are rejected before the DB is even touched.
 */

/* --------------------------------- types ---------------------------------- */

export interface User {
  id: string;
  email: string;
  displayName: string;
  createdAt: number;
  /** True once the user has stored an Anthropic key (H2). */
  hasAnthropicKey: boolean;
}

export interface UserRow extends User {
  passwordHash: string;
  anthropicKeyEnc: string | null;
  mcpToken: string;
  settingsJson: string;
}

export interface Invite {
  code: string;
  createdBy: string | null;
  usedBy: string | null;
  usesRemaining: number;
  createdAt: number;
}

/* ------------------------------ table create ------------------------------ */

let tablesReady: Promise<void> | null = null;

export function ensureAuthTables(): Promise<void> {
  if (tablesReady) return tablesReady;
  tablesReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        anthropic_key_enc TEXT,
        mcp_token TEXT NOT NULL,
        settings_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      )`,
    );
    await db.execute(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_mcp_token ON users (mcp_token)`,
    );
    await db.execute(
      `CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id)`,
    );
    await db.execute(
      `CREATE TABLE IF NOT EXISTS invites (
        code TEXT PRIMARY KEY,
        created_by TEXT,
        used_by TEXT,
        uses_remaining INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      )`,
    );
  })();
  tablesReady.catch(() => {
    tablesReady = null;
  });
  return tablesReady;
}

/* --------------------------------- row map -------------------------------- */

function rowToUserRow(row: Record<string, unknown>): UserRow {
  return {
    id: String(row.id),
    email: String(row.email),
    displayName: String(row.display_name ?? ""),
    passwordHash: String(row.password_hash),
    anthropicKeyEnc: row.anthropic_key_enc == null ? null : String(row.anthropic_key_enc),
    mcpToken: String(row.mcp_token),
    settingsJson: String(row.settings_json ?? "{}"),
    createdAt: Number(row.created_at) || 0,
    hasAnthropicKey: row.anthropic_key_enc != null && String(row.anthropic_key_enc) !== "",
  };
}

/** The public (safe) shape — never leaks the password hash or key. */
export function toPublicUser(u: UserRow): User {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    createdAt: u.createdAt,
    hasAnthropicKey: u.hasAnthropicKey,
  };
}

/* ---------------------------------- users --------------------------------- */

export class AuthError extends Error {
  code: string;
  httpStatus: number;
  constructor(code: string, message: string, httpStatus: number) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function getUserById(id: string): Promise<UserRow | null> {
  await ensureAuthTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM users WHERE id = ?`,
    args: [id],
  });
  const row = res.rows[0];
  return row ? rowToUserRow(row as Record<string, unknown>) : null;
}

export async function getUserByEmail(email: string): Promise<UserRow | null> {
  await ensureAuthTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM users WHERE email = ?`,
    args: [normalizeEmail(email)],
  });
  const row = res.rows[0];
  return row ? rowToUserRow(row as Record<string, unknown>) : null;
}

export async function getUserByMcpToken(token: string): Promise<UserRow | null> {
  await ensureAuthTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM users WHERE mcp_token = ?`,
    args: [token],
  });
  const row = res.rows[0];
  return row ? rowToUserRow(row as Record<string, unknown>) : null;
}

/**
 * Create a user directly (no invite check). Used by the invite-gated signup
 * route after it validates the code, and by `scripts/lyra-adduser.mjs`.
 */
export async function createUser(input: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<UserRow> {
  await ensureAuthTables();
  const email = normalizeEmail(input.email);
  if (!email || !email.includes("@")) {
    throw new AuthError("INVALID_ARGS", "A valid email is required.", 400);
  }
  if (!input.password || input.password.length < 8) {
    throw new AuthError("INVALID_ARGS", "Password must be at least 8 characters.", 400);
  }
  const existing = await getUserByEmail(email);
  if (existing) {
    throw new AuthError("EMAIL_TAKEN", "That email is already registered.", 409);
  }
  const db = getClient();
  const user: UserRow = {
    id: `usr_${nanoid(12)}`,
    email,
    displayName: input.displayName?.trim() || email.split("@")[0]!,
    passwordHash: hashPassword(input.password),
    anthropicKeyEnc: null,
    mcpToken: `lmcp_${randomToken(24)}`,
    settingsJson: "{}",
    createdAt: Date.now(),
    hasAnthropicKey: false,
  };
  await db.execute({
    sql: `INSERT INTO users
      (id, email, password_hash, display_name, anthropic_key_enc, mcp_token, settings_json, created_at)
      VALUES (?, ?, ?, ?, NULL, ?, '{}', ?)`,
    args: [
      user.id,
      user.email,
      user.passwordHash,
      user.displayName,
      user.mcpToken,
      user.createdAt,
    ],
  });
  return user;
}

/** Verify email + password → the user row, or throw AuthError. */
export async function authenticate(
  email: string,
  password: string,
): Promise<UserRow> {
  const user = await getUserByEmail(email);
  // Always run a verify to keep timing uniform for unknown vs. wrong-password.
  const ok = user
    ? verifyPassword(password, user.passwordHash)
    : verifyPassword(password, "scrypt$00$00");
  if (!user || !ok) {
    throw new AuthError("INVALID_CREDENTIALS", "Invalid email or password.", 401);
  }
  return user;
}

/**
 * Rotate a user's MCP token: mint a fresh `lmcp_…` token, replacing the old one
 * (which immediately stops resolving via getUserByMcpToken). Returns the new
 * token. Used by POST /api/auth/mcp-token/rotate.
 */
export async function rotateMcpToken(userId: string): Promise<string> {
  await ensureAuthTables();
  const db = getClient();
  const token = `lmcp_${randomToken(24)}`;
  await db.execute({
    sql: `UPDATE users SET mcp_token = ? WHERE id = ?`,
    args: [token, userId],
  });
  return token;
}

/** Store (or clear) a user's encrypted Anthropic key. */
export async function setUserAnthropicKeyEnc(
  userId: string,
  enc: string | null,
): Promise<void> {
  await ensureAuthTables();
  const db = getClient();
  await db.execute({
    sql: `UPDATE users SET anthropic_key_enc = ? WHERE id = ?`,
    args: [enc, userId],
  });
}

/* -------------------------------- sessions -------------------------------- */

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/** Mint a session row for a user, returning the raw (unsigned) token. */
export async function createSession(userId: string): Promise<string> {
  await ensureAuthTables();
  const db = getClient();
  const token = randomToken(32);
  const now = Date.now();
  await db.execute({
    sql: `INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`,
    args: [token, userId, now, now + SESSION_TTL_MS],
  });
  return token;
}

/** Resolve a raw session token → the owning user, or null (expired/revoked). */
export async function getSessionUser(token: string): Promise<UserRow | null> {
  await ensureAuthTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT user_id, expires_at FROM sessions WHERE token = ?`,
    args: [token],
  });
  const row = res.rows[0];
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) {
    await revokeSession(token);
    return null;
  }
  return getUserById(String(row.user_id));
}

/** Revoke (delete) a single session by its raw token. */
export async function revokeSession(token: string): Promise<void> {
  await ensureAuthTables();
  const db = getClient();
  await db.execute({ sql: `DELETE FROM sessions WHERE token = ?`, args: [token] });
}

/* --------------------------------- invites -------------------------------- */

/** Mint an invite code good for `uses` signups. */
export async function createInvite(opts: {
  createdBy?: string | null;
  uses?: number;
  code?: string;
}): Promise<Invite> {
  await ensureAuthTables();
  const db = getClient();
  const invite: Invite = {
    code: opts.code?.trim() || `inv_${nanoid(10)}`,
    createdBy: opts.createdBy ?? null,
    usedBy: null,
    usesRemaining: Math.max(1, Math.floor(opts.uses ?? 1)),
    createdAt: Date.now(),
  };
  await db.execute({
    sql: `INSERT INTO invites (code, created_by, used_by, uses_remaining, created_at)
          VALUES (?, ?, NULL, ?, ?)`,
    args: [invite.code, invite.createdBy, invite.usesRemaining, invite.createdAt],
  });
  return invite;
}

/**
 * Atomically consume one use of an invite code for `userId`. Throws AuthError
 * if the code is unknown or exhausted. Decrements uses_remaining and records
 * the most recent user in `used_by`.
 */
export async function consumeInvite(
  code: string,
  userId: string,
): Promise<void> {
  await ensureAuthTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT uses_remaining FROM invites WHERE code = ?`,
    args: [code.trim()],
  });
  const row = res.rows[0];
  if (!row) {
    throw new AuthError("INVALID_INVITE", "Invalid invite code.", 403);
  }
  if (Number(row.uses_remaining) <= 0) {
    throw new AuthError("INVITE_EXHAUSTED", "This invite code has been used up.", 403);
  }
  // Guarded decrement: only succeeds if a use is still available (defends
  // against a race between the SELECT above and this UPDATE).
  const upd = await db.execute({
    sql: `UPDATE invites SET uses_remaining = uses_remaining - 1, used_by = ?
          WHERE code = ? AND uses_remaining > 0`,
    args: [userId, code.trim()],
  });
  if (upd.rowsAffected === 0) {
    throw new AuthError("INVITE_EXHAUSTED", "This invite code has been used up.", 403);
  }
}
