import type {
  ChatModelClient,
  ModelRequest,
  ModelStreamEvent,
  ModelTurn,
  ModelMessage,
  AssistantBlock,
} from "./model.js";

/**
 * Ollama-backed model client (fallback when no Anthropic key is set). Talks to
 * `<base>/api/chat` with tool support (llama3.1+). Ollama's message shape is
 * flatter than Anthropic's content-block model, so we translate: our
 * tool_use/tool_result/image blocks map to Ollama `tool_calls` / `role:"tool"`
 * messages (images are described textually — most local models are text-only).
 * Non-streaming per turn; the whole assistant text is emitted as one delta.
 */
export function createOllamaClient(
  baseUrl: string,
  defaultModel: string,
): ChatModelClient {
  const base = baseUrl.replace(/\/$/, "");

  return {
    async run(
      req: ModelRequest,
      onEvent: (ev: ModelStreamEvent) => void,
    ): Promise<ModelTurn> {
      const messages = toOllamaMessages(req.system, req.messages);
      const tools = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.input_schema,
        },
      }));

      const res = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: req.model || defaultModel,
          messages,
          tools,
          stream: false,
        }),
        signal: req.signal,
      });
      if (!res.ok) {
        throw new Error(`OLLAMA_ERROR: ${res.status} ${await res.text()}`);
      }
      const data = (await res.json()) as {
        message?: {
          content?: string;
          tool_calls?: Array<{
            function: { name: string; arguments: Record<string, unknown> };
          }>;
        };
      };

      const blocks: AssistantBlock[] = [];
      const text = data.message?.content ?? "";
      if (text) {
        onEvent({ type: "text_delta", text });
        blocks.push({ type: "text", text });
      }
      const calls = data.message?.tool_calls ?? [];
      calls.forEach((c, i) => {
        const id = `ollama_${Date.now()}_${i}`;
        const input = (c.function.arguments ?? {}) as Record<string, unknown>;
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

/** Flatten our content-block transcript into Ollama's message list. */
function toOllamaMessages(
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
          const t = b as { name: string; input: Record<string, unknown> };
          return { function: { name: t.name, arguments: t.input } };
        });
      const msg: Record<string, unknown> = { role: "assistant", content: text };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      out.push(msg);
    } else {
      // user turn: either plain text or tool_result blocks.
      const results = blocks.filter(
        (b) => (b as { type?: string }).type === "tool_result",
      );
      if (results.length) {
        for (const r of results) {
          const rr = r as { content?: unknown };
          out.push({ role: "tool", content: summarizeToolContent(rr.content) });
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
