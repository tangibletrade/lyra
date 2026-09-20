import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/**
 * Cloud-mode chat settings, end to end through the route: a saved key is
 * reported as stored AND usable; after a DATA_KEY rotation the same row is
 * reported as stored but unreadable and the model is NOT configured (so the
 * UI tells the user to paste it again instead of showing a key that never
 * works); pasting it again repairs it.
 */

const scratch = mkdtempSync(resolve(tmpdir(), "lyra-chatsettings-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";
process.env.LYRA_CLOUD = "1";
process.env.DATA_KEY = "key-A-0123456789abcdef";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.LYRA_SHARED_AI;
delete process.env.LYRA_CHAT_STUB;

type Mod = {
  app: import("hono").Hono;
  runWithUser: typeof import("../../auth/context.js").runWithUser;
  createUser: typeof import("../../auth/store.js").createUser;
  ensureAuthTables: typeof import("../../auth/store.js").ensureAuthTables;
  initDb: typeof import("../../db/client.js").initDb;
};
let m: Mod;
let userId = "";

beforeAll(async () => {
  const { Hono } = await import("hono");
  const { chatRoute } = await import("../routes.js");
  const context = await import("../../auth/context.js");
  const store = await import("../../auth/store.js");
  const client = await import("../../db/client.js");
  const app = new Hono();
  app.route("/api", chatRoute);
  m = {
    app,
    runWithUser: context.runWithUser,
    createUser: store.createUser,
    ensureAuthTables: store.ensureAuthTables,
    initDb: client.initDb,
  };
  await m.initDb();
  await m.ensureAuthTables();
  const user = await m.createUser({ email: "chat@example.com", password: "password123" });
  userId = user.id;
});

type SettingsBody = {
  hasApiKey: boolean;
  apiKeyMasked?: string;
  keyUnreadable: boolean;
  configured: boolean;
};

const get = () =>
  m.runWithUser(userId, async () => (await m.app.request("/api/settings/chat")).json() as Promise<SettingsBody>);
const post = (body: Record<string, string>) =>
  m.runWithUser(userId, async () =>
    (
      await m.app.request("/api/settings/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    ).json() as Promise<SettingsBody>,
  );

describe("cloud chat settings", () => {
  it("a saved key is stored and usable, becomes unreadable after a DATA_KEY rotation, and a re-paste repairs it", async () => {
    const saved = await post({ apiKey: "sk-ant-api03-abcdefghijklmnop" });
    expect(saved.hasApiKey).toBe(true);
    expect(saved.keyUnreadable).toBe(false);
    expect(saved.apiKeyMasked).toBe("sk-a••••mnop");
    expect(saved.configured).toBe(true);

    // The operator regenerates DATA_KEY and restarts.
    process.env.DATA_KEY = "key-B-fedcba9876543210";
    const after = await get();
    expect(after.hasApiKey).toBe(true);
    expect(after.keyUnreadable).toBe(true);
    expect(after.apiKeyMasked).toBeUndefined();
    expect(after.configured).toBe(false);

    // Pasting the key again under the new DATA_KEY makes it work.
    const repaired = await post({ apiKey: "sk-ant-api03-abcdefghijklmnop" });
    expect(repaired.keyUnreadable).toBe(false);
    expect(repaired.configured).toBe(true);
    expect((await get()).configured).toBe(true);
  });

  it("leaving the key field blank keeps the stored key", async () => {
    const before = await get();
    expect(before.hasApiKey).toBe(true);
    const saved = await post({ model: "claude-sonnet-5", provider: "" });
    expect(saved.hasApiKey).toBe(true);
    expect(saved.configured).toBe(true);
  });
});
