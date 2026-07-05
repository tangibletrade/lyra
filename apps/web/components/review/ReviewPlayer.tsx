"use client";
import * as React from "react";
import {
  Loader2,
  Send,
  Check,
  CircleDot,
  MessageSquarePlus,
} from "lucide-react";
import { toast } from "sonner";
import {
  engine,
  type ReviewMeta,
  type ReviewComment,
} from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { Timecode } from "@/components/ui/timecode";
import { cn } from "@/lib/utils";

/**
 * Wave 13V — public review player. Plain <video> on the rendered MP4 (Range-
 * served by the engine's /media route), a timestamped comment rail (click a
 * timestamp to seek), an add-comment form pinned to the current playhead, and a
 * "processing" state that polls while the export renders.
 *
 * No editor chrome, no auth — the token in the URL is the secret. Dark identity
 * per DESIGN-SPEC (phosphor accent, Plex faces via the root layout).
 */

const NAME_KEY = "lyra.reviewName";

export function ReviewPlayer({
  token,
  initial,
}: {
  token: string;
  initial: ReviewMeta;
}) {
  const [meta, setMeta] = React.useState<ReviewMeta>(initial);
  const [comments, setComments] = React.useState<ReviewComment[]>(
    initial.comments,
  );
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const [current, setCurrent] = React.useState(0);
  const fps = meta.fps || 30;

  const exp = meta.export;
  const ready = exp.status === "done" && exp.outputUrl;
  const videoUrl = ready ? absoluteUrl(exp.outputUrl) : undefined;

  // Poll export status while it renders.
  React.useEffect(() => {
    if (ready || exp.status === "error" || exp.status === "none") return;
    const id = window.setInterval(async () => {
      try {
        const next = await engine.getReview(token);
        setMeta(next);
        setComments(next.comments);
        if (next.export.status === "done" || next.export.status === "error") {
          window.clearInterval(id);
        }
      } catch {
        /* transient — keep polling */
      }
    }, 2000);
    return () => window.clearInterval(id);
  }, [token, ready, exp.status]);

  const seekTo = (t: number) => {
    const v = videoRef.current;
    if (v) {
      v.currentTime = t;
      void v.play().catch(() => {});
    }
    setCurrent(t);
  };

  const refreshComments = React.useCallback(async () => {
    try {
      const next = await engine.getReview(token);
      setComments(next.comments);
    } catch {
      /* ignore */
    }
  }, [token]);

  const addComment = async (author: string, body: string) => {
    const res = await engine.postReviewComment(token, {
      author,
      t: current,
      body,
    });
    setComments((prev) =>
      [...prev, res.comment].sort((a, b) => a.t - b.t),
    );
  };

  const toggleResolved = async (c: ReviewComment) => {
    try {
      const res = await engine.resolveReviewComment(token, c.id, !c.resolved);
      setComments((prev) =>
        prev.map((x) => (x.id === res.comment.id ? res.comment : x)),
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn’t update");
    }
  };

  return (
    <div className="mx-auto flex min-h-screen max-w-6xl flex-col gap-4 p-4 md:flex-row md:p-6">
      {/* Player column */}
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <header className="flex items-center justify-between">
          <div className="min-w-0">
            <div className="micro-label">Review</div>
            <h1 className="truncate text-lg font-semibold text-ink-0">
              {meta.projectName}
            </h1>
          </div>
          <span className="text-[11px] text-ink-2">
            {comments.filter((c) => !c.resolved).length} open ·{" "}
            {comments.length} total
          </span>
        </header>

        <div className="overflow-hidden rounded-card border border-line-1 bg-black">
          {ready && videoUrl ? (
            <video
              ref={videoRef}
              src={videoUrl}
              controls
              playsInline
              className="aspect-video w-full bg-black"
              onTimeUpdate={(e) =>
                setCurrent((e.target as HTMLVideoElement).currentTime)
              }
            />
          ) : (
            <ProcessingState status={exp.status} progress={exp.progress} error={exp.error} />
          )}
        </div>

        {ready && (
          <div className="flex items-center gap-2 text-xs text-ink-2">
            <span>Playhead</span>
            <Timecode seconds={current} fps={fps} className="text-ink-1" />
          </div>
        )}
      </div>

      {/* Comment rail */}
      <aside className="flex w-full shrink-0 flex-col rounded-card border border-line-0 bg-bg-1 md:w-80">
        <div className="border-b border-line-0 px-3 py-2.5">
          <div className="micro-label">Comments</div>
        </div>

        <div className="max-h-[52vh] min-h-0 flex-1 overflow-y-auto md:max-h-none">
          {comments.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-ink-2">
              No comments yet. Scrub to a moment and leave the first note.
            </div>
          ) : (
            <ul className="divide-y divide-line-0">
              {comments.map((c) => (
                <li
                  key={c.id}
                  className={cn(
                    "px-3 py-2.5 transition-colors hover:bg-bg-2",
                    c.resolved && "opacity-55",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      onClick={() => seekTo(c.t)}
                      disabled={!ready}
                      className="flex items-center gap-1 text-accent transition-colors hover:brightness-110 disabled:opacity-40"
                      title="Seek to this time"
                    >
                      <Timecode seconds={c.t} fps={fps} className="text-[12px]" />
                    </button>
                    <button
                      onClick={() => void toggleResolved(c)}
                      className={cn(
                        "flex items-center gap-1 rounded-control px-1.5 py-0.5 text-[11px] transition-colors",
                        c.resolved
                          ? "text-accent hover:bg-accent-dim"
                          : "text-ink-2 hover:bg-bg-3 hover:text-ink-0",
                      )}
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

        {meta.allowComments ? (
          <AddCommentForm
            current={current}
            fps={fps}
            disabled={!ready}
            onSubmit={addComment}
            onError={refreshComments}
          />
        ) : (
          <div className="border-t border-line-0 px-3 py-3 text-center text-[11px] text-ink-2">
            Comments are disabled for this link.
          </div>
        )}
      </aside>
    </div>
  );
}

function ProcessingState({
  status,
  progress,
  error,
}: {
  status: ReviewMeta["export"]["status"];
  progress: number;
  error?: string;
}) {
  if (status === "error") {
    return (
      <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 text-center">
        <p className="text-sm text-danger">Rendering failed</p>
        {error && <p className="max-w-sm text-xs text-ink-2">{error}</p>}
      </div>
    );
  }
  return (
    <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 text-center">
      <Loader2 className="h-6 w-6 animate-spin text-accent" />
      <p className="text-sm text-ink-1">Preparing the video…</p>
      <div className="h-1 w-40 overflow-hidden rounded-full bg-bg-2">
        <div
          className="h-full bg-accent transition-all duration-300"
          style={{ width: `${Math.round(Math.max(0.03, progress) * 100)}%` }}
        />
      </div>
      <p className="font-mono text-[11px] tabular-nums text-ink-2">
        {status === "queued" ? "queued" : `${Math.round(progress * 100)}%`}
      </p>
    </div>
  );
}

function AddCommentForm({
  current,
  fps,
  disabled,
  onSubmit,
  onError,
}: {
  current: number;
  fps: number;
  disabled: boolean;
  onSubmit: (author: string, body: string) => Promise<void>;
  onError: () => void;
}) {
  const [name, setName] = React.useState("");
  const [body, setBody] = React.useState("");
  const [sending, setSending] = React.useState(false);

  React.useEffect(() => {
    try {
      setName(window.localStorage.getItem(NAME_KEY) ?? "");
    } catch {
      /* ignore */
    }
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = body.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      window.localStorage.setItem(NAME_KEY, name.trim());
    } catch {
      /* ignore */
    }
    try {
      await onSubmit(name.trim() || "Anonymous", text);
      setBody("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Couldn’t post comment";
      // 429 → rate limited.
      toast.error(msg);
      onError();
    } finally {
      setSending(false);
    }
  };

  return (
    <form onSubmit={submit} className="border-t border-line-0 p-3">
      <div className="mb-2 flex items-center gap-1.5 text-[11px] text-ink-2">
        <MessageSquarePlus className="h-3 w-3" />
        Comment at <Timecode seconds={current} fps={fps} className="text-accent" />
      </div>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Your name"
        className="mb-2 h-8 w-full rounded-control border border-line-0 bg-bg-2 px-2 text-xs text-ink-0 outline-none focus-visible:border-line-1 focus-visible:ring-1 focus-visible:ring-accent"
      />
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") void submit(e);
        }}
        placeholder={disabled ? "Available once the video is ready" : "Leave a note…"}
        disabled={disabled}
        rows={3}
        className="w-full resize-none rounded-control border border-line-0 bg-bg-2 px-2 py-1.5 text-xs text-ink-0 outline-none focus-visible:border-line-1 focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50"
      />
      <button
        type="submit"
        disabled={disabled || sending || !body.trim()}
        className="mt-2 inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-control bg-accent text-[12px] font-medium text-accent-ink transition-[filter] hover:brightness-110 disabled:pointer-events-none disabled:opacity-50"
      >
        {sending ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Send className="h-3.5 w-3.5" />
        )}
        Post comment
      </button>
    </form>
  );
}
