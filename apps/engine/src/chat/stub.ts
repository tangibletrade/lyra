import type {
  ChatModelClient,
  ModelRequest,
  ModelStreamEvent,
  ModelTurn,
} from "./model.js";

/**
 * A scripted, deterministic model client for tests (activated by
 * LYRA_CHAT_STUB=1). It ignores the actual prompt and plays a fixed two-turn
 * script: turn 1 emits a line of text then a `tool_use` for `addText`; turn 2
 * (after the tool_result comes back) emits a closing line and ends. This
 * exercises the full loop — text → tool → toolResult → done — and creates a
 * real text item in the project, with the WS broadcast carrying source "chat".
 *
 * The `addText` args are read from LYRA_CHAT_STUB_TEXT (default "Hello from
 * chat") so the verifier can assert the exact item was created.
 */
export function createStubClient(): ChatModelClient {
  const text = process.env.LYRA_CHAT_STUB_TEXT || "Hello from chat";

  return {
    async run(
      req: ModelRequest,
      onEvent: (ev: ModelStreamEvent) => void,
    ): Promise<ModelTurn> {
      // Stateless: if the last message already carries a tool_result, this is
      // the closing turn; otherwise emit the first (tool-using) turn.
      const last = req.messages[req.messages.length - 1];
      const isFollowUp =
        last?.role === "user" &&
        Array.isArray(last.content) &&
        (last.content as Array<{ type?: string }>).some(
          (b) => b.type === "tool_result",
        );
      if (!isFollowUp) {
        const msg = "Adding a title now.";
        for (const piece of chunk(msg)) {
          onEvent({ type: "text_delta", text: piece });
        }
        const input = { text, start: 0, end: 3 };
        onEvent({ type: "tool_use", id: "stub_tool_1", name: "addText", input });
        return {
          blocks: [
            { type: "text", text: msg },
            { type: "tool_use", id: "stub_tool_1", name: "addText", input },
          ],
          stopReason: "tool_use",
        };
      }
      const done = "Done — added the title.";
      onEvent({ type: "text_delta", text: done });
      return { blocks: [{ type: "text", text: done }], stopReason: "end_turn" };
    },
  };
}

function chunk(s: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += 6) out.push(s.slice(i, i + 6));
  return out;
}
