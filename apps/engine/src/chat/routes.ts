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
import type { ModelMessage } from "./model.js";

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

  let body: { messages?: Array<{ role: string; content: unknown }> } = {};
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

  const toolDefs = buildToolDefs();
  const system = await buildSystemPromptWithPersona(projectId);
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
