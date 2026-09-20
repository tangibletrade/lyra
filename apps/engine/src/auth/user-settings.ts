import { getClient } from "../db/client.js";
import { isCloud, currentUserId } from "./context.js";
import { getUserById } from "./store.js";
import { encryptSecret, decryptSecret } from "./crypto.js";

/**
 * Wave H2 — per-user settings + key resolution.
 *
 * In CLOUD mode every user brings their own AI key and their own integration
 * keys (Pexels/Freesound) and trend-scout config. These live on the user row's
 * `settings_json` blob (chat model prefs, stock keys, scout config) plus the
 * dedicated encrypted `anthropic_key_enc` column for the Anthropic key. This
 * module is the single place that:
 *
 *   - reads the CURRENT user's (ALS `currentUserId()`) stored settings, and
 *   - resolves the Anthropic API key with the H2 priority:
 *       per-user key  >  ANTHROPIC_API_KEY env (ONLY if LYRA_SHARED_AI=1)  >  none
 *
 * In LOCAL mode (`LYRA_CLOUD` unset) this module is a transparent shim: the
 * effective settings come from the existing global `settings` table + env, so
 * the single-user OSS experience is byte-identical to before H2.
 *
 * Secrets (Anthropic + stock keys) are stored ENCRYPTED-AT-REST via crypto.ts
 * (AES-256-GCM keyed by DATA_KEY) and never logged. GET endpoints mask them.
 */

/* --------------------------- shared-fallback gate ------------------------- */

/**
 * Whether a server-wide `ANTHROPIC_API_KEY` env key may be used as a fallback
 * for a cloud user who has NOT set their own key. Off by default in cloud mode
 * (each user brings their own key) — flip on with `LYRA_SHARED_AI=1` if the
 * operator wants to subsidise everyone from one shared key. Irrelevant in local
 * mode, where env keys always apply.
 */
export function sharedAiEnabled(): boolean {
  return process.env.LYRA_SHARED_AI === "1";
}

/* ----------------------------- settings blob ------------------------------ */

/**
 * The per-user settings blob shape stored under `users.settings_json`. Mirrors
 * the fields the global `settings` table held pre-H2, minus the Anthropic key
 * (which lives in the dedicated encrypted column). Stock keys are stored
 * ENCRYPTED here (`*Enc` fields hold ciphertext); everything else is plaintext
 * config.
 */
export interface UserSettingsBlob {
  chat?: {
    provider?: "anthropic" | "openai" | "ollama";
    model?: string;
    openaiApiKey?: string;
    openaiBaseUrl?: string;
    openaiModel?: string;
    ollamaBaseUrl?: string;
    ollamaModel?: string;
  };
  stock?: {
    /** AES-256-GCM ciphertext of the Pexels key. */
    pexelsKeyEnc?: string;
    /** AES-256-GCM ciphertext of the Freesound key. */
    freesoundKeyEnc?: string;
  };
  scout?: {
    enabled?: boolean;
    intervalDays?: number;
    lastRun?: number;
  };
  /**
   * G1 (Wave 19) — generative-provider BYOK keys, encrypted at rest. The
   * OpenAI-image provider reuses the chat OpenAI key; only Replicate needs its
   * own token here.
   */
  gen?: {
    /** AES-256-GCM ciphertext of the Replicate API token. */
    replicateTokenEnc?: string;
  };
}

function parseBlob(raw: string | null | undefined): UserSettingsBlob {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as UserSettingsBlob) : {};
  } catch {
    return {};
  }
}

/** Read the current cloud user's settings blob (empty when none / local). */
export async function getUserSettingsBlob(): Promise<UserSettingsBlob> {
  if (!isCloud()) return {};
  const user = await getUserById(currentUserId());
  return parseBlob(user?.settingsJson);
}

/** Persist a (whole) settings blob for the current cloud user. */
async function writeUserSettingsBlob(blob: UserSettingsBlob): Promise<void> {
  const userId = currentUserId();
  const db = getClient();
  await db.execute({
    sql: `UPDATE users SET settings_json = ? WHERE id = ?`,
    args: [JSON.stringify(blob), userId],
  });
}

/** Shallow-merge a patch section into the current user's blob and persist. */
export async function patchUserSettingsBlob(
  patch: UserSettingsBlob,
): Promise<UserSettingsBlob> {
  const current = await getUserSettingsBlob();
  const next: UserSettingsBlob = {
    ...current,
    chat: { ...current.chat, ...patch.chat },
    stock: { ...current.stock, ...patch.stock },
    scout: { ...current.scout, ...patch.scout },
    gen: { ...current.gen, ...patch.gen },
  };
  // Drop empty sub-objects for cleanliness.
  if (next.chat && Object.keys(next.chat).length === 0) delete next.chat;
  if (next.stock && Object.keys(next.stock).length === 0) delete next.stock;
  if (next.scout && Object.keys(next.scout).length === 0) delete next.scout;
  if (next.gen && Object.keys(next.gen).length === 0) delete next.gen;
  await writeUserSettingsBlob(next);
  return next;
}

/* --------------------------- anthropic key ------------------------------- */

/**
 * Resolve the Anthropic API key for the CURRENT user, applying the H2 priority.
 *
 *   Cloud ON:  decrypted per-user `anthropic_key_enc`
 *              → ANTHROPIC_API_KEY env (only if LYRA_SHARED_AI=1)
 *              → undefined (NOT_CONFIGURED)
 *   Cloud OFF: ANTHROPIC_API_KEY env (the OSS single-user default). The global
 *              chat-settings key is layered on by the caller (chat/config).
 *
 * Never logs the key.
 */
export async function resolveUserAnthropicKey(): Promise<string | undefined> {
  if (!isCloud()) {
    return process.env.ANTHROPIC_API_KEY || undefined;
  }
  const user = await getUserById(currentUserId());
  if (user?.anthropicKeyEnc) {
    const dec = decryptSecret(user.anthropicKeyEnc);
    if (dec) return dec;
  }
  if (sharedAiEnabled() && process.env.ANTHROPIC_API_KEY) {
    return process.env.ANTHROPIC_API_KEY;
  }
  return undefined;
}

/**
 * Whether the current cloud user has a stored Anthropic key that this process
 * cannot decrypt (DATA_KEY changed since it was saved). Distinct from "no key":
 * the settings screen must tell the user to paste it again rather than show a
 * key that exists but never works. Always false in local mode.
 */
export async function storedAnthropicKeyUnreadable(): Promise<boolean> {
  if (!isCloud()) return false;
  const user = await getUserById(currentUserId());
  if (!user?.anthropicKeyEnc) return false;
  return decryptSecret(user.anthropicKeyEnc) === null;
}

/* ------------------------------ stock keys ------------------------------- */

/**
 * Resolve the current user's Pexels/Freesound keys.
 *
 *   Cloud ON:  decrypted per-user key → env (only if LYRA_SHARED_AI=1) → none
 *   Cloud OFF: env only (the global stock settings are layered by the caller).
 */
export async function resolveUserStockKeys(): Promise<{
  pexels?: string;
  freesound?: string;
}> {
  if (!isCloud()) {
    return {
      pexels: process.env.PEXELS_API_KEY || undefined,
      freesound: process.env.FREESOUND_API_KEY || undefined,
    };
  }
  const blob = await getUserSettingsBlob();
  const shared = sharedAiEnabled();
  const pexels =
    (blob.stock?.pexelsKeyEnc && decryptSecret(blob.stock.pexelsKeyEnc)) ||
    (shared ? process.env.PEXELS_API_KEY : undefined) ||
    undefined;
  const freesound =
    (blob.stock?.freesoundKeyEnc && decryptSecret(blob.stock.freesoundKeyEnc)) ||
    (shared ? process.env.FREESOUND_API_KEY : undefined) ||
    undefined;
  return { pexels: pexels || undefined, freesound: freesound || undefined };
}

/**
 * Store (or clear) the current user's stock keys, encrypted at rest. Passing an
 * empty string clears; `undefined` leaves the existing value untouched.
 */
export async function setUserStockKeys(patch: {
  pexelsKey?: string;
  freesoundKey?: string;
}): Promise<void> {
  const current = await getUserSettingsBlob();
  const stock = { ...current.stock };
  if (patch.pexelsKey !== undefined) {
    if (patch.pexelsKey.trim() === "") delete stock.pexelsKeyEnc;
    else stock.pexelsKeyEnc = encryptSecret(patch.pexelsKey.trim());
  }
  if (patch.freesoundKey !== undefined) {
    if (patch.freesoundKey.trim() === "") delete stock.freesoundKeyEnc;
    else stock.freesoundKeyEnc = encryptSecret(patch.freesoundKey.trim());
  }
  await patchUserSettingsBlob({ stock });
}

/* ------------------------------- gen keys (G1) ---------------------------- */

/**
 * Resolve the current user's generative-provider keys/tokens (G1).
 *   - `openai`: reuses the chat OpenAI key (per-user in cloud, env in local).
 *   - `replicate`: per-user encrypted token (env fallback only if shared AI).
 *
 * In LOCAL mode both come from env / the global chat settings (layered by the
 * caller for openai). Missing → undefined → provider throws NOT_CONFIGURED.
 */
export async function resolveUserGenKeys(): Promise<{
  openai?: string;
  replicate?: string;
}> {
  if (!isCloud()) {
    return {
      openai: process.env.OPENAI_API_KEY || undefined,
      replicate: process.env.REPLICATE_API_TOKEN || undefined,
    };
  }
  const blob = await getUserSettingsBlob();
  const shared = sharedAiEnabled();
  const openai =
    blob.chat?.openaiApiKey ||
    (shared ? process.env.OPENAI_API_KEY : undefined) ||
    undefined;
  const replicate =
    (blob.gen?.replicateTokenEnc && decryptSecret(blob.gen.replicateTokenEnc)) ||
    (shared ? process.env.REPLICATE_API_TOKEN : undefined) ||
    undefined;
  return { openai: openai || undefined, replicate: replicate || undefined };
}

/**
 * Store (or clear) the current user's Replicate token, encrypted at rest.
 * Empty string clears; `undefined` leaves untouched. Cloud-only (local uses env).
 */
export async function setUserGenKeys(patch: {
  replicateToken?: string;
}): Promise<void> {
  const current = await getUserSettingsBlob();
  const gen = { ...current.gen };
  if (patch.replicateToken !== undefined) {
    if (patch.replicateToken.trim() === "") delete gen.replicateTokenEnc;
    else gen.replicateTokenEnc = encryptSecret(patch.replicateToken.trim());
  }
  await patchUserSettingsBlob({ gen });
}
