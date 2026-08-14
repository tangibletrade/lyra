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
  const modeSelection = useChatStore((s) => s.modeSelection);
  const setModeSelection = useChatStore((s) => s.setModeSelection);
  const activeMode = useChatStore((s) => s.activeMode);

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
    // Mobile: full-screen overlay (a 360px column doesn't fit a phone).
    // Desktop (md+): the original in-flow right column, unchanged.
    <aside className="surface-panel fixed inset-0 z-[70] flex h-[100dvh] w-full shrink-0 flex-col border-l border-line-1 bg-bg-2 pb-[env(safe-area-inset-bottom,0px)] pt-[env(safe-area-inset-top,0px)] shadow-[-14px_0_36px_-12px_#000c] md:relative md:inset-auto md:z-20 md:h-full md:w-[360px] md:p-0">
      {/* Header — violet-tinted (Claude identity) */}
      <div className="hi-edge flex h-12 shrink-0 items-center justify-between border-b border-line-1 bg-ai-soft px-3.5">
        <div className="flex items-center gap-1.5 text-sm font-semibold text-ink-0">
          <Sparkles className="h-4 w-4 text-ai" /> AI Copilot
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
            <Sparkles className="h-8 w-8 text-ink-2" />
            <p className="text-sm text-ink-2">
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
                  className="rounded-full border border-line-1 px-3 py-1.5 text-xs text-ink-1 hover:border-ai hover:text-ai"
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
                <div className="max-w-[85%] whitespace-pre-wrap rounded-card bg-bg-3 px-3 py-2 text-[13px] text-ink-0">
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
                  <div className="flex items-center gap-1.5 text-xs text-ink-2">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ai" />
                    Thinking…
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        {error && (
          <div className="flex items-start gap-2 rounded-card border border-warn/50 bg-warn/10 p-2 text-[12px] text-warn">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="space-y-1">
              <div>{error}</div>
              {notConfigured && (
                <button
                  onClick={() => setSettingsOpen(true)}
                  className="font-medium text-warn underline"
                >
                  Open chat settings to add an API key
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Input */}
      <div className="shrink-0 border-t border-line-0 p-2.5">
        {/* M2 router: mode selector (Auto = keyword heuristic) + active chip. */}
        <div className="mb-1.5 flex items-center gap-2 px-0.5 text-[11px] text-ink-2">
          <label htmlFor="chat-mode" className="shrink-0">
            Mode
          </label>
          <select
            id="chat-mode"
            value={modeSelection}
            onChange={(e) =>
              setModeSelection(e.target.value as typeof modeSelection)
            }
            className="rounded-md border border-line-1 bg-bg-2 px-1.5 py-0.5 text-[11px] text-ink-1 outline-none focus:border-accent"
          >
            <option value="auto">Auto</option>
            <option value="edit">Edit</option>
            <option value="research">Research</option>
            <option value="brand">Brand</option>
            <option value="design">Design</option>
          </select>
          {modeSelection === "auto" && activeMode && (
            <span className="rounded-full bg-ai-soft px-2 py-0.5 text-ai">
              {activeMode} mode
            </span>
          )}
        </div>
        <div className="flex items-end gap-2 rounded-card border border-line-1 bg-bg-2 p-1.5 focus-within:border-accent">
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
            className="max-h-32 min-h-[28px] flex-1 resize-none bg-transparent px-1.5 py-1 text-[13px] text-ink-0 outline-none placeholder:text-ink-2"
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
