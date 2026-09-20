import { ENGINE_URL } from "./config";

/**
 * Wave 7 chat client. Kept separate from engine-client.ts to avoid clobbering
 * Agent F's concurrent edits there. Covers chat settings, persisted history,
 * and the SSE agent-loop stream reader.
 */

export type ChatProvider = "anthropic" | "openai" | "ollama";

export interface ChatSettingsResponse {
  provider?: ChatProvider;
  hasApiKey: boolean;
  apiKeyMasked?: string;
  /** Cloud: a key is stored but this server can no longer decrypt it (DATA_KEY changed). */
  keyUnreadable?: boolean;
  dataKeyRotatedAt?: number;
  hasEnvKey?: boolean;
  model: string;
  defaultModel?: string;
  budgetModel?: string;
  hasOpenaiKey?: boolean;
  openaiKeyMasked?: string;
  hasEnvOpenaiKey?: boolean;
  openaiBaseUrl?: string;
  openaiModel?: string;
  ollamaBaseUrl?: string;
  ollamaModel?: string;
  configured: boolean;
}

/** A content block in a persisted assistant message. */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; is_error?: boolean; content: unknown }
  // Anthropic image block (base64) — rendered as a thumbnail if persisted.
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

export interface PersistedMessage {
  role: "user" | "assistant";
  content: unknown; // string | ContentBlock[]
  createdAt: number;
}

/** The router modes surfaced by the chat drawer selector. */
export type ChatMode = "edit" | "research" | "brand" | "design";

/** SSE event payloads emitted by POST /api/projects/:id/chat. */
export type ChatStreamEvent =
  | { type: "mode"; mode: string }
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; input: unknown }
  | {
      type: "toolResult";
      id: string;
      name: string;
      summary: string;
      isError: boolean;
      images: string[];
    }
  | { type: "done"; reason: string }
  | { type: "error"; message: string };

async function jreq<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${ENGINE_URL}${path}`, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const code = body?.error?.code ?? "ERROR";
    const message = body?.error?.message ?? res.statusText;
    throw new ChatError(res.status, message, code);
  }
  return body as T;
}

export class ChatError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = "ERROR") {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "ChatError";
  }
}

/** Wave 8 (Agent G): LinkedIn article writer. */
export type ArticleTone = "professional" | "casual" | "thought-leader";
export type ArticleLength = "post" | "article";

export interface WriteArticleResponse {
  markdown: string;
  tone: ArticleTone;
  length: ArticleLength;
  model: string;
  provider: string;
}

export const chatApi = {
  getSettings: () => jreq<ChatSettingsResponse>(`/api/settings/chat`),

  /**
   * Generate a LinkedIn post/article from the project's transcript + tags.
   * Throws ChatError (code NOT_CONFIGURED) when no model is configured.
   */
  writeArticle: (
    id: string,
    body: { tone: ArticleTone; length: ArticleLength },
  ) =>
    jreq<WriteArticleResponse>(
      `/api/projects/${encodeURIComponent(id)}/write-article`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  saveSettings: (body: {
    provider?: ChatProvider | "";
    apiKey?: string;
    model?: string;
    openaiApiKey?: string;
    openaiBaseUrl?: string;
    openaiModel?: string;
    ollamaBaseUrl?: string;
    ollamaModel?: string;
  }) =>
    jreq<ChatSettingsResponse & { ok: boolean }>(`/api/settings/chat`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  getHistory: (id: string) =>
    jreq<{ messages: PersistedMessage[] }>(
      `/api/projects/${encodeURIComponent(id)}/chat/history`,
    ),

  clearHistory: (id: string) =>
    jreq<{ ok: boolean }>(
      `/api/projects/${encodeURIComponent(id)}/chat/history`,
      { method: "DELETE" },
    ),
};

/**
 * Open the SSE chat stream. Calls `onEvent` for each parsed event; resolves
 * when the stream ends. Abort via the passed `signal`. On a non-OK response
 * (e.g. NOT_CONFIGURED 400) throws a ChatError before streaming.
 */
export async function streamChat(
  projectId: string,
  messages: Array<{ role: string; content: unknown }>,
  onEvent: (ev: ChatStreamEvent) => void,
  signal: AbortSignal,
  /** M2 router: "edit"|"research"|"brand"|"design", or "auto"/undefined for the heuristic. */
  mode?: string,
): Promise<void> {
  const res = await fetch(
    `${ENGINE_URL}/api/projects/${encodeURIComponent(projectId)}/chat`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(mode ? { messages, mode } : { messages }),
      signal,
    },
  );

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let code = "ERROR";
    let message = res.statusText;
    try {
      const body = JSON.parse(text);
      code = body?.error?.code ?? code;
      message = body?.error?.message ?? message;
    } catch {
      /* non-JSON */
    }
    throw new ChatError(res.status, message, code);
  }

  const reader = res.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";

  // Parse the SSE frame stream: events are separated by a blank line; each
  // frame has `event:` and `data:` lines.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLine = frame
        .split("\n")
        .find((l) => l.startsWith("data:"));
      if (!dataLine) continue;
      const json = dataLine.slice(5).trim();
      if (!json) continue;
      try {
        onEvent(JSON.parse(json) as ChatStreamEvent);
      } catch {
        /* ignore malformed frame */
      }
    }
  }
}
