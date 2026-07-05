"use client";
import * as React from "react";
import {
  Copy,
  Check,
  Trash2,
  Link2,
  Loader2,
  MessageSquare,
  ExternalLink,
} from "lucide-react";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";
import { engine, type ReviewShare } from "@/lib/engine-client";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { timeAgo } from "@/lib/format";

/**
 * Wave 13V — Share dialog. Create a review link, copy its URL, list existing
 * links with comment counts, and revoke. The public review page lives at
 * `/review/<token>` on the SAME web origin.
 */

function reviewUrl(token: string): string {
  if (typeof window === "undefined") return `/review/${token}`;
  return `${window.location.origin}/review/${token}`;
}

export function ShareDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const [shares, setShares] = React.useState<ReviewShare[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const [allowComments, setAllowComments] = React.useState(true);

  const refresh = React.useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    try {
      const res = await engine.listShares(projectId);
      setShares(res.shares);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn’t load links");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  React.useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const create = async () => {
    if (!projectId) return;
    setCreating(true);
    try {
      const res = await engine.createShare(projectId, { allowComments });
      toast.success(
        res.triggeredExport
          ? "Link created — rendering a preview…"
          : "Link created",
      );
      // Auto-copy the fresh link.
      try {
        await navigator.clipboard.writeText(reviewUrl(res.share.token));
        toast.message("URL copied to clipboard");
      } catch {
        /* clipboard blocked — user can copy from the list */
      }
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn’t create link");
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (token: string) => {
    if (!projectId) return;
    try {
      await engine.revokeShare(projectId, token);
      toast.success("Link revoked");
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn’t revoke");
    }
  };

  const liveShares = shares.filter((s) => s.status === "active");

  return (
    <Dialog open={open} onClose={onClose} title="Share for review" className="max-w-lg">
      <div className="space-y-4">
        <p className="text-xs leading-relaxed text-ink-1">
          Create a private review link. Anyone with the URL can watch the
          exported video and leave timestamped comments — no account needed.
        </p>

        <div className="flex items-center justify-between rounded-card border border-line-0 bg-bg-2 px-3 py-2.5">
          <label className="flex items-center gap-2 text-xs text-ink-1">
            <input
              type="checkbox"
              checked={allowComments}
              onChange={(e) => setAllowComments(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            Allow comments
          </label>
          <Button
            variant="primary"
            size="sm"
            onClick={() => void create()}
            disabled={creating || !projectId}
          >
            {creating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Link2 className="h-3.5 w-3.5" />
            )}
            Create link
          </Button>
        </div>

        <div>
          <div className="micro-label mb-2 flex items-center justify-between">
            <span>Active links</span>
            {loading && <Loader2 className="h-3 w-3 animate-spin text-ink-2" />}
          </div>
          {liveShares.length === 0 ? (
            <div className="rounded-card border border-dashed border-line-0 px-3 py-6 text-center text-xs text-ink-2">
              No links yet — create one to start collecting feedback.
            </div>
          ) : (
            <ul className="space-y-2">
              {liveShares.map((s) => (
                <ShareRow key={s.token} share={s} onRevoke={() => void revoke(s.token)} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function ShareRow({
  share,
  onRevoke,
}: {
  share: ReviewShare;
  onRevoke: () => void;
}) {
  const [copied, setCopied] = React.useState(false);
  const url = reviewUrl(share.token);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Copy failed");
    }
  };

  return (
    <li className="rounded-card border border-line-0 bg-bg-2 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <code
          className="min-w-0 flex-1 truncate rounded-control border border-line-0 bg-bg-0 px-2 py-1.5 font-mono text-[11px] text-ink-0"
          title={url}
        >
          {url}
        </code>
        <Button size="icon" variant="ghost" onClick={() => void copy()} title="Copy URL">
          {copied ? (
            <Check className="h-3.5 w-3.5 text-accent" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </Button>
        <a href={url} target="_blank" rel="noreferrer" title="Open review page">
          <Button size="icon" variant="ghost">
            <ExternalLink className="h-3.5 w-3.5" />
          </Button>
        </a>
        <Button
          size="icon"
          variant="ghost"
          onClick={onRevoke}
          title="Revoke link"
          className="text-danger hover:text-danger"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
      </div>
      <div className="mt-1.5 flex items-center gap-3 text-[11px] text-ink-2">
        <span className="flex items-center gap-1">
          <MessageSquare className="h-3 w-3" />
          {share.commentCount ?? 0} comment{(share.commentCount ?? 0) === 1 ? "" : "s"}
          {share.unresolvedCount ? (
            <span className="text-accent"> · {share.unresolvedCount} open</span>
          ) : null}
        </span>
        <span>created {timeAgo(share.createdAt)}</span>
        {!share.allowComments && <span>comments off</span>}
        {share.expiresAt && (
          <span>
            expires{" "}
            {new Date(share.expiresAt).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
            })}
          </span>
        )}
      </div>
    </li>
  );
}
