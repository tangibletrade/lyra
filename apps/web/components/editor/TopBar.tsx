"use client";
import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Download, Monitor, Plug, Copy, Check, LayoutTemplate, Palette, Sparkles, History, MessageSquare, PenLine, ImageIcon } from "lucide-react";
import { toast } from "sonner";
import {
  STYLE_PRESETS,
  TEMPLATE_PRESETS,
  type StylePreset,
} from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { engine } from "@/lib/engine-client";
import { ENGINE_URL } from "@/lib/config";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Dropdown, DropdownItem } from "@/components/ui/dropdown";
import { ExportDialog } from "./ExportDialog";
import { HistoryDrawer, useCheckpointShortcut } from "./HistoryDrawer";
import { ArticleDrawer } from "./ArticleDrawer";
import { useChatStore } from "../chat/chat-store";
import { cn } from "@/lib/utils";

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
  const followClaude = useEditorStore((s) => s.followClaude);
  const setFollowClaude = useEditorStore((s) => s.setFollowClaude);
  const lastAgentAt = useEditorStore((s) => s.lastAgentAt);
  const [exportOpen, setExportOpen] = React.useState(false);
  const [connectOpen, setConnectOpen] = React.useState(false);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [articleOpen, setArticleOpen] = React.useState(false);
  const [now, setNow] = React.useState(0);

  // Ctrl+S / Cmd+S → save a manual checkpoint ("Saved ✓" toast).
  useCheckpointShortcut();

  React.useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, []);

  if (!project) return null;

  const styleName = project.style?.name;
  const templateName = project.template;
  const agentActive = followClaude && lastAgentAt > 0 && now - lastAgentAt < 3000;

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

          {/* Template / style badges (Vyra-style). Click to reopen the picker. */}
          <button
            onClick={() => setPickerOpen(true)}
            className="flex items-center gap-1.5 rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400 hover:bg-zinc-700 hover:text-zinc-200"
            title="Change template & style"
          >
            <LayoutTemplate className="h-3 w-3" />
            <span className={templateName ? "text-zinc-200" : "text-zinc-500"}>
              {templateName ?? "No template"}
            </span>
            <span className="text-zinc-600">·</span>
            <Palette className="h-3 w-3" />
            <span className={styleName ? "text-zinc-200" : "text-zinc-500"}>
              {styleName ?? "No style"}
            </span>
          </button>
        </div>
      </div>

      <div className="flex items-center gap-3">
        {agentActive && (
          <div className="flex items-center gap-1.5 rounded-full border border-violet-400/30 bg-violet-500/10 px-2 py-1 text-[11px] font-medium text-violet-100 shadow-[0_0_20px_rgba(139,92,246,0.22)]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-violet-300" />
            Claude is editing...
          </div>
        )}
        <Button
          variant={followClaude ? "outline" : "ghost"}
          size="sm"
          onClick={() => setFollowClaude(!followClaude)}
          title="Follow Claude"
        >
          <Sparkles className="h-3.5 w-3.5" /> Follow Claude
        </Button>
        <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
          <span
            className={`h-2 w-2 rounded-full ${STATUS_COLOR[wsStatus] ?? "bg-zinc-500"}`}
            title={`Engine: ${wsStatus}`}
          />
          {pending > 0 ? "Saving…" : wsStatus === "open" ? "All changes saved" : wsStatus}
        </div>
        <ChatToggleButton />
        <Button
          variant="ghost"
          size="icon"
          onClick={() => setHistoryOpen((v) => !v)}
          title="History & checkpoints (Ctrl+S saves)"
          aria-label="History"
        >
          <History className="h-4 w-4" />
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setArticleOpen(true)} title="Write a LinkedIn article from this video">
          <PenLine className="h-3.5 w-3.5" /> Article
        </Button>
        {project && (
          <Link href={`/project/${project.id}/thumbnail`}>
            <Button variant="ghost" size="sm" title="Design an influencer-grade thumbnail">
              <ImageIcon className="h-3.5 w-3.5" /> Thumbnail
            </Button>
          </Link>
        )}
        <Button variant="ghost" size="sm" onClick={() => setConnectOpen(true)}>
          <Plug className="h-3.5 w-3.5" /> Connect Claude
        </Button>
        <Button variant="primary" size="sm" onClick={() => setExportOpen(true)}>
          <Download className="h-3.5 w-3.5" /> Export
        </Button>
      </div>

      <ExportDialog open={exportOpen} onClose={() => setExportOpen(false)} />
      <HistoryDrawer open={historyOpen} onClose={() => setHistoryOpen(false)} />
      <ArticleDrawer open={articleOpen} onClose={() => setArticleOpen(false)} />
      <ConnectClaudeDialog
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
      />
      <TemplateStylePicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
      />
    </header>
  );
}

/** Chat drawer toggle (Wave 7). Highlights violet when the drawer is open. */
function ChatToggleButton() {
  const open = useChatStore((s) => s.open);
  const toggle = useChatStore((s) => s.toggle);
  return (
    <Button
      variant={open ? "outline" : "ghost"}
      size="icon"
      onClick={toggle}
      title="AI Copilot (C)"
      aria-label="AI Copilot"
    >
      <MessageSquare className={cn("h-4 w-4", open && "text-violet-300")} />
    </Button>
  );
}

/**
 * Template & style picker (reopened from the TopBar badges). Applies a template
 * via resizeCanvas and a style via setProjectStyle. The style grid previews
 * live and updates the badge immediately once applied.
 */
function TemplateStylePicker({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const project = useEditorStore((s) => s.project);
  const runOp = useEditorStore((s) => s.runOp);
  const runOps = useEditorStore((s) => s.runOps);

  const applyTemplate = async (name: string) => {
    const t = TEMPLATE_PRESETS.find((x) => x.name === name);
    if (!t) return;
    try {
      await runOp("resizeCanvas", {
        width: t.canvas.width,
        height: t.canvas.height,
        fps: t.canvas.fps,
      });
      toast.success(`Applied template "${t.name}"`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to apply template");
    }
  };

  const applyStyle = async (s: StylePreset | null) => {
    try {
      if (s === null) {
        await runOp("setProjectStyle", { style: null });
        toast.success("Cleared project style");
      } else {
        const { description: _d, ...style } = s;
        void _d;
        await runOp("setProjectStyle", { style });
        toast.success(`Applied style "${s.name}"`);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to apply style");
    }
  };

  void runOps;
  if (!project) return null;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Template & style"
      className="max-w-2xl"
    >
      <div className="max-h-[70vh] space-y-5 overflow-y-auto">
        <div>
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
            Format
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {TEMPLATE_PRESETS.map((t) => {
              const active =
                t.canvas.width === project.width &&
                t.canvas.height === project.height;
              return (
                <button
                  key={t.name}
                  onClick={() => applyTemplate(t.name)}
                  className={cn(
                    "rounded-lg border p-2.5 text-left transition-colors",
                    active
                      ? "border-violet-500 bg-violet-500/10"
                      : "border-zinc-800 bg-zinc-900/60 hover:border-zinc-700",
                  )}
                >
                  <div className="truncate text-xs font-medium text-zinc-100">
                    {t.name}
                  </div>
                  <div className="text-[11px] text-zinc-500">
                    {t.canvas.width}×{t.canvas.height} · {t.canvas.fps}fps
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
              Style
            </span>
            {project.style && (
              <button
                onClick={() => applyStyle(null)}
                className="text-[11px] text-zinc-500 hover:text-zinc-300"
              >
                Clear style
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {STYLE_PRESETS.map((s) => {
              const active = project.style?.name === s.name;
              const c = s.colors;
              return (
                <button
                  key={s.name}
                  onClick={() => applyStyle(s)}
                  title={s.description}
                  className={cn(
                    "overflow-hidden rounded-lg border text-left transition-colors",
                    active
                      ? "border-violet-500 ring-1 ring-violet-500/40"
                      : "border-zinc-800 hover:border-zinc-700",
                  )}
                >
                  <div
                    className="flex h-16 flex-col justify-center gap-0.5 px-2.5"
                    style={{ background: c.background, color: c.text }}
                  >
                    <span
                      style={{ fontFamily: s.headingFont, fontSize: 13 }}
                      className="truncate font-bold"
                    >
                      Aa Heading
                    </span>
                    <span
                      style={{ fontFamily: s.bodyFont, fontSize: 10, color: c.captionHighlight }}
                      className="truncate font-semibold"
                    >
                      Caption word
                    </span>
                  </div>
                  <div className="flex items-center justify-between border-t border-zinc-800 bg-zinc-900/80 px-2.5 py-1.5">
                    <span className="truncate text-[11px] font-medium text-zinc-200">
                      {s.name}
                    </span>
                    <span className="flex shrink-0 gap-1">
                      {[c.accent, c.captionHighlight].map((col, i) => (
                        <span
                          key={i}
                          className="h-2.5 w-2.5 rounded-full border border-zinc-700"
                          style={{ background: col }}
                        />
                      ))}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </Dialog>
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
