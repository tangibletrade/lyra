import { Hono } from "hono";
import type { Context } from "hono";
import {
  createUser,
  authenticate,
  consumeInvite,
  createSession,
  revokeSession,
  getUserById,
  setUserAnthropicKeyEnc,
  rotateMcpToken,
  createInvite,
  toPublicUser,
  AuthError,
} from "../auth/store.js";
import {
  setSessionCookie,
  clearSessionCookie,
  readSessionToken,
  userIdOf,
} from "../auth/middleware.js";
import { encryptSecret, decryptSecret } from "../auth/crypto.js";
import { isCloud } from "../auth/context.js";

/**
 * Wave H1 — auth routes, mounted at /api/auth. Active surface only matters in
 * cloud mode; in local mode `/me` still answers (as the implicit local user) so
 * the web app can render without branching, but signup/login are inert niceties.
 *
 *   POST /api/auth/signup   {email,password,inviteCode,name?}
 *   POST /api/auth/login    {email,password}
 *   POST /api/auth/logout
 *   GET  /api/auth/me
 *   GET  /api/auth/mcp-token
 *   POST /api/auth/anthropic-key {key}   (encrypted at rest; masked in GETs)
 */

export const authRoute = new Hono();

function errJson(e: unknown) {
  if (e instanceof AuthError) {
    return { status: e.httpStatus, body: { error: { code: e.code, message: e.message } } };
  }
  const message = e instanceof Error ? e.message : String(e);
  return { status: 500, body: { error: { code: "AUTH_FAILED", message } } };
}

/* --------------------------- admin bootstrap ------------------------------ */

/**
 * Admin-gated endpoints for provisioning: minting invite codes and creating the
 * first user (chicken-and-egg — signup needs an invite). Guarded by a shared
 * secret in `LYRA_ADMIN_TOKEN` (sent as `x-admin-token`). Used by
 * `scripts/lyra-invite.mjs` / `scripts/lyra-adduser.mjs` and by DEPLOY.md.
 * Disabled (404) when LYRA_ADMIN_TOKEN is unset.
 */
function adminOk(c: Context): boolean {
  const expected = process.env.LYRA_ADMIN_TOKEN;
  if (!expected) return false;
  return c.req.header("x-admin-token") === expected;
}

authRoute.post("/admin/invite", async (c) => {
  if (!adminOk(c)) {
    return c.json({ error: { code: "FORBIDDEN", message: "Admin token required." } }, 403);
  }
  let body: { uses?: number; code?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const invite = await createInvite({
    uses: typeof body.uses === "number" ? body.uses : 1,
    code: body.code,
  });
  return c.json({ invite }, 201);
});

authRoute.post("/admin/user", async (c) => {
  if (!adminOk(c)) {
    return c.json({ error: { code: "FORBIDDEN", message: "Admin token required." } }, 403);
  }
  let body: { email?: string; password?: string; name?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  try {
    const user = await createUser({
      email: String(body.email ?? ""),
      password: String(body.password ?? ""),
      displayName: body.name ? String(body.name) : undefined,
    });
    return c.json({ user: toPublicUser(user), mcpToken: user.mcpToken }, 201);
  } catch (e) {
    const { status, body: b } = errJson(e);
    return c.json(b, status as 400);
  }
});

/* --------------------------------- signup --------------------------------- */

authRoute.post("/signup", async (c) => {
  if (!isCloud()) {
    return c.json(
      { error: { code: "CLOUD_DISABLED", message: "Signup is only available in cloud mode." } },
      400,
    );
  }
  let body: { email?: string; password?: string; inviteCode?: string; name?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const inviteCode = String(body.inviteCode ?? "").trim();
  if (!inviteCode) {
    return c.json({ error: { code: "INVALID_ARGS", message: "An invite code is required." } }, 400);
  }
  try {
    // Create the user first (validates email/password + uniqueness), then
    // consume the invite. If the invite is bad we roll the user back so a burnt
    // signup attempt doesn't squat the email.
    const user = await createUser({
      email: String(body.email ?? ""),
      password: String(body.password ?? ""),
      displayName: body.name ? String(body.name) : undefined,
    });
    try {
      await consumeInvite(inviteCode, user.id);
    } catch (inviteErr) {
      const { deleteUserHard } = await import("../auth/store-admin.js");
      await deleteUserHard(user.id).catch(() => {});
      throw inviteErr;
    }
    const token = await createSession(user.id);
    setSessionCookie(c, token);
    return c.json({ user: toPublicUser(user) }, 201);
  } catch (e) {
    const { status, body: b } = errJson(e);
    return c.json(b, status as 400);
  }
});

/* ---------------------------------- login --------------------------------- */

authRoute.post("/login", async (c) => {
  if (!isCloud()) {
    return c.json(
      { error: { code: "CLOUD_DISABLED", message: "Login is only available in cloud mode." } },
      400,
    );
  }
  let body: { email?: string; password?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  try {
    const user = await authenticate(String(body.email ?? ""), String(body.password ?? ""));
    const token = await createSession(user.id);
    setSessionCookie(c, token);
    return c.json({ user: toPublicUser(user) });
  } catch (e) {
    const { status, body: b } = errJson(e);
    return c.json(b, status as 401);
  }
});

/* --------------------------------- logout --------------------------------- */

authRoute.post("/logout", async (c) => {
  const token = readSessionToken(c);
  if (token) await revokeSession(token).catch(() => {});
  clearSessionCookie(c);
  return c.json({ ok: true });
});

/* ----------------------------------- me ----------------------------------- */

authRoute.get("/me", async (c) => {
  if (!isCloud()) {
    // Local single-user mode: a stable synthetic identity so the web app can
    // render a user menu without special-casing. No login exists.
    return c.json({
      cloud: false,
      user: { id: "local", email: "local@lyra", displayName: "Local", createdAt: 0, hasAnthropicKey: false },
    });
  }
  const userId = userIdOf(c);
  const user = await getUserById(userId);
  if (!user) {
    return c.json({ error: { code: "UNAUTHENTICATED", message: "Sign in required." } }, 401);
  }
  return c.json({ cloud: true, user: toPublicUser(user) });
});

/* ------------------------------- mcp token -------------------------------- */

/**
 * Build the personal MCP connection string a user pastes into their client.
 * In cloud the host comes from the request; the token is sent as a Bearer.
 */
function mcpUrlFor(c: Context): string {
  const url = new URL(c.req.url);
  // Prefer a proxy-provided host (Caddy terminates TLS in front of the engine).
  const host = c.req.header("x-forwarded-host") || url.host;
  const proto = c.req.header("x-forwarded-proto") || url.protocol.replace(":", "");
  return `${proto}://${host}/mcp`;
}

authRoute.get("/mcp-token", async (c) => {
  const userId = userIdOf(c);
  if (!isCloud()) {
    return c.json({ cloud: false, token: null, note: "Local mode needs no MCP token." });
  }
  const user = await getUserById(userId);
  if (!user) {
    return c.json({ error: { code: "UNAUTHENTICATED", message: "Sign in required." } }, 401);
  }
  const mcpUrl = mcpUrlFor(c);
  return c.json({
    cloud: true,
    token: user.mcpToken,
    mcpUrl,
    // A ready-to-paste hint for MCP clients.
    connection: { url: mcpUrl, authorization: `Bearer ${user.mcpToken}` },
  });
});

/**
 * Rotate the caller's MCP token. The old token immediately stops resolving on
 * /mcp; the new token is returned. Cloud-only.
 */
authRoute.post("/mcp-token/rotate", async (c) => {
  const userId = userIdOf(c);
  if (!isCloud()) {
    return c.json(
      { error: { code: "CLOUD_DISABLED", message: "MCP tokens apply in cloud mode." } },
      400,
    );
  }
  const user = await getUserById(userId);
  if (!user) {
    return c.json({ error: { code: "UNAUTHENTICATED", message: "Sign in required." } }, 401);
  }
  const token = await rotateMcpToken(userId);
  const mcpUrl = mcpUrlFor(c);
  return c.json({
    ok: true,
    cloud: true,
    token,
    mcpUrl,
    connection: { url: mcpUrl, authorization: `Bearer ${token}` },
  });
});

/* ----------------------------- anthropic key ------------------------------ */

function maskSecret(key?: string | null): string | undefined {
  if (!key) return undefined;
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

/** GET the caller's Anthropic key status (MASKED — raw key never returned). */
authRoute.get("/anthropic-key", async (c) => {
  const userId = userIdOf(c);
  if (!isCloud()) {
    return c.json({
      cloud: false,
      hasAnthropicKey: Boolean(process.env.ANTHROPIC_API_KEY),
      apiKeyMasked: undefined,
    });
  }
  const user = await getUserById(userId);
  if (!user) {
    return c.json({ error: { code: "UNAUTHENTICATED", message: "Sign in required." } }, 401);
  }
  const dec = user.anthropicKeyEnc ? decryptSecret(user.anthropicKeyEnc) : null;
  return c.json({
    cloud: true,
    hasAnthropicKey: Boolean(user.anthropicKeyEnc),
    apiKeyMasked: maskSecret(dec),
  });
});

authRoute.post("/anthropic-key", async (c) => {
  const userId = userIdOf(c);
  if (!isCloud()) {
    return c.json(
      { error: { code: "CLOUD_DISABLED", message: "Per-user keys apply in cloud mode." } },
      400,
    );
  }
  const user = await getUserById(userId);
  if (!user) {
    return c.json({ error: { code: "UNAUTHENTICATED", message: "Sign in required." } }, 401);
  }
  let body: { key?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const key = String(body.key ?? "").trim();
  if (key === "") {
    await setUserAnthropicKeyEnc(userId, null);
    return c.json({ ok: true, hasAnthropicKey: false });
  }
  await setUserAnthropicKeyEnc(userId, encryptSecret(key));
  return c.json({ ok: true, hasAnthropicKey: true, apiKeyMasked: maskSecret(key) });
});
