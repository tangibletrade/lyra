"use client";
import * as React from "react";
import { X, MessageSquare, Check, CircleDot } from "lucide-react";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";
import { engine } from "@/lib/engine-client";
import { Timecode } from "@/components/ui/timecode";
import { cn } from "@/lib/utils";

/**
 * Wave 13V — in-editor review comments drawer. Lists every comment collected
 * across the project's share links. Clicking a comment's timestamp jumps the
 * playhead there (jump-to-time = setPlayhead). Comments arrive live over WS.
 *
 * Resolving here goes through the same public PATCH endpoint (owner is on the
 * link too); simple by design.
 */
export function CommentsDrawer({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const comments = useEditorStore((s) => s.reviewComments);
  const loadReviewComments = useEditorStore((s) => s.loadReviewComments);
  const upsertReviewComment = useEditorStore((s) => s.upsertReviewComment);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const fps = useEditorStore((s) => s.project?.fps ?? 30);
  const [showResolved, setShowResolved] = React.useState(true);

  React.useEffect(() => {
    if (open) void loadReviewComments();
  }, [open, loadReviewComments]);

  const shown = showResolved ? comments : comments.filter((c) => !c.resolved);
  const openCount = comments.filter((c) => !c.resolved).length;

  const toggleResolved = async (
    token: string,
    id: string,
    resolved: boolean,
  ) => {
    try {
      const res = await engine.resolveReviewComment(token, id, resolved);
      upsertReviewComment(res.comment);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn’t update");
    }
  };

  if (!open) return null;

  return (
    <aside className="flex h-full w-80 shrink-0 flex-col border-l border-line-0 bg-bg-1">
      <header className="flex h-10 shrink-0 items-center justify-between border-b border-line-0 px-3">
        <div className="flex items-center gap-2">
          <MessageSquare className="h-3.5 w-3.5 text-ink-1" />
          <span className="text-[13px] font-semibold text-ink-0">Comments</span>
          {openCount > 0 && (
            <span className="rounded-full bg-accent-dim px-1.5 text-[11px] font-mono text-accent">
              {openCount}
            </span>
          )}
        </div>
        <button
          onClick={onClose}
          className="rounded-control text-ink-2 transition-colors hover:text-ink-0"
          aria-label="Close comments"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      <div className="flex items-center justify-between border-b border-line-0 px-3 py-1.5">
        <span className="micro-label">
          {comments.length} total
        </span>
        <label className="flex items-center gap-1.5 text-[11px] text-ink-2">
          <input
            type="checkbox"
            checked={showResolved}
            onChange={(e) => setShowResolved(e.target.checked)}
            className="accent-[var(--accent)]"
          />
          Show resolved
        </label>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {shown.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-ink-2">
            No comments yet. Share a review link from the top bar — feedback
            lands here in real time.
          </div>
        ) : (
          <ul className="divide-y divide-line-0">
            {shown.map((c) => (
              <li
                key={c.id}
                className={cn(
                  "px-3 py-2.5 transition-colors hover:bg-bg-2",
                  c.resolved && "opacity-55",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    onClick={() => setPlayhead(c.t)}
                    className="flex items-center gap-1.5 text-accent transition-colors hover:brightness-110"
                    title="Jump to this time"
                  >
                    <Timecode seconds={c.t} fps={fps} className="text-[12px]" />
                  </button>
                  <button
                    onClick={() =>
                      void toggleResolved(c.shareToken, c.id, !c.resolved)
                    }
                    className={cn(
                      "flex items-center gap-1 rounded-control px-1.5 py-0.5 text-[11px] transition-colors",
                      c.resolved
                        ? "text-accent hover:bg-accent-dim"
                        : "text-ink-2 hover:bg-bg-3 hover:text-ink-0",
                    )}
                    title={c.resolved ? "Mark unresolved" : "Mark resolved"}
                  >
                    {c.resolved ? (
                      <>
                        <Check className="h-3 w-3" /> Resolved
                      </>
                    ) : (
                      <>
                        <CircleDot className="h-3 w-3" /> Open
                      </>
                    )}
                  </button>
                </div>
                <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-ink-0">
                  {c.body}
                </p>
                <div className="mt-1 text-[11px] text-ink-2">
                  {c.author || "Anonymous"}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
