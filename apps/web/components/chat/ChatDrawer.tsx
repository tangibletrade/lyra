"use client";
import * as React from "react";
import {
  Sparkles,
  X,
  Settings2,
  Square,
  ArrowUp,
  Trash2,
  AlertCircle,
} from "lucide-react";
import { useEditorStore } from "@/state/editor-store";
import { Button } from "@/components/ui/button";
import { Markdown } from "./markdown";
import { ToolChip } from "./ToolChip";
import { ChatSettingsDialog } from "./ChatSettingsDialog";
import { useChatStore } from "./chat-store";

const SUGGESTED = [
  "Put together a rough cut",
  "Add captions",
  "Find the best moments",
];

/**
 * Right-side AI chat drawer. Streams the agent loop over SSE, renders assistant
 * markdown + collapsible tool chips (with captureFrame thumbnails), and drives
 * the same tool registry as the MCP server — so edits appear live in the
 * timeline. Toggle with the TopBar button or the `C` key.
 */
export function ChatDrawer() {
  const projectId = useEditorStore((s) => s.projectId);
  const open = useChatStore((s) => s.open);
  const setOpen = useChatStore((s) => s.setOpen);
  const bind = useChatStore((s) => s.bind);
  const messages = useChatStore((s) => s.messages);
  const busy = useChatStore((s) => s.busy);
  const error = useChatStore((s) => s.error);
  const notConfigured = useChatStore((s) => s.notConfigured);
  const send = useChatStore((s) => s.send);
  const stop = useChatStore((s) => s.stop);
  const clear = useChatStore((s) => s.clear);

  const [input, setInput] = React.useState("");
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement>(null);

  // Bind history to the current project.
  React.useEffect(() => {
    if (projectId) bind(projectId);
  }, [projectId, bind]);

  // Keyboard: `C` toggles the drawer (ignored while typing).
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing =
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.tagName === "SELECT" ||
          t.isContentEditable);
      if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "c" || e.key === "C") {
        e.preventDefault();
        useChatStore.getState().toggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Auto-scroll to the newest content.
  React.useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const submit = () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    void send(text);
  };

  if (!open) return null;

  return (
    <aside className="flex h-full w-[360px] shrink-0 flex-col border-l border-zinc-800 bg-zinc-900">
      {/* Header */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-zinc-800 px-3">
        <div className="flex items-center gap-1.5 text-sm font-semibold text-zinc-100">
          <Sparkles className="h-4 w-4 text-violet-400" /> AI Copilot
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            title="Clear chat"
            onClick={() => void clear()}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            title="Chat settings"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings2 className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            title="Close (C)"
            onClick={() => setOpen(false)}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Messages */}
      <div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {messages.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <Sparkles className="h-8 w-8 text-zinc-700" />
            <p className="text-sm text-zinc-500">
              Ask the copilot to edit this project.
            </p>
            <div className="flex flex-col gap-1.5">
              {SUGGESTED.map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    if (busy) return;
                    void send(s);
                  }}
                  className="rounded-full border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:border-violet-500 hover:text-violet-200"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id}>
            {m.role === "user" ? (
              <div className="flex justify-end">
                <div className="max-w-[85%] whitespace-pre-wrap rounded-lg bg-violet-600/90 px-3 py-2 text-[13px] text-white">
                  {m.text}
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {m.toolCalls.map((call) => (
                  <ToolChip key={call.id} call={call} />
                ))}
                {m.text && <Markdown text={m.text} />}
                {m.streaming && !m.text && m.toolCalls.length === 0 && (
                  <div className="flex items-center gap-1.5 text-xs text-zinc-500">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" />
                    Thinking…
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        {error && (
          <div className="flex items-start gap-2 rounded-md border border-amber-900/50 bg-amber-950/30 p-2 text-[12px] text-amber-200">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="space-y-1">
              <div>{error}</div>
              {notConfigured && (
                <button
                  onClick={() => setSettingsOpen(true)}
                  className="font-medium text-amber-100 underline"
                >
                  Open chat settings to add an API key
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Input */}
      <div className="shrink-0 border-t border-zinc-800 p-2.5">
        <div className="flex items-end gap-2 rounded-lg border border-zinc-700 bg-zinc-950 p-1.5 focus-within:border-violet-500">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            rows={1}
            placeholder="Ask the copilot… (Enter to send, Shift+Enter for newline)"
            className="max-h-32 min-h-[28px] flex-1 resize-none bg-transparent px-1.5 py-1 text-[13px] text-zinc-100 outline-none placeholder:text-zinc-600"
          />
          {busy ? (
            <Button variant="destructive" size="icon" title="Stop" onClick={stop}>
              <Square className="h-3.5 w-3.5" />
            </Button>
          ) : (
            <Button
              variant="primary"
              size="icon"
              title="Send"
              onClick={submit}
              disabled={!input.trim()}
            >
              <ArrowUp className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      <ChatSettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />
    </aside>
  );
}
