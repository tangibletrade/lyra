/**
 * Provider-agnostic chat model contract. The agent loop (loop.ts) talks only to
 * this interface, so Anthropic, Ollama, and a stubbed test client are
 * interchangeable. One turn = one call to `run`, which streams events and
 * resolves with the assistant message to append to the transcript.
 */

/** A content block in an assistant message. */
export type AssistantBlock =
  | { type: "text"; text: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    };

/** A tool definition passed to the model (JSON-schema input). */
export interface ModelTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** A message in the transcript sent to the model. */
export interface ModelMessage {
  role: "user" | "assistant";
  // string OR a content-block array (text / tool_use / tool_result / image).
  content: unknown;
}

export interface ModelRequest {
  system: string;
  messages: ModelMessage[];
  tools: ModelTool[];
  model: string;
  signal?: AbortSignal;
}

/** Streaming events emitted while a turn is produced. */
export type ModelStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/** The result of one model turn. */
export interface ModelTurn {
  blocks: AssistantBlock[];
  /** "tool_use" → the loop must run tools and continue; "end_turn" → done. */
  stopReason: "tool_use" | "end_turn" | "max_tokens" | "other";
}

export interface ChatModelClient {
  /**
   * Run one turn. Emits streaming events via `onEvent` (text deltas + tool_use
   * blocks as they arrive) and resolves with the full assistant turn.
   */
  run(
    req: ModelRequest,
    onEvent: (ev: ModelStreamEvent) => void,
  ): Promise<ModelTurn>;
}
