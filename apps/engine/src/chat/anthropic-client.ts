import Anthropic from "@anthropic-ai/sdk";
import type {
  ChatModelClient,
  ModelRequest,
  ModelStreamEvent,
  ModelTurn,
  AssistantBlock,
} from "./model.js";

/**
 * Anthropic-backed model client. Uses the Messages streaming API so text deltas
 * arrive live; assembles the final assistant turn (text + tool_use blocks) from
 * the completed message. Aborts the underlying request when the signal fires.
 */
export function createAnthropicClient(apiKey: string): ChatModelClient {
  const anthropic = new Anthropic({ apiKey });

  return {
    async run(
      req: ModelRequest,
      onEvent: (ev: ModelStreamEvent) => void,
    ): Promise<ModelTurn> {
      const stream = anthropic.messages.stream(
        {
          model: req.model,
          max_tokens: 4096,
          system: req.system,
          // Our transcript already matches the Anthropic content shape.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          messages: req.messages as any,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          tools: req.tools as any,
        },
        { signal: req.signal },
      );

      stream.on("text", (delta: string) => {
        onEvent({ type: "text_delta", text: delta });
      });

      const final = await stream.finalMessage();

      const blocks: AssistantBlock[] = [];
      for (const block of final.content) {
        if (block.type === "text") {
          blocks.push({ type: "text", text: block.text });
        } else if (block.type === "tool_use") {
          const b = block as {
            id: string;
            name: string;
            input: Record<string, unknown>;
          };
          blocks.push({
            type: "tool_use",
            id: b.id,
            name: b.name,
            input: (b.input ?? {}) as Record<string, unknown>,
          });
          onEvent({
            type: "tool_use",
            id: b.id,
            name: b.name,
            input: (b.input ?? {}) as Record<string, unknown>,
          });
        }
      }

      const stopReason =
        final.stop_reason === "tool_use"
          ? "tool_use"
          : final.stop_reason === "max_tokens"
            ? "max_tokens"
            : final.stop_reason === "end_turn"
              ? "end_turn"
              : "other";

      return { blocks, stopReason };
    },
  };
}
