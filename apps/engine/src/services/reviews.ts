import { nanoid } from "nanoid";
import { getClient } from "../db/client.js";
import { getProject, getExport } from "../db/repo.js";
import { enqueueExport, getExportJob } from "../render/index.js";
import { currentUserId, LOCAL_USER_ID } from "../auth/context.js";

/**
 * Wave 13V — Review links (Frame.io-style share + timestamped comments).
 *
 * Two tables are created lazily by THIS module (idempotent, mirroring
 * trends/store.ts + services/checkpoints.ts) so the diff stays additive and
 * conflict-free with concurrent schema work in db/client.ts:
 *
 *   shares   — a public token (`rev_<nanoid>`) that exposes ONE project's
 *              rendered MP4 for review. The token IS the secret (no auth).
 *              Optional expiry; `allow_comments` gate. Each share pins the
 *              project `version` it was created at and the export job that
 *              renders that version, so a "fresh" export can be reused.
 *   comments — timestamped feedback tied to a share (author_name, t_seconds,
 *              body, resolved). Anyone holding the link can add/resolve.
 *
 * The review player reuses the existing export pipeline (render/queue.ts):
 * creating a share triggers an export when no fresh one exists for the current
 * project version; the share row stores that exportJobId and the public GET
 * surfaces its status/outputUrl until ready.
 */

/* ------------------------------ table create ------------------------------ */

let tablesReady: Promise<void> | null = null;

function ensureTables(): Promise<void> {
  if (tablesReady) return tablesReady;
  tablesReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS shares (
        token TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_version INTEGER NOT NULL DEFAULT 0,
        export_job_id TEXT,
        allow_comments INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        owner_id TEXT NOT NULL DEFAULT '${LOCAL_USER_ID}',
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      )`,
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_shares_project
       ON shares (project_id, status, created_at DESC)`,
    );
    await db.execute(
      `CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        share_token TEXT NOT NULL,
        author_name TEXT NOT NULL DEFAULT '',
        t_seconds REAL NOT NULL DEFAULT 0,
        body TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )`,
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_comments_token
       ON comments (share_token, created_at ASC)`,
    );
  })();
  tablesReady.catch(() => {
    tablesReady = null;
  });
  return tablesReady;
}

/* --------------------------------- types ---------------------------------- */

export interface ShareRow {
  token: string;
  projectId: string;
  projectVersion: number;
  exportJobId: string | null;
  allowComments: boolean;
  status: "active" | "revoked";
  createdAt: number;
  expiresAt: number | null;
}

export interface CommentRow {
  id: string;
  projectId: string;
  shareToken: string;
  authorName: string;
  tSeconds: number;
  body: string;
  resolved: boolean;
  createdAt: number;
}

/** Export status as surfaced to the public review page. */
export interface ReviewExport {
  status: "queued" | "rendering" | "done" | "error" | "none";
  progress: number;
  outputUrl?: string;
  error?: string;
}

function rowToShare(row: Record<string, unknown>): ShareRow {
  return {
    token: String(row.token),
    projectId: String(row.project_id),
    projectVersion: Number(row.project_version) || 0,
    exportJobId: row.export_job_id ? String(row.export_job_id) : null,
    allowComments: Number(row.allow_comments) !== 0,
    status: String(row.status) === "revoked" ? "revoked" : "active",
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at),
  };
}

function rowToComment(row: Record<string, unknown>): CommentRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    shareToken: String(row.share_token),
    authorName: String(row.author_name ?? ""),
    tSeconds: Number(row.t_seconds) || 0,
    body: String(row.body ?? ""),
    resolved: Number(row.resolved) !== 0,
    createdAt: Number(row.created_at),
  };
}

/** A share is live if active AND not past its expiry. */
export function isShareLive(share: ShareRow, now = Date.now()): boolean {
  if (share.status !== "active") return false;
  if (share.expiresAt != null && share.expiresAt <= now) return false;
  return true;
}

/* ------------------------------- freshness -------------------------------- */

/**
 * Find the newest DONE export for a project whose render matches the current
 * project version. We can't tag exports with a version directly (Wave 2b schema
 * is fixed), so we treat any share created for THIS version whose export is done
 * as the fresh render, and reuse its job. Returns the exportJobId or null.
 */
async function freshExportJobFor(
  projectId: string,
  version: number,
): Promise<string | null> {
  await ensureTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT export_job_id FROM shares
          WHERE project_id = ? AND project_version = ? AND export_job_id IS NOT NULL
          ORDER BY created_at DESC`,
    args: [projectId, version],
  });
  for (const r of res.rows) {
    const jobId = r.export_job_id ? String(r.export_job_id) : null;
    if (!jobId) continue;
    const job = await getExport(jobId);
    // Reuse anything not errored (queued/rendering/done) — the same in-flight
    // render serves every share pinned to this version.
    if (job && job.status !== "error") return jobId;
  }
  return null;
}

/* ------------------------------- share mgmt ------------------------------- */

export interface CreateShareOpts {
  allowComments?: boolean;
  /** Expiry as an absolute epoch-ms timestamp (optional). */
  expiresAt?: number | null;
  /** Convenience: expiry as ms-from-now (overrides expiresAt when set). */
  expiresInMs?: number | null;
}

export interface CreateShareResult {
  share: ShareRow;
  /** True when a new export was triggered (vs. reusing a fresh one). */
  triggeredExport: boolean;
}

/**
 * Create a review share for a project. Reuses a fresh export for the current
 * version if one exists, else enqueues a new export and pins its jobId.
 * Returns null when the project does not exist.
 */
export async function createShare(
  projectId: string,
  opts: CreateShareOpts = {},
): Promise<CreateShareResult | null> {
  await ensureTables();
  const proj = await getProject(projectId);
  if (!proj) return null;
  const version = proj.project.version;

  let exportJobId = await freshExportJobFor(projectId, version);
  let triggeredExport = false;
  if (!exportJobId) {
    exportJobId = await enqueueExport(projectId, {
      width: proj.project.width,
      height: proj.project.height,
      fps: proj.project.fps,
    });
    triggeredExport = true;
  }

  let expiresAt: number | null = null;
  if (opts.expiresInMs != null) {
    expiresAt = Date.now() + Math.max(0, opts.expiresInMs);
  } else if (opts.expiresAt != null) {
    expiresAt = opts.expiresAt;
  }

  const share: ShareRow = {
    token: `rev_${nanoid(16)}`,
    projectId,
    projectVersion: version,
    exportJobId,
    allowComments: opts.allowComments !== false,
    status: "active",
    createdAt: Date.now(),
    expiresAt,
  };

  const db = getClient();
  await db.execute({
    sql: `INSERT INTO shares
      (token, project_id, project_version, export_job_id, allow_comments, status, owner_id, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      share.token,
      share.projectId,
      share.projectVersion,
      share.exportJobId,
      share.allowComments ? 1 : 0,
      share.status,
      currentUserId(),
      share.createdAt,
      share.expiresAt,
    ],
  });

  return { share, triggeredExport };
}

export async function getShare(token: string): Promise<ShareRow | null> {
  await ensureTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM shares WHERE token = ?`,
    args: [token],
  });
  const row = res.rows[0];
  return row ? rowToShare(row as Record<string, unknown>) : null;
}

/** All shares for a project (newest first) with live comment counts. */
export async function listShares(
  projectId: string,
): Promise<Array<ShareRow & { commentCount: number; unresolvedCount: number }>> {
  await ensureTables();
  const db = getClient();
  // Owner-scoped (H1): only the project owner can enumerate its shares.
  const res = await db.execute({
    sql: `SELECT * FROM shares WHERE project_id = ? AND owner_id = ? ORDER BY created_at DESC`,
    args: [projectId, currentUserId()],
  });
  const shares = res.rows.map((r) => rowToShare(r as Record<string, unknown>));
  const out: Array<ShareRow & { commentCount: number; unresolvedCount: number }> =
    [];
  for (const s of shares) {
    const cnt = await db.execute({
      sql: `SELECT COUNT(*) AS c,
                   SUM(CASE WHEN resolved = 0 THEN 1 ELSE 0 END) AS u
            FROM comments WHERE share_token = ?`,
      args: [s.token],
    });
    const row = cnt.rows[0] as Record<string, unknown> | undefined;
    out.push({
      ...s,
      commentCount: row ? Number(row.c) || 0 : 0,
      unresolvedCount: row ? Number(row.u) || 0 : 0,
    });
  }
  return out;
}

/** Flip a share to revoked. Returns false when it did not exist / already gone. */
export async function revokeShare(token: string): Promise<boolean> {
  await ensureTables();
  const db = getClient();
  // Owner-scoped (H1): only the project owner can revoke their share.
  const res = await db.execute({
    sql: `UPDATE shares SET status = 'revoked' WHERE token = ? AND status = 'active' AND owner_id = ?`,
    args: [token, currentUserId()],
  });
  return res.rowsAffected > 0;
}

/** Resolve the current export status for a share (for the public page). */
export async function shareExport(share: ShareRow): Promise<ReviewExport> {
  if (!share.exportJobId) return { status: "none", progress: 0 };
  const job = await getExportJob(share.exportJobId);
  if (!job) return { status: "none", progress: 0 };
  return {
    status: job.status,
    progress: job.progress,
    outputUrl: job.outputUrl,
    error: job.error,
  };
}

/* -------------------------------- comments -------------------------------- */

export async function listComments(token: string): Promise<CommentRow[]> {
  await ensureTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM comments WHERE share_token = ? ORDER BY t_seconds ASC, created_at ASC`,
    args: [token],
  });
  return res.rows.map((r) => rowToComment(r as Record<string, unknown>));
}

/** All comments across a project's shares (for the in-editor drawer/markers). */
export async function listProjectComments(
  projectId: string,
): Promise<CommentRow[]> {
  await ensureTables();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM comments WHERE project_id = ? ORDER BY t_seconds ASC, created_at ASC`,
    args: [projectId],
  });
  return res.rows.map((r) => rowToComment(r as Record<string, unknown>));
}

export interface NewComment {
  authorName: string;
  tSeconds: number;
  body: string;
}

export async function addComment(
  share: ShareRow,
  input: NewComment,
): Promise<CommentRow> {
  await ensureTables();
  const comment: CommentRow = {
    id: `cmt_${nanoid(12)}`,
    projectId: share.projectId,
    shareToken: share.token,
    authorName: input.authorName.slice(0, 120),
    tSeconds: Math.max(0, Number(input.tSeconds) || 0),
    body: input.body.slice(0, 4000),
    resolved: false,
    createdAt: Date.now(),
  };
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO comments
      (id, project_id, share_token, author_name, t_seconds, body, resolved, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      comment.id,
      comment.projectId,
      comment.shareToken,
      comment.authorName,
      comment.tSeconds,
      comment.body,
      0,
      comment.createdAt,
    ],
  });
  return comment;
}

/** Toggle/set a comment's resolved flag. Returns the new row or null. */
export async function setCommentResolved(
  token: string,
  commentId: string,
  resolved: boolean,
): Promise<CommentRow | null> {
  await ensureTables();
  const db = getClient();
  const res = await db.execute({
    sql: `UPDATE comments SET resolved = ? WHERE id = ? AND share_token = ?`,
    args: [resolved ? 1 : 0, commentId, token],
  });
  if (res.rowsAffected === 0) return null;
  const got = await db.execute({
    sql: `SELECT * FROM comments WHERE id = ?`,
    args: [commentId],
  });
  const row = got.rows[0];
  return row ? rowToComment(row as Record<string, unknown>) : null;
}

/* ------------------------------ rate limiting ----------------------------- */

/**
 * Naive per-IP rate limiter for public comment posts: max N per rolling window.
 * In-process (single engine instance); resets on restart. Good enough for the
 * "token is the secret" model — it just blunts abuse.
 */
const RATE_MAX = 10;
const RATE_WINDOW_MS = 60_000;
const ipHits = new Map<string, number[]>();

/** Returns true if the caller is allowed (and records the hit). */
export function rateLimitOk(ip: string): boolean {
  const now = Date.now();
  const arr = (ipHits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_MAX) {
    ipHits.set(ip, arr);
    return false;
  }
  arr.push(now);
  ipHits.set(ip, arr);
  return true;
}

/** Test hook: clear the rate-limit ledger. */
export function _resetRateLimit(): void {
  ipHits.clear();
}

/* ------------------------------- teardown --------------------------------- */

/**
 * Delete all shares + comments for a project. Called from the project-delete
 * handler so removing a project doesn't leave orphaned review rows. Idempotent;
 * safe if the tables don't exist yet.
 */
export async function deleteProjectReviews(projectId: string): Promise<void> {
  await ensureTables();
  const db = getClient();
  await db.batch(
    [
      { sql: `DELETE FROM comments WHERE project_id = ?`, args: [projectId] },
      { sql: `DELETE FROM shares WHERE project_id = ?`, args: [projectId] },
    ],
    "write",
  );
}
