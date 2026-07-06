import type { Context, Next } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { getProject } from "../db/repo.js";
import { isCloud, LOCAL_USER_ID, runWithUser } from "./context.js";
import { verifySessionCookie, signSessionCookie } from "./crypto.js";
import { getSessionUser, getUserByMcpToken } from "./store.js";

/**
 * Wave H1 — the single auth choke point.
 *
 * `authMiddleware` resolves the request's user id from the signed `lyra_sess`
 * cookie (or, on `/mcp`, an `Authorization: Bearer <mcpToken>`), stashes it on
 * the Hono context AND enters the AsyncLocalStorage user scope for the rest of
 * the request — so the repo layer auto-scopes every project/asset query.
 *
 * Cloud gate:
 *  - `LYRA_CLOUD` unset: no auth at all; everything runs as the implicit
 *    `"local"` user (identical to the pre-H single-user app).
 *  - `LYRA_CLOUD=1`: anonymous requests to protected paths get 401. Public
 *    exceptions: the auth routes, `/health`, `/mcp/health`, public review
 *    links, and `/media/renders/*` (share-token rendered output — the jobId is
 *    the secret). `/media/{ownerId|projectId}/*` is allowed through to the media
 *    route, which itself enforces per-project ownership.
 */

export const SESSION_COOKIE = "lyra_sess";

/** True for paths reachable without a session even in cloud mode. */
function isPublicPath(path: string, method: string): boolean {
  if (path === "/health") return true;
  if (path === "/mcp/health") return true;
  // Auth endpoints (signup/login) must be reachable anonymously.
  if (path.startsWith("/api/auth/")) return true;
  // Public review links (the token is the secret).
  if (path.startsWith("/api/review/")) return true;
  // Rendered review output: served by unguessable jobId, reachable by share
  // viewers who never log in. Per-project media is NOT public (guarded below).
  if (path.startsWith("/media/renders/")) return true;
  if (path.startsWith("/media/sfx/")) return true;
  // CORS preflight.
  if (method === "OPTIONS") return true;
  return false;
}

/**
 * Resolve the userId for a request. Returns null when unauthenticated in cloud
 * mode. In local mode always returns LOCAL_USER_ID.
 */
async function resolveRequestUser(c: Context): Promise<string | null> {
  if (!isCloud()) return LOCAL_USER_ID;

  // MCP transport: a personal Bearer token identifies the user.
  const authz = c.req.header("authorization");
  if (authz && authz.toLowerCase().startsWith("bearer ")) {
    const token = authz.slice(7).trim();
    const user = await getUserByMcpToken(token);
    if (user) return user.id;
  }

  // Everyone else: the signed session cookie.
  const raw = getCookie(c, SESSION_COOKIE);
  if (raw) {
    const token = verifySessionCookie(raw);
    if (token) {
      const user = await getSessionUser(token);
      if (user) return user.id;
    }
  }
  return null;
}

/** Hono middleware: bind the user id + enter the ALS user scope. */
export async function authMiddleware(c: Context, next: Next): Promise<Response | void> {
  const userId = await resolveRequestUser(c);
  const path = new URL(c.req.url).pathname;

  if (isCloud() && userId === null && !isPublicPath(path, c.req.method)) {
    return c.json(
      { error: { code: "UNAUTHENTICATED", message: "Sign in required." } },
      401,
    );
  }

  const effective = userId ?? LOCAL_USER_ID;
  c.set("userId", effective);

  // Run the remainder of the request inside the ALS scope so the repo layer
  // sees the identity without any per-route threading.
  return runWithUser(effective, () => next());
}

/** Read the resolved user id off the context (always set by the middleware). */
export function userIdOf(c: Context): string {
  return (c.get("userId") as string | undefined) ?? LOCAL_USER_ID;
}

/* ------------------------- session cookie helpers ------------------------- */

/** Set the signed session cookie on a response. */
export function setSessionCookie(c: Context, rawToken: string): void {
  setCookie(c, SESSION_COOKIE, signSessionCookie(rawToken), {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: process.env.LYRA_COOKIE_SECURE === "1",
    maxAge: 30 * 24 * 60 * 60,
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

/** Read + verify the raw session token from the request cookie (or null). */
export function readSessionToken(c: Context): string | null {
  const raw = getCookie(c, SESSION_COOKIE);
  if (!raw) return null;
  return verifySessionCookie(raw);
}

/* ---------------------------- ownership guard ----------------------------- */

/**
 * The ownership guard used by every project-scoped route. Loads the project
 * THROUGH the owner-scoped repo (so a cross-user id already returns null), and
 * returns null when the caller does not own it. Callers 404 (NOT 403) on null —
 * we never confirm the existence of another user's project.
 *
 * Because `getProject` is itself owner-scoped via the ALS user, this is belt-
 * and-suspenders: it works whether the caller passes an explicit userId or
 * relies on the ambient scope.
 */
export async function requireProjectOwner(
  projectId: string,
): Promise<import("@lyra/timeline").Project | null> {
  const row = await getProject(projectId);
  return row ? row.project : null;
}
