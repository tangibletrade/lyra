import type { ToolDef } from "../mcp/tools.js";
import { toolInputSchemaToJson } from "./zod-to-json.js";
import { setActiveProject } from "../mcp/helpers.js";
import { withMutationSourceKind } from "../mcp/mutation-context.js";
import type {
  ChatModelClient,
  ModelMessage,
  ModelTool,
  AssistantBlock,
} from "./model.js";

/**
 * The in-app chat agent loop. Mirrors the MCP loop but runs in-process: it
 * executes the SAME tool handlers (so every edit goes through `applyOps` and
 * broadcasts a WS `project:update` with source kind "chat" — the editor's
 * "Follow Claude" presence lights up live). It streams SSE events out via
 * `emit`, feeds tool results (and captureFrame images) back to the model, and
 * loops until the model ends its turn or the 25-iteration cap is hit.
 */

const MAX_ITERATIONS = 25;

/** Events emitted to the SSE sink (mirrors `event:` names in the stream). */
export type ChatEvent =
  | { type: "mode"; mode: string }
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; input: unknown }
  | {
      type: "toolResult";
      id: string;
      name: string;
      summary: string;
      isError: boolean;
      images: string[]; // base64 PNGs (captureFrame), for thumbnails
    }
  | { type: "done"; reason: string }
  | { type: "error"; message: string };

export interface RunChatLoopArgs {
  projectId: string;
  toolDefs: ToolDef[];
  client: ChatModelClient;
  model: string;
  system: string;
  /** Prior + current transcript (roles user/assistant). */
  messages: ModelMessage[];
  emit: (ev: ChatEvent) => void;
  signal: AbortSignal;
}

export interface RunChatLoopResult {
  /** The full assistant-side transcript produced this run (to persist). */
  produced: ModelMessage[];
  stopReason: string;
}

/** Build the Anthropic-style tools param from the shared tool defs. */
export function buildModelTools(toolDefs: ToolDef[]): ModelTool[] {
  return toolDefs.map((d) => ({
    name: d.name,
    description: d.config.description,
    input_schema: toolInputSchemaToJson(d.config.inputSchema) as Record<
      string,
      unknown
    >,
  }));
}

export async function runChatLoop(
  args: RunChatLoopArgs,
): Promise<RunChatLoopResult> {
  const { projectId, toolDefs, client, model, system, emit, signal } = args;

  // Bind the active project so tool handlers that omit projectId resolve to it,
  // and so the agent "never asks which project".
  setActiveProject(projectId);

  const tools = buildModelTools(toolDefs);
  const byName = new Map(toolDefs.map((d) => [d.name, d]));

  // Working transcript (mutated as the loop runs). `produced` accumulates the
  // new messages (assistant turns + tool_result user turns) for persistence.
  const messages: ModelMessage[] = [...args.messages];
  const produced: ModelMessage[] = [];

  let stopReason = "end_turn";

  for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
    if (signal.aborted) {
      stopReason = "aborted";
      break;
    }

    const turn = await client.run(
      { system, messages, tools, model, signal },
      (ev) => {
        if (signal.aborted) return;
        if (ev.type === "text_delta") emit({ type: "text", text: ev.text });
        else if (ev.type === "tool_use")
          emit({ type: "tool", id: ev.id, name: ev.name, input: ev.input });
      },
    );

    // Record the assistant turn.
    const assistantMsg: ModelMessage = { role: "assistant", content: turn.blocks };
    messages.push(assistantMsg);
    produced.push(assistantMsg);

    const toolUses = turn.blocks.filter(
      (b): b is Extract<AssistantBlock, { type: "tool_use" }> =>
        b.type === "tool_use",
    );

    if (turn.stopReason !== "tool_use" || toolUses.length === 0) {
      stopReason = turn.stopReason;
      break;
    }

    // Execute every requested tool, collecting tool_result blocks.
    const resultBlocks: unknown[] = [];
    for (const tu of toolUses) {
      if (signal.aborted) {
        stopReason = "aborted";
        break;
      }
      const def = byName.get(tu.name);
      let summary = "";
      let isError = false;
      const images: string[] = [];
      const contentBlocks: unknown[] = [];

      if (!def) {
        isError = true;
        summary = `UNKNOWN_TOOL: ${tu.name}`;
        contentBlocks.push({ type: "text", text: summary });
      } else {
        try {
          // Run the shared handler tagged as a "chat" mutation so the WS
          // broadcast source lights up the editor's "Follow Claude" presence.
          const res = await withMutationSourceKind("chat", () =>
            def.handler(tu.input ?? {}),
          );
          isError = res.isError === true;
          for (const block of res.content ?? []) {
            const b = block as { type?: string; text?: string; data?: string; mimeType?: string };
            if (b.type === "text" && typeof b.text === "string") {
              contentBlocks.push({ type: "text", text: b.text });
              summary += (summary ? "\n" : "") + b.text;
            } else if (b.type === "image" && typeof b.data === "string") {
              images.push(b.data);
              contentBlocks.push({
                type: "image",
                source: {
                  type: "base64",
                  media_type: b.mimeType ?? "image/png",
                  data: b.data,
                },
              });
            }
          }
          if (contentBlocks.length === 0) {
            contentBlocks.push({ type: "text", text: "(no output)" });
          }
        } catch (err) {
          isError = true;
          summary = err instanceof Error ? err.message : String(err);
          contentBlocks.push({ type: "text", text: summary });
        }
      }

      emit({
        type: "toolResult",
        id: tu.id,
        name: tu.name,
        summary: truncate(summary, 600),
        isError,
        images,
      });

      resultBlocks.push({
        type: "tool_result",
        tool_use_id: tu.id,
        is_error: isError,
        content: contentBlocks,
      });
    }

    if (signal.aborted) {
      stopReason = "aborted";
      break;
    }

    const toolResultMsg: ModelMessage = { role: "user", content: resultBlocks };
    messages.push(toolResultMsg);
    produced.push(toolResultMsg);

    if (iter === MAX_ITERATIONS - 1) stopReason = "max_iterations";
  }

  emit({ type: "done", reason: stopReason });
  return { produced, stopReason };
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
