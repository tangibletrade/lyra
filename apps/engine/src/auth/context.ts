import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Wave H1 — per-request identity context.
 *
 * The multi-tenancy safety core hangs off ONE piece of ambient state: the id of
 * the user a given request/tool-call is acting as. Rather than thread `ownerId`
 * through the ~60 route + MCP call sites, we stash it in an AsyncLocalStorage
 * store that the middleware (HTTP) / MCP transport enters at the edge, and the
 * repo layer reads at the choke point. This keeps isolation STRUCTURAL: every
 * `getProject` / `listProjects` / `createProject` automatically scopes to the
 * current user with no per-call-site opt-in to forget.
 *
 * Cloud gate: when `LYRA_CLOUD` is unset (self-host / OSS default) the whole
 * concept collapses to a single implicit user id, `LOCAL_USER_ID` = "local",
 * that owns everything — behavior is byte-identical to the pre-H single-user app.
 */

/** The implicit owner id used for every row when cloud mode is off. */
export const LOCAL_USER_ID = "local";

/** Whether multi-tenant auth + ownership enforcement is active. */
export function isCloud(): boolean {
  return process.env.LYRA_CLOUD === "1";
}

interface RequestContext {
  /** The authenticated user id for this async execution (never empty). */
  userId: string;
}

const als = new AsyncLocalStorage<RequestContext>();

/**
 * Run `fn` with `userId` bound as the current request identity. Everything
 * awaited inside `fn` sees it via `currentUserId()`.
 */
export function runWithUser<T>(userId: string, fn: () => T): T {
  return als.run({ userId }, fn);
}

/**
 * The current request's user id.
 *
 * - Cloud ON: returns the id bound by the auth middleware / MCP transport. If
 *   nothing is bound (a code path that runs outside a request, e.g. a boot-time
 *   background task), returns `LOCAL_USER_ID` so internal machinery still works
 *   — request-facing routes always bind a real id first via `authMiddleware`,
 *   which 401s anonymous cloud traffic before it can reach the repo.
 * - Cloud OFF: always `LOCAL_USER_ID`.
 */
export function currentUserId(): string {
  if (!isCloud()) return LOCAL_USER_ID;
  return als.getStore()?.userId ?? LOCAL_USER_ID;
}
