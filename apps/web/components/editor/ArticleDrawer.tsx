"use client";
import * as React from "react";
import { X, Copy, Check, RefreshCw, Loader2, PenLine } from "lucide-react";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";
import {
  chatApi,
  ChatError,
  type ArticleTone,
  type ArticleLength,
} from "@/lib/chat-client";
import { cn } from "@/lib/utils";

/**
 * Wave 8 (Agent G) LinkedIn article writer drawer. Tone + length pickers, a
 * Generate button (with loading state), an editable markdown result textarea,
 * Copy, and Regenerate. Calls POST /api/projects/:id/write-article, which
 * reuses the Wave 7 chat model client. NOT_CONFIGURED surfaces as a helpful
 * inline message.
 */

const TONES: Array<{ id: ArticleTone; label: string }> = [
  { id: "professional", label: "Professional" },
  { id: "casual", label: "Casual" },
  { id: "thought-leader", label: "Thought leader" },
];

const LENGTHS: Array<{ id: ArticleLength; label: string; hint: string }> = [
  { id: "post", label: "Post", hint: "~150 words" },
  { id: "article", label: "Article", hint: "~500 words" },
];

export function ArticleDrawer({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const [tone, setTone] = React.useState<ArticleTone>("professional");
  const [length, setLength] = React.useState<ArticleLength>("post");
  const [markdown, setMarkdown] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [hasGenerated, setHasGenerated] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const generate = async () => {
    if (!projectId || loading) return;
    setLoading(true);
    setError(null);
    try {
      const res = await chatApi.writeArticle(projectId, { tone, length });
      setMarkdown(res.markdown);
      setHasGenerated(true);
    } catch (e) {
      if (e instanceof ChatError && e.code === "NOT_CONFIGURED") {
        setError(
          "No chat model configured. Add an API key in the AI Copilot settings (or set ANTHROPIC_API_KEY) to generate articles.",
        );
      } else {
        setError(e instanceof Error ? e.message : "Generation failed");
      }
    } finally {
      setLoading(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Copy failed");
    }
  };

  if (!open) return null;

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/40"
        onMouseDown={onClose}
        aria-hidden
      />
      <aside className="fixed inset-y-0 right-0 z-50 flex w-[420px] max-w-[92vw] flex-col border-l border-line-0 bg-bg-1 shadow-float">
        <div className="flex items-center justify-between border-b border-line-0 px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-ink-0">
            <PenLine className="h-4 w-4 text-accent" />
            LinkedIn Article
          </div>
          <button
            onClick={onClose}
            className="text-ink-1 transition-colors hover:text-ink-0"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          {/* tone picker */}
          <div>
            <div className="micro-label mb-1.5">
              Tone
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {TONES.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTone(t.id)}
                  className={cn(
                    "rounded-control border px-2 py-1.5 text-[12px] font-medium transition-colors duration-[120ms] ease-out",
                    tone === t.id
                      ? "border-accent bg-accent-dim text-accent"
                      : "border-line-0 bg-bg-2 text-ink-1 hover:border-line-1",
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {/* length picker */}
          <div>
            <div className="micro-label mb-1.5">
              Length
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {LENGTHS.map((l) => (
                <button
                  key={l.id}
                  onClick={() => setLength(l.id)}
                  className={cn(
                    "flex flex-col rounded-control border px-3 py-1.5 text-left transition-colors duration-[120ms] ease-out",
                    length === l.id
                      ? "border-accent bg-accent-dim"
                      : "border-line-0 bg-bg-2 hover:border-line-1",
                  )}
                >
                  <span
                    className={cn(
                      "text-[12px] font-medium",
                      length === l.id ? "text-accent" : "text-ink-1",
                    )}
                  >
                    {l.label}
                  </span>
                  <span className="text-[11px] text-ink-2">{l.hint}</span>
                </button>
              ))}
            </div>
          </div>

          {/* generate / regenerate */}
          <button
            onClick={generate}
            disabled={loading || !projectId}
            className="flex items-center justify-center gap-2 rounded-control bg-accent px-3 py-2 text-[13px] font-semibold text-accent-ink transition-colors duration-[120ms] ease-out hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Generating…
              </>
            ) : hasGenerated ? (
              <>
                <RefreshCw className="h-4 w-4" /> Regenerate
              </>
            ) : (
              <>
                <PenLine className="h-4 w-4" /> Generate
              </>
            )}
          </button>

          {error && (
            <div className="rounded-card border border-warn bg-warn/10 px-3 py-2 text-[12px] leading-relaxed text-warn">
              {error}
            </div>
          )}

          {/* editable result */}
          {(hasGenerated || markdown) && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="micro-label">
                  Result (editable)
                </span>
                <button
                  onClick={copy}
                  className="flex items-center gap-1 text-[11px] text-ink-1 transition-colors hover:text-ink-0"
                >
                  {copied ? (
                    <>
                      <Check className="h-3 w-3 text-accent" /> Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" /> Copy
                    </>
                  )}
                </button>
              </div>
              <textarea
                value={markdown}
                onChange={(e) => setMarkdown(e.target.value)}
                spellCheck={false}
                className="min-h-[280px] flex-1 resize-none rounded-card border border-line-0 bg-bg-0 p-3 font-mono text-[12px] leading-relaxed text-ink-0 outline-none focus:border-accent"
                placeholder="Your generated article will appear here…"
              />
            </div>
          )}

          {!hasGenerated && !markdown && !error && (
            <p className="text-[12px] leading-relaxed text-ink-2">
              Turn this project&apos;s video into a LinkedIn post or article. We
              use the timeline transcript, content tags, and title to draft a
              hook, narrative, key takeaways, a call-to-action, and hashtags.
            </p>
          )}
        </div>
      </aside>
    </>
  );
}
