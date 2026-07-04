"use client";
import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Download, Monitor, Plug, Copy, Check } from "lucide-react";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";
import { engine } from "@/lib/engine-client";
import { ENGINE_URL } from "@/lib/config";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Dropdown, DropdownItem } from "@/components/ui/dropdown";
import { ExportDialog } from "./ExportDialog";

const STATUS_COLOR: Record<string, string> = {
  open: "bg-emerald-500",
  connecting: "bg-amber-500",
  closed: "bg-red-500",
};

const CANVAS_PRESETS: Array<{ label: string; width: number; height: number }> = [
  { label: "1080p · 1920×1080", width: 1920, height: 1080 },
  { label: "720p · 1280×720", width: 1280, height: 720 },
  { label: "Vertical · 1080×1920", width: 1080, height: 1920 },
  { label: "Square · 1080×1080", width: 1080, height: 1080 },
];

export function TopBar() {
  const project = useEditorStore((s) => s.project);
  const wsStatus = useEditorStore((s) => s.wsStatus);
  const pending = useEditorStore((s) => s.pending);
  const runOp = useEditorStore((s) => s.runOp);
  const [exportOpen, setExportOpen] = React.useState(false);
  const [connectOpen, setConnectOpen] = React.useState(false);

  if (!project) return null;

  const resize = (w: number, h: number) => {
    void runOp("resizeCanvas", { width: w, height: h }).catch((e) =>
      toast.error(e instanceof Error ? e.message : "Resize failed"),
    );
  };

  return (
    <header className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-900 px-3">
      <div className="flex items-center gap-3">
        <Link href="/">
          <Button variant="ghost" size="icon" aria-label="Back to projects">
            <ArrowLeft className="h-4 w-4" />
          </Button>
        </Link>
        <div className="flex items-center gap-2">
          <ProjectName />
          <Dropdown
            trigger={
              <button
                className="flex items-center gap-1 rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400 hover:bg-zinc-700 hover:text-zinc-200"
                title="Canvas size"
              >
                <Monitor className="h-3 w-3" />
                {project.width}×{project.height} · {project.fps}fps
              </button>
            }
          >
            {(close) => (
              <>
                {CANVAS_PRESETS.map((p) => (
                  <DropdownItem
                    key={p.label}
                    onClick={() => {
                      close();
                      resize(p.width, p.height);
                    }}
                  >
                    <span
                      className={
                        p.width === project.width && p.height === project.height
                          ? "text-violet-400"
                          : undefined
                      }
                    >
                      {p.label}
                    </span>
                  </DropdownItem>
                ))}
              </>
            )}
          </Dropdown>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
          <span
            className={`h-2 w-2 rounded-full ${STATUS_COLOR[wsStatus] ?? "bg-zinc-500"}`}
            title={`Engine: ${wsStatus}`}
          />
          {pending > 0 ? "saving…" : wsStatus === "open" ? "live" : wsStatus}
        </div>
        <Button variant="ghost" size="sm" onClick={() => setConnectOpen(true)}>
          <Plug className="h-3.5 w-3.5" /> Connect Claude
        </Button>
        <Button variant="primary" size="sm" onClick={() => setExportOpen(true)}>
          <Download className="h-3.5 w-3.5" /> Export
        </Button>
      </div>

      <ExportDialog open={exportOpen} onClose={() => setExportOpen(false)} />
      <ConnectClaudeDialog
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
      />
    </header>
  );
}

/** Inline-editable project name (click to edit, Enter/blur to save). */
function ProjectName() {
  const project = useEditorStore((s) => s.project);
  const projectId = useEditorStore((s) => s.projectId);
  const applyRemoteProject = useEditorStore((s) => s.applyRemoteProject);
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState("");

  if (!project) return null;

  const save = async () => {
    setEditing(false);
    const name = draft.trim();
    if (!projectId || !name || name === project.name) return;
    try {
      const res = await engine.renameProject(projectId, name);
      applyRemoteProject(res.version, res.project);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Rename failed");
    }
  };

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") setEditing(false);
        }}
        className="h-6 w-44 rounded border border-violet-500 bg-zinc-950 px-1.5 text-sm text-zinc-100 outline-none"
      />
    );
  }

  return (
    <button
      className="max-w-56 truncate text-sm font-semibold text-zinc-100 hover:text-violet-300"
      onClick={() => {
        setDraft(project.name);
        setEditing(true);
      }}
      title="Rename project"
    >
      {project.name}
    </button>
  );
}

/** Shows the MCP endpoint + a copyable `claude mcp add` command. */
function ConnectClaudeDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const mcpUrl = `${ENGINE_URL}/mcp`;
  const command = `claude mcp add --transport http lyra ${mcpUrl}`;

  return (
    <Dialog open={open} onClose={onClose} title="Connect Claude">
      <div className="flex flex-col gap-4">
        <p className="text-xs leading-relaxed text-zinc-400">
          Lyra&apos;s engine exposes an MCP server. Point Claude (or any MCP
          client) at it and ask it to edit this project — changes appear live in
          this editor.
        </p>
        <CopyRow label="MCP endpoint" value={mcpUrl} />
        <CopyRow label="Claude Code" value={command} mono />
        <p className="text-[11px] text-zinc-600">
          Run the command in a terminal, then start a Claude Code session and
          ask it to list your Lyra projects.
        </p>
      </div>
    </Dialog>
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
    <div>
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
        {label}
      </div>
      <div className="flex items-center gap-2">
        <code
          className={`min-w-0 flex-1 truncate rounded border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200 ${
            mono ? "font-mono" : ""
          }`}
          title={value}
        >
          {value}
        </code>
        <Button size="icon" variant="ghost" onClick={() => void copy()} title="Copy">
          {copied ? (
            <Check className="h-3.5 w-3.5 text-emerald-400" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </Button>
      </div>
    </div>
  );
}
