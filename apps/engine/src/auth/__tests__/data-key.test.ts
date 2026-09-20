import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/**
 * A rotated DATA_KEY must be detected at boot, not discovered by users as a
 * key that "saved fine" and never works. These pin the two halves: a secret
 * encrypted under one key is unreadable under another (never a garbage
 * string), and the boot guard stores a fingerprint, stays quiet while it
 * matches, and reports the rotation with the number of users it orphaned.
 */

const scratch = mkdtempSync(resolve(tmpdir(), "lyra-datakey-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";
process.env.LYRA_CLOUD = "1";
process.env.DATA_KEY = "key-A-0123456789abcdef";

type Mod = {
  encryptSecret: typeof import("../crypto.js").encryptSecret;
  decryptSecret: typeof import("../crypto.js").decryptSecret;
  dataKeyFingerprint: typeof import("../crypto.js").dataKeyFingerprint;
  checkDataKeyRotation: typeof import("../data-key-guard.js").checkDataKeyRotation;
  dataKeyStatus: typeof import("../data-key-guard.js").dataKeyStatus;
  createUser: typeof import("../store.js").createUser;
  setUserAnthropicKeyEnc: typeof import("../store.js").setUserAnthropicKeyEnc;
  ensureAuthTables: typeof import("../store.js").ensureAuthTables;
  initDb: typeof import("../../db/client.js").initDb;
};
let m: Mod;

beforeAll(async () => {
  const crypto = await import("../crypto.js");
  const guard = await import("../data-key-guard.js");
  const store = await import("../store.js");
  const client = await import("../../db/client.js");
  m = {
    encryptSecret: crypto.encryptSecret,
    decryptSecret: crypto.decryptSecret,
    dataKeyFingerprint: crypto.dataKeyFingerprint,
    checkDataKeyRotation: guard.checkDataKeyRotation,
    dataKeyStatus: guard.dataKeyStatus,
    createUser: store.createUser,
    setUserAnthropicKeyEnc: store.setUserAnthropicKeyEnc,
    ensureAuthTables: store.ensureAuthTables,
    initDb: client.initDb,
  };
  await m.initDb();
  await m.ensureAuthTables();
});

describe("DATA_KEY rotation", () => {
  it("a secret encrypted under one key is unreadable under another, never garbage", () => {
    process.env.DATA_KEY = "key-A-0123456789abcdef";
    const enc = m.encryptSecret("sk-ant-secret-value");
    expect(m.decryptSecret(enc)).toBe("sk-ant-secret-value");
    process.env.DATA_KEY = "key-B-fedcba9876543210";
    expect(m.decryptSecret(enc)).toBeNull();
    process.env.DATA_KEY = "key-A-0123456789abcdef";
    expect(m.decryptSecret(enc)).toBe("sk-ant-secret-value");
  });

  it("fingerprints change with the key and never expose it", () => {
    process.env.DATA_KEY = "key-A-0123456789abcdef";
    const a = m.dataKeyFingerprint();
    process.env.DATA_KEY = "key-B-fedcba9876543210";
    const b = m.dataKeyFingerprint();
    process.env.DATA_KEY = "key-A-0123456789abcdef";
    expect(a).not.toBe(b);
    expect(a).toHaveLength(16);
    expect(a).not.toContain("key-A");
  });

  it("stores the fingerprint on first boot, stays quiet while it matches, and reports a rotation with the users it orphaned", async () => {
    process.env.DATA_KEY = "key-A-0123456789abcdef";
    const first = await m.checkDataKeyRotation();
    expect(first.rotated).toBe(false);
    const again = await m.checkDataKeyRotation();
    expect(again.rotated).toBe(false);

    const user = await m.createUser({ email: "rot@example.com", password: "password123" });
    await m.setUserAnthropicKeyEnc(user.id, m.encryptSecret("sk-ant-user-key"));

    process.env.DATA_KEY = "key-B-fedcba9876543210";
    const rotated = await m.checkDataKeyRotation();
    expect(rotated.rotated).toBe(true);
    expect(rotated.affectedUsers).toBe(1);
    expect(rotated.rotatedAt).toBeTypeOf("number");
    expect(m.dataKeyStatus().rotatedAt).toBe(rotated.rotatedAt);

    // The new key is now the recorded one: the next boot is quiet again, but
    // remembers when the rotation happened.
    const settled = await m.checkDataKeyRotation();
    expect(settled.rotated).toBe(false);
    expect(settled.rotatedAt).toBe(rotated.rotatedAt);
  });
});
