"use client";
import { create } from "zustand";
import {
  chatApi,
  streamChat,
  type ChatStreamEvent,
  type PersistedMessage,
  ChatError,
} from "@/lib/chat-client";

/**
 * Chat drawer state: open/closed, the message list, the in-flight streaming
 * assistant turn, and the abort controller for the Stop button. Kept in its own
 * store (not the shared editor-store) to avoid clobbering concurrent edits.
 */

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
  summary?: string;
  isError?: boolean;
  images?: string[]; // base64 PNGs (captureFrame thumbnails)
  done: boolean;
}

export interface UiMessage {
  id: string;
  role: "user" | "assistant";
  /** Rendered markdown text (assistant) or plain text (user). */
  text: string;
  toolCalls: ToolCall[];
  streaming?: boolean;
}

/** Router mode the user picked ("auto" = let the engine heuristic decide). */
export type ModeSelection = "auto" | "edit" | "research" | "brand" | "design";

interface ChatState {
  open: boolean;
  projectId: string | null;
  messages: UiMessage[];
  busy: boolean;
  error: string | null;
  notConfigured: boolean;
  abort: AbortController | null;
  /** The mode selector value (default "auto" — heuristic routing). */
  modeSelection: ModeSelection;
  /** The mode the engine actually ran (from the SSE `mode` event). */
  activeMode: string | null;

  setOpen: (open: boolean) => void;
  toggle: () => void;
  setModeSelection: (mode: ModeSelection) => void;
  bind: (projectId: string) => void;
  loadHistory: () => Promise<void>;
  send: (text: string) => Promise<void>;
  stop: () => void;
  clear: () => Promise<void>;
  clearError: () => void;
}

let seq = 0;
const nextId = () => `m${Date.now()}_${seq++}`;

/** Flatten a persisted message's content into UI text + tool calls. */
function fromPersisted(m: PersistedMessage): UiMessage | null {
  if (typeof m.content === "string") {
    return { id: nextId(), role: m.role, text: m.content, toolCalls: [] };
  }
  if (!Array.isArray(m.content)) return null;
  const blocks = m.content as Array<Record<string, unknown>>;
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const b of blocks) {
    if (b.type === "text") text += (text ? "\n" : "") + String(b.text ?? "");
    else if (b.type === "tool_use")
      toolCalls.push({
        id: String(b.id),
        name: String(b.name),
        input: b.input,
        done: true,
      });
  }
  // tool_result-only user turns carry no visible text — skip them in the UI.
  if (m.role === "user" && !text && toolCalls.length === 0) return null;
  return { id: nextId(), role: m.role, text, toolCalls };
}

export const useChatStore = create<ChatState>((set, get) => ({
  open: false,
  projectId: null,
  messages: [],
  busy: false,
  error: null,
  notConfigured: false,
  abort: null,
  modeSelection: "auto",
  activeMode: null,

  setOpen: (open) => set({ open }),
  toggle: () => set((s) => ({ open: !s.open })),
  setModeSelection: (modeSelection) => set({ modeSelection }),

  bind: (projectId) => {
    if (get().projectId === projectId) return;
    set({ projectId, messages: [] });
    void get().loadHistory();
  },

  loadHistory: async () => {
    const { projectId } = get();
    if (!projectId) return;
    try {
      const { messages } = await chatApi.getHistory(projectId);
      const ui = messages
        .map(fromPersisted)
        .filter((m): m is UiMessage => m !== null);
      set({ messages: ui });
    } catch {
      /* history is best-effort */
    }
  },

  send: async (raw) => {
    const text = raw.trim();
    const { projectId, busy } = get();
    if (!text || !projectId || busy) return;

    const userMsg: UiMessage = {
      id: nextId(),
      role: "user",
      text,
      toolCalls: [],
    };
    const assistantMsg: UiMessage = {
      id: nextId(),
      role: "assistant",
      text: "",
      toolCalls: [],
      streaming: true,
    };
    set((s) => ({
      messages: [...s.messages, userMsg, assistantMsg],
      busy: true,
      error: null,
      notConfigured: false,
    }));

    const patchAssistant = (fn: (m: UiMessage) => UiMessage) =>
      set((s) => ({
        messages: s.messages.map((m) => (m.id === assistantMsg.id ? fn(m) : m)),
      }));

    // Build the wire transcript: prior turns (excluding the just-added empty
    // assistant) as plain user/assistant text, plus the new user message.
    const priorPairs = get()
      .messages.filter(
        (m) => m.id !== assistantMsg.id && m.id !== userMsg.id && m.text,
      )
      .map((m) => ({ role: m.role, content: m.text }));
    const wire = [...priorPairs, { role: "user", content: text }];

    const abort = new AbortController();
    set({ abort });

    const onEvent = (ev: ChatStreamEvent) => {
      switch (ev.type) {
        case "mode":
          set({ activeMode: ev.mode });
          break;
        case "text":
          patchAssistant((m) => ({ ...m, text: m.text + ev.text }));
          break;
        case "tool":
          patchAssistant((m) => ({
            ...m,
            toolCalls: [
              ...m.toolCalls,
              { id: ev.id, name: ev.name, input: ev.input, done: false },
            ],
          }));
          break;
        case "toolResult":
          patchAssistant((m) => ({
            ...m,
            toolCalls: m.toolCalls.map((t) =>
              t.id === ev.id
                ? {
                    ...t,
                    summary: ev.summary,
                    isError: ev.isError,
                    images: ev.images,
                    done: true,
                  }
                : t,
            ),
          }));
          break;
        case "error":
          set({ error: ev.message });
          break;
        case "done":
          break;
      }
    };

    const sel = get().modeSelection;
    try {
      await streamChat(
        projectId,
        wire,
        onEvent,
        abort.signal,
        sel === "auto" ? undefined : sel,
      );
    } catch (err) {
      if (err instanceof ChatError && err.code === "NOT_CONFIGURED") {
        set({ notConfigured: true, error: err.message });
      } else if (!abort.signal.aborted) {
        set({ error: err instanceof Error ? err.message : "Chat failed" });
      }
    } finally {
      patchAssistant((m) => ({ ...m, streaming: false }));
      set({ busy: false, abort: null });
    }
  },

  stop: () => {
    const { abort } = get();
    abort?.abort();
    set({ busy: false, abort: null });
    set((s) => ({
      messages: s.messages.map((m) =>
        m.streaming ? { ...m, streaming: false } : m,
      ),
    }));
  },

  clear: async () => {
    const { projectId } = get();
    set({ messages: [], error: null, notConfigured: false });
    if (projectId) await chatApi.clearHistory(projectId).catch(() => {});
  },

  clearError: () => set({ error: null }),
}));
