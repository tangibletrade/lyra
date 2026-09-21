import type {
  ChatModelClient,
  ModelRequest,
  ModelStreamEvent,
  ModelTurn,
  ModelMessage,
  AssistantBlock,
} from "./model.js";

/**
 * OpenAI-compatible model client. Talks to `<base>/chat/completions`, which
 * covers OpenAI itself plus every compatible provider (Groq, OpenRouter,
 * Together, DeepSeek, xAI, Mistral) and local servers (LM Studio, vLLM,
 * llama.cpp --api). Our Anthropic-style content blocks are translated to the
 * OpenAI shape: tool_use → `tool_calls` (arguments JSON-encoded), tool_result →
 * `role:"tool"` messages keyed by tool_call_id (images summarized textually —
 * tool messages must be strings). Non-streaming per turn, like the Ollama
 * client; the whole assistant text is emitted as one delta.
 */
/**
 * Make a user-entered base URL usable, or throw while we can still say why.
 *
 * The field accepts anything (it has to — LM Studio, vLLM and a dozen hosted
 * providers all live at different hosts), so a host typed without a scheme
 * ("api.openai.com") used to sail through and reach `fetch` as a relative URL.
 * Node rejects that with "Failed to parse URL from api.openai.com/chat/
 * completions" — an error naming a URL the user never typed, at request time,
 * with nothing pointing back at the setting that caused it.
 *
 * Exported for the settings route, so the same rule rejects a bad value at save
 * time rather than letting it sit in the config and fail on every message.
 */
export function normalizeBaseUrl(baseUrl: string | undefined): string {
  const raw = (baseUrl ?? "").trim();
  if (!raw) return "https://api.openai.com/v1";
  // A bare host is the common slip; assume https rather than failing on it.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(
      `Invalid OpenAI base URL: ${JSON.stringify(raw)}. Expected something like https://api.openai.com/v1`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid OpenAI base URL: ${JSON.stringify(raw)}. Only http:// and https:// are supported.`,
    );
  }
  return parsed.toString().replace(/\/$/, "");
}

export function createOpenAIClient(
  baseUrl: string | undefined,
  apiKey: string | undefined,
  defaultModel: string,
): ChatModelClient {
  const base = normalizeBaseUrl(baseUrl);

  return {
    async run(
      req: ModelRequest,
      onEvent: (ev: ModelStreamEvent) => void,
    ): Promise<ModelTurn> {
      const messages = toOpenAIMessages(req.system, req.messages);
      const tools = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.input_schema,
        },
      }));

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      // Local servers (LM Studio, vLLM) run keyless; only send auth when set.
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: req.model || defaultModel,
          messages,
          ...(tools.length ? { tools } : {}),
          stream: false,
        }),
        signal: req.signal,
      });
      if (!res.ok) {
        throw new Error(`OPENAI_ERROR: ${res.status} ${await res.text()}`);
      }
      const data = (await res.json()) as {
        choices?: Array<{
          message?: {
            content?: string | null;
            tool_calls?: Array<{
              id?: string;
              function: { name: string; arguments?: string };
            }>;
          };
          finish_reason?: string;
        }>;
      };

      const choice = data.choices?.[0];
      const blocks: AssistantBlock[] = [];
      const text = choice?.message?.content ?? "";
      if (text) {
        onEvent({ type: "text_delta", text });
        blocks.push({ type: "text", text });
      }
      const calls = choice?.message?.tool_calls ?? [];
      calls.forEach((c, i) => {
        const id = c.id || `openai_${i}`;
        const input = safeParseArgs(c.function.arguments);
        blocks.push({ type: "tool_use", id, name: c.function.name, input });
        onEvent({ type: "tool_use", id, name: c.function.name, input });
      });

      return {
        blocks,
        stopReason: calls.length > 0 ? "tool_use" : "end_turn",
      };
    },
  };
}

function safeParseArgs(args?: string): Record<string, unknown> {
  if (!args) return {};
  try {
    const parsed = JSON.parse(args) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Flatten our content-block transcript into OpenAI's message list. */
function toOpenAIMessages(
  system: string,
  messages: ModelMessage[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [
    { role: "system", content: system },
  ];
  for (const m of messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [];
    if (m.role === "assistant") {
      const text = blocks
        .filter((b) => (b as { type?: string }).type === "text")
        .map((b) => (b as { text: string }).text)
        .join("");
      const toolCalls = blocks
        .filter((b) => (b as { type?: string }).type === "tool_use")
        .map((b) => {
          const t = b as {
            id: string;
            name: string;
            input: Record<string, unknown>;
          };
          return {
            id: t.id,
            type: "function",
            function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) },
          };
        });
      const msg: Record<string, unknown> = {
        role: "assistant",
        content: text || null,
      };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      out.push(msg);
    } else {
      // user turn: either plain text or tool_result blocks.
      const results = blocks.filter(
        (b) => (b as { type?: string }).type === "tool_result",
      );
      if (results.length) {
        for (const r of results) {
          const rr = r as { tool_use_id?: string; content?: unknown };
          out.push({
            role: "tool",
            tool_call_id: rr.tool_use_id ?? "",
            content: summarizeToolContent(rr.content),
          });
        }
      } else {
        const text = blocks
          .filter((b) => (b as { type?: string }).type === "text")
          .map((b) => (b as { text: string }).text)
          .join("");
        out.push({ role: "user", content: text });
      }
    }
  }
  return out;
}

function summarizeToolContent(content: unknown): string {
  if (!Array.isArray(content)) return String(content ?? "");
  return content
    .map((b) => {
      const bb = b as { type?: string; text?: string };
      if (bb.type === "text") return bb.text ?? "";
      if (bb.type === "image") return "[image frame]";
      return "";
    })
    .join("\n");
}
