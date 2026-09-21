import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { buildToolDefs } from "../mcp/tools.js";
import { getProject } from "../db/repo.js";
import {
  getChatSettings,
  updateChatSettings,
  loadChatHistory,
  appendChatMessage,
  pruneChatHistory,
  clearChatHistory,
} from "./store.js";
import {
  resolveModel,
  buildSystemPromptWithPersona,
  isConfigured,
  NotConfiguredError,
  DEFAULT_MODEL,
  BUDGET_MODEL,
} from "./config.js";
import { runChatLoop, type ChatEvent } from "./loop.js";
import {
  resolveMode,
  toolsForMode,
  promptAddonForMode,
} from "./router.js";
import type { ModelMessage } from "./model.js";
import { normalizeBaseUrl } from "./openai-client.js";
import { isCloud } from "../auth/context.js";
import {
  getUserSettingsBlob,
  patchUserSettingsBlob,
  resolveUserAnthropicKey,
  sharedAiEnabled,
} from "../auth/user-settings.js";
import { getUserById } from "../auth/store.js";
import { storedAnthropicKeyUnreadable } from "../auth/user-settings.js";
import { dataKeyStatus } from "../auth/data-key-guard.js";
import { setUserAnthropicKeyEnc } from "../auth/store.js";
import { encryptSecret } from "../auth/crypto.js";
import { currentUserId } from "../auth/context.js";

/**
 * Wave 7 (Agent E) chat + settings routes, mounted at /api.
 *
 *   GET  /api/settings/chat            → masked settings + config status
 *   POST /api/settings/chat            → {apiKey?, model?, ollamaBaseUrl?, ollamaModel?}
 *   GET  /api/projects/:id/chat/history → last 50 messages
 *   DELETE /api/projects/:id/chat/history → clear
 *   POST /api/projects/:id/chat        → SSE agent-loop stream
 */
export const chatRoute = new Hono();

/* -------------------------------- settings -------------------------------- */

function maskKey(key?: string): string | undefined {
  if (!key) return undefined;
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

chatRoute.get("/settings/chat", async (c) => {
  if (isCloud()) {
    // Per-user config lives on the user row: the Anthropic key in the encrypted
    // `anthropic_key_enc` column, the rest in `settings_json.chat`.
    const user = await getUserById(currentUserId());
    const blob = await getUserSettingsBlob();
    const perUserKey = await resolveUserAnthropicKey();
    return c.json({
      cloud: true,
      provider: blob.chat?.provider,
      hasApiKey: Boolean(user?.anthropicKeyEnc),
      apiKeyMasked: maskKey(perUserKey),
      // A key row that no longer decrypts (DATA_KEY rotated) is not "set".
      keyUnreadable: await storedAnthropicKeyUnreadable(),
      dataKeyRotatedAt: dataKeyStatus().rotatedAt,
      // In cloud, a shared env key only counts when explicitly enabled.
      hasEnvKey: sharedAiEnabled() && Boolean(process.env.ANTHROPIC_API_KEY),
      model: blob.chat?.model ?? DEFAULT_MODEL,
      defaultModel: DEFAULT_MODEL,
      budgetModel: BUDGET_MODEL,
      hasOpenaiKey: Boolean(blob.chat?.openaiApiKey),
      openaiKeyMasked: maskKey(blob.chat?.openaiApiKey),
      hasEnvOpenaiKey: sharedAiEnabled() && Boolean(process.env.OPENAI_API_KEY),
      openaiBaseUrl: blob.chat?.openaiBaseUrl,
      openaiModel: blob.chat?.openaiModel,
      ollamaBaseUrl: blob.chat?.ollamaBaseUrl,
      ollamaModel: blob.chat?.ollamaModel,
      configured: await isConfigured(),
    });
  }
  const s = await getChatSettings();
  return c.json({
    provider: s.provider,
    hasApiKey: Boolean(s.apiKey),
    apiKeyMasked: maskKey(s.apiKey),
    // Whether a key is available at all (env counts, but is never revealed).
    hasEnvKey: Boolean(process.env.ANTHROPIC_API_KEY),
    model: s.model ?? DEFAULT_MODEL,
    defaultModel: DEFAULT_MODEL,
    budgetModel: BUDGET_MODEL,
    hasOpenaiKey: Boolean(s.openaiApiKey),
    openaiKeyMasked: maskKey(s.openaiApiKey),
    hasEnvOpenaiKey: Boolean(process.env.OPENAI_API_KEY),
    openaiBaseUrl: s.openaiBaseUrl,
    openaiModel: s.openaiModel,
    ollamaBaseUrl: s.ollamaBaseUrl,
    ollamaModel: s.ollamaModel,
    configured: await isConfigured(),
  });
});

chatRoute.post("/settings/chat", async (c) => {
  let body: {
    provider?: "anthropic" | "openai" | "ollama";
    apiKey?: string;
    model?: string;
    openaiApiKey?: string;
    openaiBaseUrl?: string;
    openaiModel?: string;
    ollamaBaseUrl?: string;
    ollamaModel?: string;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (
    "provider" in body &&
    body.provider !== undefined &&
    body.provider !== ("" as string) &&
    !["anthropic", "openai", "ollama"].includes(body.provider)
  ) {
    return c.json(
      {
        error: {
          code: "INVALID_ARGS",
          message: "provider must be anthropic | openai | ollama (or empty for auto)",
        },
      },
      400,
    );
  }
  // Validate the base URL here rather than at request time. Stored scheme-less
  // ("api.openai.com"), it reaches fetch as a relative URL and every message
  // fails with "Failed to parse URL from …", naming a URL the user never typed
  // and giving no hint which setting caused it.
  if ("openaiBaseUrl" in body && String(body.openaiBaseUrl ?? "").trim() !== "") {
    try {
      body.openaiBaseUrl = normalizeBaseUrl(body.openaiBaseUrl);
    } catch (e) {
      return c.json(
        {
          error: {
            code: "INVALID_ARGS",
            message: e instanceof Error ? e.message : "Invalid OpenAI base URL",
          },
        },
        400,
      );
    }
  }
  if (isCloud()) {
    // Route the Anthropic key to the dedicated encrypted column; the rest of
    // the chat config into the per-user settings blob. An empty apiKey clears.
    if ("apiKey" in body) {
      const key = String(body.apiKey ?? "").trim();
      await setUserAnthropicKeyEnc(
        currentUserId(),
        key === "" ? null : encryptSecret(key),
      );
    }
    const chatPatch: NonNullable<
      Awaited<ReturnType<typeof getUserSettingsBlob>>["chat"]
    > = {};
    for (const k of [
      "provider",
      "model",
      "openaiApiKey",
      "openaiBaseUrl",
      "openaiModel",
      "ollamaBaseUrl",
      "ollamaModel",
    ] as const) {
      if (k in body) {
        const v = (body as Record<string, string | undefined>)[k];
        // Empty string clears (undefined-out) the field.
        (chatPatch as Record<string, string | undefined>)[k] =
          v === "" ? undefined : v;
      }
    }
    if (Object.keys(chatPatch).length) await patchUserSettingsBlob({ chat: chatPatch });
    const blob = await getUserSettingsBlob();
    const user = await getUserById(currentUserId());
    const perUserKey = await resolveUserAnthropicKey();
    return c.json({
      ok: true,
      provider: blob.chat?.provider,
      hasApiKey: Boolean(user?.anthropicKeyEnc),
      apiKeyMasked: maskKey(perUserKey),
      keyUnreadable: await storedAnthropicKeyUnreadable(),
      model: blob.chat?.model ?? DEFAULT_MODEL,
      hasOpenaiKey: Boolean(blob.chat?.openaiApiKey),
      openaiKeyMasked: maskKey(blob.chat?.openaiApiKey),
      openaiBaseUrl: blob.chat?.openaiBaseUrl,
      openaiModel: blob.chat?.openaiModel,
      ollamaBaseUrl: blob.chat?.ollamaBaseUrl,
      ollamaModel: blob.chat?.ollamaModel,
      configured: await isConfigured(),
    });
  }
  const next = await updateChatSettings(body);
  return c.json({
    ok: true,
    provider: next.provider,
    hasApiKey: Boolean(next.apiKey),
    apiKeyMasked: maskKey(next.apiKey),
    model: next.model ?? DEFAULT_MODEL,
    hasOpenaiKey: Boolean(next.openaiApiKey),
    openaiKeyMasked: maskKey(next.openaiApiKey),
    openaiBaseUrl: next.openaiBaseUrl,
    openaiModel: next.openaiModel,
    ollamaBaseUrl: next.ollamaBaseUrl,
    ollamaModel: next.ollamaModel,
    configured: await isConfigured(),
  });
});

/* ------------------------------ chat history ------------------------------ */

chatRoute.get("/projects/:id/chat/history", async (c) => {
  const id = c.req.param("id");
  // Ownership guard (H1): don't reveal another user's chat history.
  if (!(await getProject(id))) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  const history = await loadChatHistory(id);
  return c.json({ messages: history });
});

chatRoute.delete("/projects/:id/chat/history", async (c) => {
  const id = c.req.param("id");
  if (!(await getProject(id))) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  await clearChatHistory(id);
  return c.json({ ok: true });
});

/* --------------------------------- chat ----------------------------------- */

chatRoute.post("/projects/:id/chat", async (c) => {
  const projectId = c.req.param("id");

  const row = await getProject(projectId);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }

  let body: {
    messages?: Array<{ role: string; content: unknown }>;
    /** M2 router: "edit"|"research"|"brand"|"design", or "auto"/absent for the heuristic. */
    mode?: string;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const incoming = Array.isArray(body.messages) ? body.messages : [];
  if (incoming.length === 0) {
    return c.json(
      { error: { code: "INVALID_ARGS", message: "messages array required" } },
      400,
    );
  }

  // Resolve the model up-front so NOT_CONFIGURED is a clean 400 (not an SSE).
  let resolved;
  try {
    resolved = await resolveModel();
  } catch (err) {
    if (err instanceof NotConfiguredError) {
      return c.json({ error: { code: err.code, message: err.message } }, 400);
    }
    throw err;
  }

  // Persist the newest user message (the last item) before the loop runs.
  const lastUser = incoming[incoming.length - 1];
  if (lastUser && lastUser.role === "user") {
    await appendChatMessage(projectId, "user", lastUser.content);
  }

  // M2 router: pick a mode (explicit param wins, else keyword heuristic on the
  // last user message), then focus the toolset + inject the mode's prompt addon
  // AFTER the persona/brand blocks. `edit` == today's behavior exactly.
  const lastUserText =
    lastUser && lastUser.role === "user"
      ? typeof lastUser.content === "string"
        ? lastUser.content
        : Array.isArray(lastUser.content)
          ? (lastUser.content as Array<{ type?: string; text?: string }>)
              .filter((b) => b.type === "text" && typeof b.text === "string")
              .map((b) => b.text)
              .join(" ")
          : ""
      : "";
  const mode = resolveMode(body.mode, lastUserText);

  const toolDefs = toolsForMode(mode, buildToolDefs());
  const baseSystem = await buildSystemPromptWithPersona(projectId);
  const addon = promptAddonForMode(mode);
  const system = addon ? `${baseSystem}\n\n---\n\n${addon}` : baseSystem;
  const messages: ModelMessage[] = incoming.map((m) => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: m.content,
  }));

  // Abort the loop when the client disconnects.
  const abort = new AbortController();
  c.req.raw.signal?.addEventListener("abort", () => abort.abort());

  return streamSSE(c, async (stream) => {
    const send = (ev: ChatEvent) =>
      stream.writeSSE({ event: ev.type, data: JSON.stringify(ev) });

    // Surface the active mode first so the web chat can show a mode chip.
    await send({ type: "mode", mode });

    try {
      const { produced } = await runChatLoop({
        projectId,
        toolDefs,
        client: resolved.client,
        model: resolved.model,
        system,
        messages,
        signal: abort.signal,
        emit: (ev) => {
          // fire-and-forget; SSE writes are ordered by the stream internally.
          void send(ev);
        },
      });

      // Persist the assistant-side turns (best-effort), then prune to 50.
      for (const m of produced) {
        await appendChatMessage(projectId, m.role, m.content);
      }
      await pruneChatHistory(projectId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await send({ type: "error", message });
      await send({ type: "done", reason: "error" });
    }
  });
});
