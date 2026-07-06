import { Hono } from "hono";
import type { Context } from "hono";
import { getProject, getProjectUnscoped } from "../db/repo.js";
import { broadcast } from "../ws.js";
import {
  createShare,
  getShare,
  listShares,
  revokeShare,
  shareExport,
  listComments,
  listProjectComments,
  addComment,
  setCommentResolved,
  isShareLive,
  rateLimitOk,
  type ShareRow,
  type CommentRow,
} from "../services/reviews.js";

/**
 * Wave 13V — Review links.
 *
 * Public (no auth — the token IS the secret):
 *   GET  /api/review/:token                 → meta + export status + comments
 *   POST /api/review/:token/comments        → add a comment (rate-limited)
 *   PATCH /api/review/:token/comments/:cid  → resolve/unresolve
 *
 * Share management (mounted under /api/projects):
 *   POST   /api/projects/:id/shares         → create (reuse/trigger export)
 *   GET    /api/projects/:id/shares         → list with comment counts
 *   DELETE /api/projects/:id/shares/:token  → revoke
 *   GET    /api/projects/:id/review-comments → all comments (editor drawer)
 *
 * Both routers are exported and mounted from index.ts.
 */

/* ---------------------------------- json ---------------------------------- */

function shareJson(s: ShareRow) {
  return {
    token: s.token,
    projectId: s.projectId,
    version: s.projectVersion,
    allowComments: s.allowComments,
    status: s.status,
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    live: isShareLive(s),
  };
}

function commentJson(c: CommentRow) {
  return {
    id: c.id,
    projectId: c.projectId,
    shareToken: c.shareToken,
    author: c.authorName,
    t: c.tSeconds,
    body: c.body,
    resolved: c.resolved,
    createdAt: c.createdAt,
  };
}

function clientIp(c: Context): string {
  const fwd = c.req.header("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return c.req.header("x-real-ip") ?? "local";
}

/* ============================== public router ============================= */

export const reviewRoute = new Hono();

/** GET /api/review/:token — public meta + export status + comments. */
reviewRoute.get("/review/:token", async (c) => {
  const token = c.req.param("token");
  const share = await getShare(token);
  if (!share || !isShareLive(share)) {
    return c.json({ error: { code: "NOT_FOUND", message: "link not found" } }, 404);
  }
  // Public review link: the share token authorizes cross-user read of the
  // project's display metadata (name/dimensions), so bypass owner scoping here.
  const proj = await getProjectUnscoped(share.projectId);
  const exp = await shareExport(share);
  const comments = await listComments(token);
  return c.json({
    token: share.token,
    projectName: proj?.project.name ?? "Untitled",
    width: proj?.project.width,
    height: proj?.project.height,
    fps: proj?.project.fps ?? 30,
    allowComments: share.allowComments,
    createdAt: share.createdAt,
    expiresAt: share.expiresAt,
    export: exp,
    comments: comments.map(commentJson),
  });
});

/** POST /api/review/:token/comments — add a comment (rate-limited per IP). */
reviewRoute.post("/review/:token/comments", async (c) => {
  const token = c.req.param("token");
  const share = await getShare(token);
  if (!share || !isShareLive(share)) {
    return c.json({ error: { code: "NOT_FOUND", message: "link not found" } }, 404);
  }
  if (!share.allowComments) {
    return c.json(
      { error: { code: "FORBIDDEN", message: "comments are disabled for this link" } },
      403,
    );
  }
  if (!rateLimitOk(clientIp(c))) {
    return c.json(
      { error: { code: "RATE_LIMITED", message: "too many comments — slow down" } },
      429,
    );
  }
  let body: { author?: string; t?: number; body?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const text = String(body.body ?? "").trim();
  if (!text) {
    return c.json({ error: { code: "BAD_REQUEST", message: "comment body is required" } }, 400);
  }
  const comment = await addComment(share, {
    authorName: String(body.author ?? "").trim() || "Anonymous",
    tSeconds: Number(body.t) || 0,
    body: text,
  });
  // Live-fan to the editor (drawer + ruler markers) over the project room.
  broadcast(share.projectId, { type: "review:comment", comment: commentJson(comment) });
  return c.json({ comment: commentJson(comment) });
});

/** PATCH /api/review/:token/comments/:cid — resolve/unresolve. */
reviewRoute.patch("/review/:token/comments/:cid", async (c) => {
  const token = c.req.param("token");
  const cid = c.req.param("cid");
  const share = await getShare(token);
  if (!share || !isShareLive(share)) {
    return c.json({ error: { code: "NOT_FOUND", message: "link not found" } }, 404);
  }
  let body: { resolved?: boolean } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const updated = await setCommentResolved(token, cid, body.resolved !== false);
  if (!updated) {
    return c.json({ error: { code: "NOT_FOUND", message: "comment not found" } }, 404);
  }
  broadcast(share.projectId, {
    type: "review:comment-update",
    comment: commentJson(updated),
  });
  return c.json({ comment: commentJson(updated) });
});

/* ========================= share-management router ======================== */

export const sharesRoute = new Hono();

/** POST /:id/shares — create a share (reuse/trigger export). */
sharesRoute.post("/:id/shares", async (c) => {
  const id = c.req.param("id");
  let body: { allowComments?: boolean; expiresInMs?: number | null; expiresAt?: number | null } =
    {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const result = await createShare(id, {
    allowComments: body.allowComments,
    expiresInMs: body.expiresInMs ?? null,
    expiresAt: body.expiresAt ?? null,
  });
  if (!result) {
    return c.json({ error: { code: "NOT_FOUND", message: "project not found" } }, 404);
  }
  return c.json({
    share: shareJson(result.share),
    triggeredExport: result.triggeredExport,
  });
});

/** GET /:id/shares — list shares with comment counts. */
sharesRoute.get("/:id/shares", async (c) => {
  const id = c.req.param("id");
  const shares = await listShares(id);
  return c.json({
    shares: shares.map((s) => ({
      ...shareJson(s),
      commentCount: s.commentCount,
      unresolvedCount: s.unresolvedCount,
    })),
  });
});

/** DELETE /:id/shares/:token — revoke. */
sharesRoute.delete("/:id/shares/:token", async (c) => {
  const token = c.req.param("token");
  const ok = await revokeShare(token);
  if (!ok) {
    return c.json(
      { error: { code: "NOT_FOUND", message: "share not found or already revoked" } },
      404,
    );
  }
  return c.json({ ok: true });
});

/** GET /:id/review-comments — every comment across the project's shares. */
sharesRoute.get("/:id/review-comments", async (c) => {
  const id = c.req.param("id");
  // Ownership guard (H1): only the project owner reads its review comments.
  if (!(await getProject(id))) {
    return c.json({ error: { code: "NOT_FOUND", message: "project not found" } }, 404);
  }
  const comments = await listProjectComments(id);
  return c.json({ comments: comments.map(commentJson) });
});
