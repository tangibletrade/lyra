"use client";
import * as React from "react";
import { Check, Copy, RefreshCw, Loader2, Eye, EyeOff } from "lucide-react";
import { toast } from "sonner";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { engine, type McpTokenResponse } from "@/lib/engine-client";

/**
 * Wave H3 — the cloud "Connect Claude" dialog. Shows the user's PERSONAL MCP
 * endpoint + Bearer token and a ready-to-paste `claude mcp add` command. The
 * token can be rotated (invalidates the old one immediately).
 */
export function ConnectClaudeCloudDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [data, setData] = React.useState<McpTokenResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [rotating, setRotating] = React.useState(false);
  const [reveal, setReveal] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setReveal(false);
    setLoading(true);
    engine
      .getMcpToken()
      .then(setData)
      .catch((e) =>
        toast.error(e instanceof Error ? e.message : "Could not load MCP token"),
      )
      .finally(() => setLoading(false));
  }, [open]);

  const rotate = async () => {
    setRotating(true);
    try {
      const res = await engine.rotateMcpToken();
      setData(res);
      setReveal(true);
      toast.success("MCP token rotated — update your client");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Rotate failed");
    } finally {
      setRotating(false);
    }
  };

  const mcpUrl = data?.mcpUrl ?? data?.connection?.url ?? "";
  const token = data?.token ?? "";
  const command = mcpUrl
    ? `claude mcp add --transport http lyra ${mcpUrl} --header "Authorization: Bearer ${token}"`
    : "";
  const maskedToken = token
    ? reveal
      ? token
      : `${token.slice(0, 6)}${"•".repeat(Math.max(4, token.length - 10))}${token.slice(-4)}`
    : "";

  return (
    <Dialog open={open} onClose={onClose} title="Connect Claude" className="max-w-lg">
      <div className="flex flex-col gap-4">
        <p className="text-xs leading-relaxed text-ink-1">
          This is <span className="text-ink-0">your personal</span> MCP
          connection. Add it to Claude (or any MCP client) and it will act only
          on your projects. Keep the token secret — anyone with it can edit your
          workspace.
        </p>

        {loading ? (
          <div className="flex items-center gap-2 py-6 text-sm text-ink-2">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading your connection…
          </div>
        ) : (
          <>
            <CopyRow label="MCP endpoint" value={mcpUrl} />

            <div>
              <div className="mb-1 flex items-center justify-between">
                <span className="micro-label">Bearer token</span>
                <button
                  onClick={() => setReveal((v) => !v)}
                  className="flex items-center gap-1 text-[11px] text-ink-2 hover:text-ink-0"
                >
                  {reveal ? (
                    <>
                      <EyeOff className="h-3 w-3" /> Hide
                    </>
                  ) : (
                    <>
                      <Eye className="h-3 w-3" /> Reveal
                    </>
                  )}
                </button>
              </div>
              <div className="flex items-center gap-2">
                <code
                  className="min-w-0 flex-1 truncate rounded-control border border-line-0 bg-bg-0 px-2 py-1.5 font-mono text-xs text-ink-0"
                  title={reveal ? token : "hidden"}
                >
                  {maskedToken}
                </code>
                <CopyButton value={token} title="Copy token" />
              </div>
            </div>

            <CopyRow label="Claude Code" value={command} mono />

            <div className="flex items-center justify-between border-t border-line-0 pt-3">
              <p className="max-w-[62%] text-[11px] leading-relaxed text-ink-2">
                Rotating issues a new token and immediately revokes the old one.
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void rotate()}
                disabled={rotating}
              >
                {rotating ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                Rotate token
              </Button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

function CopyButton({ value, title }: { value: string; title?: string }) {
  const [copied, setCopied] = React.useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Copy failed");
    }
  };
  return (
    <Button size="icon" variant="ghost" onClick={() => void copy()} title={title}>
      {copied ? (
        <Check className="h-3.5 w-3.5 text-accent" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </Button>
  );
}

function CopyRow({
  label,
  value,
  mono,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div>
      <div className="micro-label mb-1">{label}</div>
      <div className="flex items-center gap-2">
        <code
          className={`min-w-0 flex-1 truncate rounded-control border border-line-0 bg-bg-0 px-2 py-1.5 text-xs text-ink-0 ${
            mono ? "font-mono" : ""
          }`}
          title={value}
        >
          {value}
        </code>
        <CopyButton value={value} title="Copy" />
      </div>
    </div>
  );
}
