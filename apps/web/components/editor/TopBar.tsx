"use client";
import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Download, Monitor, Plug, Copy, Check, LayoutTemplate, Palette, Sparkles, History, MessageSquare, PenLine, ImageIcon, CircleHelp, Share2, MessagesSquare, BookmarkPlus, Loader2, Drama, Plus, Trash2, Copy as CopyIcon, Paintbrush, Columns2 } from "lucide-react";
import { toast } from "sonner";
import {
  STYLE_PRESETS,
  TEMPLATE_PRESETS,
  type StylePreset,
} from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { engine, EngineError, type Persona, type PersonaInput, type BrandKit } from "@/lib/engine-client";
import { BrandDialog } from "./BrandDialog";
import { ENGINE_URL } from "@/lib/config";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Dropdown, DropdownItem } from "@/components/ui/dropdown";
import { Tooltip } from "@/components/ui/tooltip";
import { ExportDialog } from "./ExportDialog";
import { HistoryDrawer, useCheckpointShortcut } from "./HistoryDrawer";
import { ArticleDrawer } from "./ArticleDrawer";
import { ShareDialog } from "../review/ShareDialog";
import { useChatStore } from "../chat/chat-store";
import { cn } from "@/lib/utils";
import { useAuth } from "@/state/auth-context";
import { UserMenu } from "@/components/auth/UserMenu";
import { ActivityPanel } from "./ActivityPanel";
import { ConnectClaudeCloudDialog } from "@/components/auth/ConnectClaudeCloudDialog";
import { MakeVlogDialog } from "./MakeVlogDialog";
import { Clapperboard } from "lucide-react";

const STATUS_COLOR: Record<string, string> = {
  open: "bg-accent",
  connecting: "bg-warn",
  closed: "bg-danger",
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
  const [vlogOpen, setVlogOpen] = React.useState(false);
  const [connectOpen, setConnectOpen] = React.useState(false);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [articleOpen, setArticleOpen] = React.useState(false);
  const [shareOpen, setShareOpen] = React.useState(false);
  const [saveTemplateOpen, setSaveTemplateOpen] = React.useState(false);
  const [personasOpen, setPersonasOpen] = React.useState(false);
  const [personas, setPersonas] = React.useState<Persona[]>([]);
  const [brandOpen, setBrandOpen] = React.useState(false);
  const [brandKits, setBrandKits] = React.useState<BrandKit[]>([]);
  const reviewComments = useEditorStore((s) => s.reviewComments);
  const openComments = reviewComments.filter((c) => !c.resolved).length;
  const [now, setNow] = React.useState(0);
  const { cloud } = useAuth();

  // Ctrl+S / Cmd+S → save a manual checkpoint ("Saved ✓" toast).
  useCheckpointShortcut();

  // Command palette "Export MP4" → open the export dialog.
  React.useEffect(() => {
    const onOpen = () => setExportOpen(true);
    const onVlog = () => setVlogOpen(true);
    window.addEventListener("lyra:open-export", onOpen);
    window.addEventListener("lyra:make-vlog", onVlog);
    return () => {
      window.removeEventListener("lyra:open-export", onOpen);
      window.removeEventListener("lyra:make-vlog", onVlog);
    };
  }, []);

  React.useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, []);

  // Load personas once (for the chip label + picker). Reload when the dialog
  // opens so freshly created/edited personas appear.
  const reloadPersonas = React.useCallback(() => {
    engine
      .listPersonas()
      .then((r) => setPersonas(r.personas))
      .catch(() => {});
  }, []);
  React.useEffect(() => {
    reloadPersonas();
  }, [reloadPersonas]);

  // M1: load brand kits for the chip label + manager.
  const reloadBrandKits = React.useCallback(() => {
    engine
      .listBrandKits()
      .then((r) => setBrandKits(r.brandKits))
      .catch(() => {});
  }, []);
  React.useEffect(() => {
    reloadBrandKits();
  }, [reloadBrandKits]);

  if (!project) return null;

  const styleName = project.style?.name;
  const templateName = project.template;
  const personaId = (project as { personaId?: string }).personaId;
  const activePersona = personas.find((p) => p.id === personaId);
  const brandKitId = (project as { brandKitId?: string }).brandKitId;
  const activeBrand = brandKits.find((b) => b.id === brandKitId);
  const agentActive = followClaude && lastAgentAt > 0 && now - lastAgentAt < 3000;

  const resize = (w: number, h: number) => {
    void runOp("resizeCanvas", { width: w, height: h }).catch((e) =>
      toast.error(e instanceof Error ? e.message : "Resize failed"),
    );
  };

  return (
    <header
      className="surface-panel relative z-20 flex shrink-0 items-center gap-2 border-b border-line-1 bg-bg-2 px-3"
      style={{ height: 52 }}
    >
      {/* ── Cluster 1: back · project identity ─────────────────────────── */}
      <div className="flex items-center gap-2">
        <Link href="/">
          <Button variant="ghost" size="icon" aria-label="Back to projects">
            <ArrowLeft className="h-4 w-4" />
          </Button>
        </Link>
        <div className="flex flex-col justify-center leading-tight">
          <ProjectName />
          <Dropdown
            trigger={
              <button
                className="-mt-0.5 flex items-center gap-1 text-[10.5px] font-mono tabular-nums text-ink-2 transition-colors hover:text-ink-1"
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
                          ? "text-accent"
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

      <ClusterDivider />

      {/* ── Cluster 2: format · style · mode segmented pill group ───────── */}
      <div className="segmented h-9">
        <SegmentButton
          icon={<LayoutTemplate className="h-3.5 w-3.5" />}
          label={templateName ?? "Format"}
          active={Boolean(templateName)}
          onClick={() => setPickerOpen(true)}
          title="Change format / template"
        />
        <SegmentButton
          icon={<Palette className="h-3.5 w-3.5" />}
          label={styleName ?? "Style"}
          active={Boolean(styleName)}
          onClick={() => setPickerOpen(true)}
          title="Change style"
        />
        <SegmentButton
          icon={<Drama className="h-3.5 w-3.5" />}
          label={activePersona ? activePersona.name : "Mode"}
          active={Boolean(activePersona)}
          onClick={() => {
            reloadPersonas();
            setPersonasOpen(true);
          }}
          title="Persona / mode"
        />
        <SegmentButton
          icon={<Paintbrush className="h-3.5 w-3.5" />}
          label={activeBrand ? activeBrand.name : "Brand"}
          active={Boolean(activeBrand)}
          onClick={() => {
            reloadBrandKits();
            setBrandOpen(true);
          }}
          title="Brand kit"
        />
      </div>

      {activeBrand && (
        <div className="flex items-center gap-1" title={`On-brand: ${activeBrand.name}`}>
          {[
            activeBrand.colors.primary,
            activeBrand.colors.accent,
            activeBrand.colors.background,
            activeBrand.colors.text,
          ].map((c, i) => (
            <span
              key={i}
              className="h-3.5 w-3.5 rounded-full border border-line-1"
              style={{ background: c }}
            />
          ))}
        </div>
      )}

      <ClusterDivider />

      {/* ── Cluster 3: Follow Claude toggle + live agent chip ──────────── */}
      <div className="flex items-center gap-2">
        <button
          onClick={() => setFollowClaude(!followClaude)}
          title="Follow Claude — keep the timeline centred on Claude's edits"
          className={cn(
            "flex h-9 items-center gap-1.5 rounded-control border px-2.5 text-[12.5px] font-medium transition-colors duration-[140ms] ease-[cubic-bezier(.2,.8,.2,1)]",
            followClaude
              ? "border-accent-dim bg-accent-soft text-accent"
              : "border-line-1 bg-bg-3 text-ink-1 hover:bg-bg-4 hover:text-ink-0",
          )}
        >
          <Sparkles className="h-3.5 w-3.5" /> Follow Claude
        </button>
        {agentActive && (
          <div className="flex items-center gap-1.5 rounded-full border border-ai bg-ai-dim px-2 py-1 text-[11px] font-medium text-ai">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ai" />
            Editing…
          </div>
        )}
      </div>

      {/* status — pushed to the right edge of the flexible middle */}
      <div className="ml-auto flex items-center gap-1.5 whitespace-nowrap text-[11px] text-ink-2">
        <span
          className={`h-2 w-2 rounded-full ${STATUS_COLOR[wsStatus] ?? "bg-ink-2"}`}
          title={`Engine: ${wsStatus}`}
        />
        {pending > 0 ? "Saving…" : wsStatus === "open" ? "Saved" : wsStatus}
      </div>

      {/* The dot to the left reports the WS document channel only — it stays
          green while transcription, tagging or a render is stalled. This
          reports that work. */}
      <ActivityPanel />

      <ClusterDivider />

      {/* ── Cluster 4: tool buttons (icon rail) ────────────────────────── */}
      <div className="flex items-center gap-0.5">
        <LayoutSwapButton />
        <ChatToggleButton />
        <Tooltip label="History & checkpoints" hint="Ctrl+S">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setHistoryOpen((v) => !v)}
            aria-label="History"
          >
            <History className="h-4 w-4" />
          </Button>
        </Tooltip>
        <Tooltip label="Keyboard shortcuts" hint="?">
          <Button
            variant="ghost"
            size="icon"
            onClick={() =>
              window.dispatchEvent(new CustomEvent("lyra:shortcuts"))
            }
            aria-label="Keyboard shortcuts"
          >
            <CircleHelp className="h-4 w-4" />
          </Button>
        </Tooltip>
        <Tooltip label="Write a LinkedIn article">
          <Button variant="ghost" size="icon" onClick={() => setArticleOpen(true)} aria-label="Article">
            <PenLine className="h-4 w-4" />
          </Button>
        </Tooltip>
        {project && (
          <Tooltip label="Thumbnail studio">
            <Link href={`/project/${project.id}/thumbnail`}>
              <Button variant="ghost" size="icon" aria-label="Thumbnail">
                <ImageIcon className="h-4 w-4" />
              </Button>
            </Link>
          </Tooltip>
        )}
        <Tooltip label="Review comments">
          <Button
            variant="ghost"
            size="icon"
            onClick={() =>
              window.dispatchEvent(new CustomEvent("lyra:toggle-comments"))
            }
            aria-label="Review comments"
            className="relative"
          >
            <MessagesSquare className="h-4 w-4" />
            {openComments > 0 && (
              <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent px-1 font-mono text-[9px] font-semibold tabular-nums text-accent-ink">
                {openComments}
              </span>
            )}
          </Button>
        </Tooltip>
        <Tooltip label="Save as template">
          <Button variant="ghost" size="icon" onClick={() => setSaveTemplateOpen(true)} aria-label="Save as template">
            <BookmarkPlus className="h-4 w-4" />
          </Button>
        </Tooltip>
        <Tooltip label="Share a review link">
          <Button variant="ghost" size="icon" onClick={() => setShareOpen(true)} aria-label="Share">
            <Share2 className="h-4 w-4" />
          </Button>
        </Tooltip>
      </div>

      <ClusterDivider />

      {/* ── Cluster 5: connect · export primary ────────────────────────── */}
      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" onClick={() => setConnectOpen(true)} className="h-9">
          <Plug className="h-3.5 w-3.5" /> Connect Claude
        </Button>
        {/* The product's verb. Everything else in this bar is a tool; this is
            the one button that turns uploaded footage into a finished cut. */}
        <button
          onClick={() => setVlogOpen(true)}
          className="btn-accent flex h-9 items-center gap-1.5 rounded-control px-3.5 text-[12.5px] font-semibold transition-all duration-[140ms] ease-[cubic-bezier(.2,.8,.2,1)] active:translate-y-px"
          title="Cut the footage into a 30s / 60s vlog"
        >
          <Clapperboard className="h-4 w-4" /> Make vlog
        </button>
        <button
          onClick={() => setExportOpen(true)}
          className="flex h-9 items-center gap-1.5 rounded-control border border-line-1 bg-bg-3 px-3.5 text-[12.5px] font-semibold text-ink-0 transition-all duration-[140ms] ease-[cubic-bezier(.2,.8,.2,1)] hover:bg-bg-4 active:translate-y-px"
        >
          <Download className="h-4 w-4" /> Export
        </button>
        {cloud && (
          <>
            <ClusterDivider />
            <UserMenu />
          </>
        )}
      </div>

      <ExportDialog open={exportOpen} onClose={() => setExportOpen(false)} />
      <MakeVlogDialog open={vlogOpen} onClose={() => setVlogOpen(false)} />
      <HistoryDrawer open={historyOpen} onClose={() => setHistoryOpen(false)} />
      <ArticleDrawer open={articleOpen} onClose={() => setArticleOpen(false)} />
      <ShareDialog open={shareOpen} onClose={() => setShareOpen(false)} />
      <SaveAsTemplateDialog
        open={saveTemplateOpen}
        onClose={() => setSaveTemplateOpen(false)}
      />
      {cloud ? (
        <ConnectClaudeCloudDialog
          open={connectOpen}
          onClose={() => setConnectOpen(false)}
        />
      ) : (
        <ConnectClaudeDialog
          open={connectOpen}
          onClose={() => setConnectOpen(false)}
        />
      )}
      <TemplateStylePicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
      />
      <PersonasDialog
        open={personasOpen}
        onClose={() => setPersonasOpen(false)}
        personas={personas}
        activeId={activePersona?.id}
        onChanged={reloadPersonas}
      />
      <BrandDialog
        open={brandOpen}
        onClose={() => setBrandOpen(false)}
        projectId={project.id}
        activeBrandKitId={brandKitId}
        onAttached={reloadBrandKits}
      />
    </header>
  );
}

/** A vertical hairline separating toolbar clusters. */
function ClusterDivider() {
  return <div className="h-6 w-px shrink-0 bg-line-1" aria-hidden />;
}

/** One segment of the macOS-style Format/Style/Mode segmented control. */
function SegmentButton({
  icon,
  label,
  active,
  onClick,
  title,
}: {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  onClick: () => void;
  title: string;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={cn(
        "flex max-w-[132px] items-center gap-1.5 rounded-[7px] px-2.5 text-[12px] font-medium transition-colors duration-[140ms] ease-[cubic-bezier(.2,.8,.2,1)]",
        active
          ? "segment-active"
          : "text-ink-1 hover:bg-bg-3 hover:text-ink-0",
      )}
    >
      <span className="shrink-0 [&>svg]:h-3.5 [&>svg]:w-3.5">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  );
}

/** Chat drawer toggle (Wave 7). Highlights violet when the drawer is open. */
/**
 * Swap the first two columns: preview on the left, Footage/Script beside it.
 *
 * The preview normally sits in the centre stack between two side panels, which
 * is a poor place to judge a 9:16 frame and worse when you are reading the
 * Script panel and glancing at the picture across the whole window. The Editor
 * owns the layout state, so this dispatches rather than lifting it — the same
 * pattern the chat drawer uses.
 */
function LayoutSwapButton() {
  return (
    <Tooltip label="Swap preview / panel columns">
      <Button
        variant="ghost"
        size="icon"
        onClick={() => window.dispatchEvent(new Event("lyra:toggle-layout"))}
        aria-label="Swap layout"
      >
        <Columns2 className="h-4 w-4" />
      </Button>
    </Tooltip>
  );
}

function ChatToggleButton() {
  const open = useChatStore((s) => s.open);
  const toggle = useChatStore((s) => s.toggle);
  return (
    <Tooltip label="AI Copilot" hint="C">
      <Button
        variant={open ? "outline" : "ghost"}
        size="icon"
        onClick={toggle}
        aria-label="AI Copilot"
      >
        <MessageSquare className={cn("h-4 w-4", open && "text-ai")} />
      </Button>
    </Tooltip>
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
          <div className="micro-label mb-2">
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
                    "rounded-card border p-2.5 text-left transition-colors duration-[120ms] ease-out",
                    active
                      ? "border-accent bg-accent-dim"
                      : "border-line-0 bg-bg-2 hover:border-line-1",
                  )}
                >
                  <div className="truncate text-xs font-medium text-ink-0">
                    {t.name}
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-ink-2">
                    {t.canvas.width}×{t.canvas.height} · {t.canvas.fps}fps
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="micro-label">
              Style
            </span>
            {project.style && (
              <button
                onClick={() => applyStyle(null)}
                className="text-[11px] text-ink-2 transition-colors hover:text-ink-0"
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
                    "overflow-hidden rounded-card border text-left transition-colors duration-[120ms] ease-out",
                    active
                      ? "border-accent ring-1 ring-accent"
                      : "border-line-0 hover:border-line-1",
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
                  <div className="flex items-center justify-between border-t border-line-0 bg-bg-1 px-2.5 py-1.5">
                    <span className="truncate text-[11px] font-medium text-ink-0">
                      {s.name}
                    </span>
                    <span className="flex shrink-0 gap-1">
                      {[c.accent, c.captionHighlight].map((col, i) => (
                        <span
                          key={i}
                          className="h-2.5 w-2.5 rounded-full border border-line-1"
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

/**
 * Wave 17: Personas ("modes") dialog. Left column = pick/activate a persona
 * (the active one steers Claude + captions + meme intensity); right column =
 * edit its fields (create / duplicate / delete non-builtins). Activating a
 * persona applies the `setProjectPersona` op.
 */
const CAPTION_TEMPLATE_OPTIONS = [
  "",
  "clean-bottom",
  "bold-center-word",
  "karaoke-highlight",
  "subtle-lower",
];
const EMOJI_POLICY_OPTIONS: Persona["emojiPolicy"][] = [
  "none",
  "sparing",
  "expressive",
  "food",
];

function PersonasDialog({
  open,
  onClose,
  personas,
  activeId,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  personas: Persona[];
  activeId?: string;
  onChanged: () => void;
}) {
  const runOp = useEditorStore((s) => s.runOp);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState<Persona | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [learnNotes, setLearnNotes] = React.useState<string[]>([]);

  // Sync the editor draft to the selected persona.
  React.useEffect(() => {
    const sel = personas.find((p) => p.id === selectedId) ?? personas[0] ?? null;
    setSelectedId(sel?.id ?? null);
    setDraft(sel ? { ...sel } : null);
    setLearnNotes([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, personas.length]);

  const selectPersona = (p: Persona) => {
    setSelectedId(p.id);
    setDraft({ ...p });
    setLearnNotes([]);
  };

  const activate = async (id: string | null) => {
    try {
      await runOp("setProjectPersona", { personaId: id });
      toast.success(id ? "Mode activated" : "Mode cleared");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to set mode");
    }
  };

  const saveDraft = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const body: Partial<PersonaInput> = {
        name: draft.name,
        description: draft.description,
        tonePrompt: draft.tonePrompt,
        captionTemplate: draft.captionTemplate,
        stylePreset: draft.stylePreset,
        memeIntensity: draft.memeIntensity,
        sfxPalette: draft.sfxPalette,
        hashtags: draft.hashtags,
        cta: draft.cta,
        emojiPolicy: draft.emojiPolicy,
        platforms: draft.platforms,
        editNotes: draft.editNotes,
      };
      await engine.updatePersona(draft.id, body);
      toast.success(`Saved "${draft.name}"`);
      onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy(false);
    }
  };

  const learnFromExports = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const res = await engine.learnPersona(draft.id, { apply: false });
      patch(res.patch);
      setLearnNotes(res.learned.evidence);
      const n = res.learned.sampleSize;
      toast.success(`Learned from ${n} vlog${n === 1 ? "" : "s"}`);
    } catch (e) {
      if (e instanceof EngineError && e.code === "NO_SAMPLES") {
        toast.error("Export a vlog first, then learn from it.");
      } else {
        toast.error(e instanceof Error ? e.message : "Learn failed");
      }
    } finally {
      setBusy(false);
    }
  };

  const createNew = async () => {
    setBusy(true);
    try {
      const r = await engine.createPersona({
        name: "New mode",
        tonePrompt: "Describe the voice/tone for this mode.",
        memeIntensity: 1,
      });
      toast.success("Created a new mode");
      onChanged();
      setSelectedId(r.persona.id);
      setDraft({ ...r.persona });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Create failed");
    } finally {
      setBusy(false);
    }
  };

  const duplicate = async (id: string) => {
    setBusy(true);
    try {
      const r = await engine.duplicatePersona(id);
      toast.success("Duplicated");
      onChanged();
      setSelectedId(r.persona.id);
      setDraft({ ...r.persona });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Duplicate failed");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    try {
      await engine.deletePersona(id);
      toast.success("Deleted");
      onChanged();
      setSelectedId(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Delete failed");
    } finally {
      setBusy(false);
    }
  };

  const patch = (p: Partial<Persona>) =>
    setDraft((d) => (d ? { ...d, ...p } : d));

  return (
    <Dialog open={open} onClose={onClose} title="Personas / modes" className="max-w-3xl">
      <div className="flex max-h-[70vh] gap-4 overflow-hidden">
        {/* Left: persona list */}
        <div className="w-52 shrink-0 space-y-1.5 overflow-y-auto pr-1">
          <button
            onClick={createNew}
            disabled={busy}
            className="flex w-full items-center gap-1.5 rounded-card border border-dashed border-line-1 bg-bg-2 px-2.5 py-1.5 text-[11px] text-ink-1 hover:border-accent hover:text-ink-0"
          >
            <Plus className="h-3 w-3" /> New mode
          </button>
          <button
            onClick={() => activate(null)}
            className={cn(
              "w-full rounded-card border px-2.5 py-1.5 text-left text-[11px]",
              !activeId ? "border-accent bg-accent-dim text-accent" : "border-line-0 bg-bg-2 text-ink-1 hover:border-line-1",
            )}
          >
            No mode (off)
          </button>
          {personas.map((p) => (
            <div
              key={p.id}
              className={cn(
                "rounded-card border px-2.5 py-1.5 text-left transition-colors",
                selectedId === p.id
                  ? "border-line-1 bg-bg-3"
                  : "border-line-0 bg-bg-2 hover:border-line-1",
              )}
            >
              <button onClick={() => selectPersona(p)} className="block w-full text-left">
                <div className="flex items-center justify-between">
                  <span className="truncate text-xs font-medium text-ink-0">{p.name}</span>
                  {activeId === p.id && (
                    <span className="ml-1 rounded-full bg-accent px-1.5 text-[9px] font-semibold text-accent-ink">ON</span>
                  )}
                </div>
                <div className="truncate text-[10px] text-ink-2">
                  meme {p.memeIntensity}/3{p.builtin ? " · built-in" : ""}
                </div>
              </button>
              <button
                onClick={() => activate(p.id)}
                disabled={activeId === p.id}
                className="mt-1 w-full rounded-control bg-accent px-2 py-0.5 text-[10px] font-medium text-accent-ink disabled:opacity-40"
              >
                {activeId === p.id ? "Active" : "Activate"}
              </button>
            </div>
          ))}
        </div>

        {/* Right: editor */}
        {draft ? (
          <div className="flex-1 space-y-3 overflow-y-auto pr-1 text-xs">
            <div className="flex items-center justify-between gap-2">
              <input
                value={draft.name}
                onChange={(e) => patch({ name: e.target.value })}
                className="min-w-0 flex-1 rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-sm font-medium text-ink-0"
              />
              <button onClick={() => duplicate(draft.id)} disabled={busy} className="rounded-control bg-bg-2 p-1.5 text-ink-1 hover:text-ink-0" title="Duplicate">
                <CopyIcon className="h-3.5 w-3.5" />
              </button>
              {!draft.builtin && (
                <button onClick={() => remove(draft.id)} disabled={busy} className="rounded-control bg-bg-2 p-1.5 text-danger hover:brightness-110" title="Delete">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <Field label="Description">
              <input value={draft.description} onChange={(e) => patch({ description: e.target.value })} className="w-full rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-ink-0" />
            </Field>
            <Field label="Tone prompt (steers Claude)">
              <textarea value={draft.tonePrompt} onChange={(e) => patch({ tonePrompt: e.target.value })} rows={4} className="w-full rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-ink-0" />
            </Field>
            <Field label="Edit notes (learned)">
              <textarea
                value={draft.editNotes ?? ""}
                onChange={(e) => patch({ editNotes: e.target.value })}
                rows={3}
                placeholder="Learned automatically from your posted vlogs vs. raw footage — editable."
                className="w-full rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-ink-0"
              />
            </Field>

            <div className="space-y-1.5">
              <button
                onClick={learnFromExports}
                disabled={busy || draft.builtin}
                className="flex items-center gap-1.5 rounded-card border border-dashed border-line-1 bg-bg-2 px-2.5 py-1.5 text-[11px] text-ink-1 hover:border-accent hover:text-ink-0 disabled:opacity-40"
              >
                <Sparkles className="h-3 w-3" /> Learn from my exports
              </button>
              {learnNotes.length > 0 && (
                <ul className="space-y-0.5 pl-1 text-[11px] text-ink-2">
                  {learnNotes.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <Field label="Caption template">
                <select value={draft.captionTemplate} onChange={(e) => patch({ captionTemplate: e.target.value })} className="w-full rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-ink-0">
                  {CAPTION_TEMPLATE_OPTIONS.map((t) => (
                    <option key={t} value={t}>{t || "(none)"}</option>
                  ))}
                </select>
              </Field>
              <Field label="Style preset">
                <select value={draft.stylePreset} onChange={(e) => patch({ stylePreset: e.target.value })} className="w-full rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-ink-0">
                  <option value="">(none)</option>
                  {STYLE_PRESETS.map((s) => (
                    <option key={s.name} value={s.name}>{s.name}</option>
                  ))}
                </select>
              </Field>
              <Field label={`Meme intensity: ${draft.memeIntensity}/3`}>
                <input type="range" min={0} max={3} step={1} value={draft.memeIntensity} onChange={(e) => patch({ memeIntensity: Number(e.target.value) })} className="w-full accent-[var(--accent)]" />
              </Field>
              <Field label="Emoji policy">
                <select value={draft.emojiPolicy} onChange={(e) => patch({ emojiPolicy: e.target.value as Persona["emojiPolicy"] })} className="w-full rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-ink-0">
                  {EMOJI_POLICY_OPTIONS.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </Field>
            </div>

            <Field label="SFX palette (comma-separated)">
              <input value={draft.sfxPalette.join(", ")} onChange={(e) => patch({ sfxPalette: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} className="w-full rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-ink-0" />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Hashtags (comma-separated)">
                <input value={draft.hashtags.join(", ")} onChange={(e) => patch({ hashtags: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} className="w-full rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-ink-0" />
              </Field>
              <Field label="Call to action">
                <input value={draft.cta} onChange={(e) => patch({ cta: e.target.value })} className="w-full rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-ink-0" />
              </Field>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Button size="sm" onClick={saveDraft} disabled={busy}>
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Save changes"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center text-xs text-ink-2">
            Select or create a mode.
          </div>
        )}
      </div>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="micro-label mb-1">{label}</div>
      {children}
    </label>
  );
}

/**
 * Wave 16-Q2: "Save as Template" dialog. Persists the current project's layout
 * (tracks + items), style, and canvas format as a reusable user template, with
 * every media reference stripped to an empty slot. Prefills the name from the
 * project name.
 */
function SaveAsTemplateDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const project = useEditorStore((s) => s.project);
  const projectId = useEditorStore((s) => s.projectId);
  const [name, setName] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (open && project) {
      setName(`${project.name} template`);
      setDescription("");
      setBusy(false);
    }
  }, [open, project]);

  const save = async () => {
    if (!projectId) return;
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error("Template needs a name");
      return;
    }
    setBusy(true);
    try {
      const { template } = await engine.saveAsTemplate(projectId, {
        name: trimmed,
        description: description.trim() || undefined,
      });
      toast.success(
        `Saved template "${template.name}"` +
          (template.slotCount > 0
            ? ` · ${template.slotCount} media slot${template.slotCount === 1 ? "" : "s"}`
            : ""),
      );
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save template");
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title="Save as Template">
      <div className="flex flex-col gap-4">
        <p className="text-xs leading-relaxed text-ink-1">
          Saves this project&apos;s layout, style, and canvas format as a
          reusable template. Your footage is replaced with empty slots — pick the
          template under <span className="text-ink-0">New project → My templates</span> and
          fill in fresh media.
        </p>
        <label className="flex flex-col gap-1">
          <span className="micro-label">Name</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !busy) void save();
            }}
            className="h-9 w-full rounded-control border border-line-1 bg-bg-0 px-3 text-sm text-ink-0 outline-none focus:border-accent"
            placeholder="Template name"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="micro-label">Description (optional)</span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={2}
            className="w-full resize-none rounded-control border border-line-1 bg-bg-0 px-3 py-2 text-sm text-ink-0 outline-none focus:border-accent"
            placeholder="What is this template for?"
          />
        </label>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void save()} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <BookmarkPlus className="h-4 w-4" />}
            Save template
          </Button>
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
        className="h-6 w-44 rounded-control border border-accent bg-bg-0 px-1.5 text-sm text-ink-0 outline-none"
      />
    );
  }

  return (
    <button
      className="max-w-56 truncate text-sm font-semibold text-ink-0 transition-colors hover:text-accent"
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
  // ENGINE_URL is "" whenever the page is reached by any hostname other than
  // localhost (same-origin behind a proxy). The copied command then read
  // `claude mcp add ... lyra /mcp` — a relative path no MCP client can dial,
  // so "Connect Claude" handed out an endpoint that never connected. Resolve
  // it the way engineWsUrl does: against the page's own origin.
  const base =
    /^https?:\/\//.test(ENGINE_URL)
      ? ENGINE_URL
      : typeof window !== "undefined"
        ? `${window.location.origin}${ENGINE_URL}`
        : ENGINE_URL;
  const mcpUrl = `${base}/mcp`;
  const command = `claude mcp add --transport http lyra ${mcpUrl}`;

  return (
    <Dialog open={open} onClose={onClose} title="Connect Claude">
      <div className="flex flex-col gap-4">
        <p className="text-xs leading-relaxed text-ink-1">
          Lyra&apos;s engine exposes an MCP server. Point Claude (or any MCP
          client) at it and ask it to edit this project — changes appear live in
          this editor.
        </p>
        <CopyRow label="MCP endpoint" value={mcpUrl} />
        <CopyRow label="Claude Code" value={command} mono />
        <p className="text-[11px] text-ink-2">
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
      <div className="micro-label mb-1">
        {label}
      </div>
      <div className="flex items-center gap-2">
        <code
          className={`min-w-0 flex-1 truncate rounded-control border border-line-0 bg-bg-0 px-2 py-1.5 text-xs text-ink-0 ${
            mono ? "font-mono" : ""
          }`}
          title={value}
        >
          {value}
        </code>
        <Button size="icon" variant="ghost" onClick={() => void copy()} title="Copy">
          {copied ? (
            <Check className="h-3.5 w-3.5 text-accent" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </Button>
      </div>
    </div>
  );
}
