"use client";
import * as React from "react";
import {
  Type,
  Sparkles,
  Captions,
  LayoutTemplate,
  Wand2,
  Film,
  Music,
  Mic,
  Video,
  Ratio,
  Check,
  Activity,
  Loader2,
  Palette,
  ImageIcon,
  Stethoscope,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";
import { engine } from "@/lib/engine-client";
import { newTextItem } from "@/lib/item-factory";
import { cn } from "@/lib/utils";

/**
 * Vyra-style vertical icon rail on the right edge. Each button routes to a
 * quick-action or opens a drawer:
 *   Text        → add a title at the playhead
 *   Graphics    → open the preset browser drawer
 *   Captions    → auto-caption from timeline transcripts (hint if none)
 *   Layouts     → disabled ("soon")
 *   Effects     → focus the Inspector effects (select something first)
 *   Media       → focus the left Assets panel
 *   Audio       → focus the left Assets panel (audio)
 *   Voice Over  → open the voice-over recorder drawer
 *   Resize      → canvas-size popover (relocated from the TopBar)
 */

const CANVAS_PRESETS: Array<{ label: string; width: number; height: number }> = [
  { label: "1080p landscape", width: 1920, height: 1080 },
  { label: "720p landscape", width: 1280, height: 720 },
  { label: "Vertical 9:16", width: 1080, height: 1920 },
  { label: "Square 1:1", width: 1080, height: 1080 },
];

/**
 * Lets RailButton render labels in the sheet without threading a prop through
 * every call site. On touch there is no hover, so the desktop tooltip never
 * appears — the sheet shows the label inline instead.
 */
const SheetContext = React.createContext(false);

/**
 * `variant="sheet"` reflows the rail into a wrapping grid for the mobile
 * bottom sheet; "rail" is the desktop vertical column.
 */
export function RightRail({ variant = "rail" }: { variant?: "rail" | "sheet" }) {
  const railDrawer = useEditorStore((s) => s.railDrawer);
  const setRailDrawer = useEditorStore((s) => s.setRailDrawer);
  const requestLeftTab = useEditorStore((s) => s.requestLeftTab);
  const runOp = useEditorStore((s) => s.runOp);
  const runOps = useEditorStore((s) => s.runOps);
  const playhead = useEditorStore((s) => s.playhead);
  const scopesOpen = useEditorStore((s) => s.scopesOpen);
  const setScopesOpen = useEditorStore((s) => s.setScopesOpen);
  const [resizeOpen, setResizeOpen] = React.useState(false);
  const [captioning, setCaptioning] = React.useState(false);
  const [branding, setBranding] = React.useState(false);
  const [thumbnailing, setThumbnailing] = React.useState(false);
  const router = useRouter();
  // Live analysis progress, straight off the asset:update broadcasts — the rail
  // shows how many clips are still queued/transcribing so the user can tell the
  // work is in flight instead of re-clicking to find out.
  const assets = useEditorStore((s) => s.assets);
  const diagProjectId = useEditorStore((s) => s.projectId);
  const docVersion = useEditorStore((s) => s.version);
  const [issues, setIssues] = React.useState<{ errors: number; warnings: number; autoFixable: number } | null>(null);
  const [checking, setChecking] = React.useState(false);

  // Re-check after edits settle. These are document states that render
  // plausibly and are wrong — a caption whose words drifted out of its own
  // window renders BLANK, and nothing in the editor shows that. Waiting for the
  // user to run a check means they find out from the exported file.
  // Debounced because a ripple lands dozens of versions in a second.
  React.useEffect(() => {
    if (!diagProjectId) return;
    let cancelled = false;
    const t = setTimeout(() => {
      engine
        .diagnoseProject(diagProjectId)
        .then((r) => { if (!cancelled) setIssues({ errors: r.errors, warnings: r.warnings, autoFixable: r.autoFixable }); })
        .catch(() => { /* a failed check must never break the rail */ });
    }, 1200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [diagProjectId, docVersion]);

  const runCheck = async () => {
    if (!diagProjectId) return;
    setChecking(true);
    try {
      const r = await engine.diagnoseProject(diagProjectId);
      setIssues({ errors: r.errors, warnings: r.warnings, autoFixable: r.autoFixable });
      if (r.findings.length === 0) {
        toast.success("No problems found.");
        return;
      }
      const worst = r.findings.slice(0, 3).map((f) => f.message).join("\n");
      if (r.autoFixable > 0) {
        toast.message(`${r.findings.length} issue${r.findings.length === 1 ? "" : "s"} — ${r.autoFixable} fixable automatically`, {
          description: worst,
          action: {
            label: `Fix ${r.autoFixable}`,
            onClick: () => {
              void engine
                .fixProject(diagProjectId)
                .then(() => toast.success("Applied the safe fixes."))
                .catch((e) => toast.error(e instanceof Error ? e.message : "Could not apply fixes"));
            },
          },
        });
      } else {
        toast.message(`${r.findings.length} issue${r.findings.length === 1 ? "" : "s"} — none safe to fix automatically`, { description: worst });
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Check failed");
    } finally {
      setChecking(false);
    }
  };
  const analysingCount = React.useMemo(
    () =>
      assets.filter(
        (a) => a.analysis?.state === "queued" || a.analysis?.state === "running",
      ).length,
    [assets],
  );

  const addText = async () => {
    try {
      await runOp("addItem", newTextItem(playhead));
      toast.success("Added text");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not add text");
    }
  };

  const quickCaptions = async () => {
    const { project, assets } = useEditorStore.getState();
    if (!project) return;
    // Does any placed video/audio item have a transcript?
    const placed = project.tracks
      .flatMap((t) => t.items)
      .filter((i) => i.type === "video" || i.type === "audio");
    const byId = new Map(assets.map((a) => [a.id, a]));
    const hasTranscript = placed.some((i) => {
      const aid = (i as { assetId?: string }).assetId;
      const a = aid ? byId.get(aid) : undefined;
      return a?.transcript != null;
    });
    if (!hasTranscript) {
      requestLeftTab("transcript");
      if (placed.length === 0) {
        toast.message("Place a video or audio clip on the timeline first.");
        return;
      }
      // Clips are placed but none has a transcript. That is not necessarily
      // "still analyzing" — analysis runs once on upload, so a failed pass
      // stays failed forever. Kick it off rather than telling the user to wait
      // for something that will never happen on its own.
      try {
        const { count, alreadyQueued } = await engine.analyzeMissing(project.id);
        toast.message(
          count > 0
            ? `Transcribing ${count} clip${count === 1 ? "" : "s"}… captions will be available when it finishes.`
            : alreadyQueued > 0
              ? `Already transcribing ${alreadyQueued} clip${alreadyQueued === 1 ? "" : "s"} — captions will be available when it finishes.`
              : "Nothing left to transcribe.",
        );
      } catch (e) {
        toast.error(
          e instanceof Error ? e.message : "Could not start transcription",
        );
      }
      return;
    }
    // Transcripts exist — actually add the captions. This used to tell the user
    // to go ask Claude, which was the only way to reach `addCaptions`; the
    // builder is now shared with a REST route, so the button does the work.
    // Ops go through runOps so captions land in the normal undo history.
    //
    // `replace` when captions already exist: captions are additive, so without
    // it a second click stacks a duplicate set on top of the first — which is
    // exactly what happens when someone re-clicks because nothing told them the
    // first run had finished.
    setCaptioning(true);
    try {
      const existing = project.tracks
        .flatMap((t) => t.items)
        .filter((i) => i.type === "caption").length;
      const { ops, count, speakers, replaced, styleSource } =
        await engine.planCaptions(project.id, { replace: existing > 0 });
      await runOps(ops);
      const note = speakers.length > 1 ? ` across ${speakers.length} speakers` : "";
      // Name the style source: the user should not have to guess whether the
      // reference video actually drove the look.
      const styled = styleSource.startsWith("reference:")
        ? ` Styled from reference “${styleSource.slice("reference:".length)}”.`
        : styleSource === "brand"
          ? " Styled from your brand kit."
          : "";
      toast.success(
        (replaced > 0
          ? `Replaced ${replaced} caption${replaced === 1 ? "" : "s"} with ${count} new one${count === 1 ? "" : "s"}${note}.`
          : `Added ${count} caption${count === 1 ? "" : "s"}${note}.`) + styled,
      );
    } catch (e) {
      requestLeftTab("transcript");
      toast.error(e instanceof Error ? e.message : "Could not add captions");
    } finally {
      setCaptioning(false);
    }
  };

  /**
   * Second pass of the reference-then-brand workflow: recolour + re-typeface
   * what is already on the timeline to the brand kit, without disturbing the
   * reference-derived size/position/timing.
   */
  const applyBrand = async () => {
    const { project } = useEditorStore.getState();
    if (!project) return;
    setBranding(true);
    try {
      const { ops, captionsRestyled, textRestyled, mapping, brandName } =
        await engine.planBrandApply(project.id);
      await runOps(ops);
      const bits = [
        captionsRestyled > 0 ? `${captionsRestyled} caption${captionsRestyled === 1 ? "" : "s"}` : "",
        textRestyled > 0 ? `${textRestyled} title${textRestyled === 1 ? "" : "s"}` : "",
      ].filter(Boolean);
      toast.success(
        `Applied ${brandName} to ${bits.join(" and ")} — ${mapping.font.split(",")[0]}, ${mapping.fill} on ${mapping.stroke}.`,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not apply brand");
    } finally {
      setBranding(false);
    }
  };

  /**
   * One click → a thumbnail. The studio page still exists for fine-tuning,
   * but the default path no longer sends the user to a blank canvas: the
   * engine picks the best frame in the cut, composes the preset with the
   * project name and saves it. The toast offers the studio to tweak it.
   */
  const makeThumbnail = async () => {
    const { project } = useEditorStore.getState();
    if (!project) return;
    setThumbnailing(true);
    try {
      const res = await engine.bestThumbnail(project.id, { title: project.name });
      const at = `${Math.floor(res.pick.tSeconds / 60)}:${String(Math.floor(res.pick.tSeconds % 60)).padStart(2, "0")}`;
      toast.success(
        `Thumbnail saved from ${res.pick.filename} at ${at} — ${res.pick.reason}.`,
        {
          action: {
            label: "Open studio",
            onClick: () => router.push(`/project/${project.id}/thumbnail`),
          },
          duration: 8000,
        },
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not make a thumbnail");
    } finally {
      setThumbnailing(false);
    }
  };

  const focusEffects = () => {
    const { selection } = useEditorStore.getState();
    if (selection.length === 0) {
      toast.message("Select a clip first, then add effects in the Inspector.");
      return;
    }
    window.dispatchEvent(new CustomEvent("lyra:focus-effects"));
  };

  return (
    <SheetContext.Provider value={variant === "sheet"}>
    <div
      className={cn(
        "surface-panel relative z-10 bg-bg-2",
        variant === "rail"
          ? "flex w-14 shrink-0 flex-col items-center gap-1.5 border-l border-line-1 py-2.5"
          : "grid grid-cols-4 gap-2 p-3",
      )}
    >
      <RailButton icon={<Type />} label="Text" onClick={() => void addText()} />
      <RailButton
        icon={<Sparkles />}
        label="Graphics"
        active={railDrawer === "presets"}
        onClick={() =>
          setRailDrawer(railDrawer === "presets" ? null : "presets")
        }
      />
      <RailButton
        icon={<Captions />}
        label={
          captioning
            ? "Adding captions…"
            : analysingCount > 0
              ? `Captions — ${analysingCount} clip${analysingCount === 1 ? "" : "s"} still being analyzed`
              : "Captions"
        }
        onClick={quickCaptions}
        busy={captioning}
        badge={analysingCount}
      />
      <RailButton
        icon={<Palette />}
        label={branding ? "Applying brand…" : "Apply brand colours + fonts"}
        onClick={applyBrand}
        busy={branding}
      />
      <RailButton
        icon={<ImageIcon />}
        label={thumbnailing ? "Picking the best frame…" : "Thumbnail — best frame, one click"}
        onClick={() => void makeThumbnail()}
        busy={thumbnailing}
      />
      <RailButton
        icon={<LayoutTemplate />}
        label="Layouts (soon)"
        disabled
        onClick={() => {}}
      />
      <RailButton
        icon={<Stethoscope />}
        label={
          issues === null
            ? "Check project"
            : issues.errors > 0
              ? `Check project — ${issues.errors} problem${issues.errors === 1 ? "" : "s"}`
              : issues.warnings > 0
                ? `Check project — ${issues.warnings} warning${issues.warnings === 1 ? "" : "s"}`
                : "Check project — all clear"
        }
        onClick={() => void runCheck()}
        busy={checking}
        badge={issues ? issues.errors + issues.warnings : undefined}
      />
      <RailButton icon={<Wand2 />} label="Effects" onClick={focusEffects} />
      <RailButton
        icon={<Film />}
        label="Media"
        onClick={() => requestLeftTab("assets")}
      />
      <RailButton
        icon={<Music />}
        label="Audio / Music"
        onClick={() => requestLeftTab("assets")}
      />
      <RailButton
        icon={<Mic />}
        label="Voice Over"
        active={railDrawer === "voiceover"}
        onClick={() =>
          setRailDrawer(railDrawer === "voiceover" ? null : "voiceover")
        }
      />
      <RailButton
        icon={<Video />}
        label="Record"
        active={railDrawer === "record"}
        onClick={() =>
          setRailDrawer(railDrawer === "record" ? null : "record")
        }
      />

      <div
        className={cn(
          "h-px bg-line-0",
          variant === "rail" ? "my-1 w-7" : "col-span-4 my-1 w-full",
        )}
      />

      <RailButton
        icon={<Activity />}
        label="Color scopes"
        active={scopesOpen}
        onClick={() => setScopesOpen(!scopesOpen)}
      />

      <div className="relative">
        <RailButton
          icon={<Ratio />}
          label="Resize canvas"
          active={resizeOpen}
          onClick={() => setResizeOpen((v) => !v)}
        />
        {resizeOpen && (
          <ResizePopover onClose={() => setResizeOpen(false)} onResize={runOp} />
        )}
      </div>
    </div>
    </SheetContext.Provider>
  );
}

function RailButton({
  icon,
  label,
  onClick,
  active,
  disabled,
  busy,
  badge,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  /** Swaps the icon for a spinner — the action is running right now. */
  busy?: boolean;
  /** Small count in the corner (e.g. clips still being analyzed). */
  badge?: number;
}) {
  const inSheet = React.useContext(SheetContext);
  return (
    <button
      onClick={onClick}
      disabled={disabled || busy}
      title={label}
      aria-label={label}
      className={cn(
        "group relative flex items-center justify-center rounded-control transition-all duration-[140ms] ease-[cubic-bezier(.2,.8,.2,1)]",
        inSheet
          ? "h-[68px] w-full flex-col gap-1.5 px-1 text-[10.5px] font-medium leading-tight"
          : "h-11 w-11",
        disabled
          ? "cursor-not-allowed text-ink-2"
          : active
            ? "bg-accent text-accent-ink shadow-raise"
            : "text-ink-1 hover:bg-bg-4 hover:text-ink-0",
      )}
    >
      <span className="[&>svg]:h-[18px] [&>svg]:w-[18px]">
        {busy ? <Loader2 className="animate-spin" /> : icon}
      </span>
      {/* Pending count — lets the user see work is still in flight without
          having to re-click the button to find out. */}
      {!busy && badge != null && badge > 0 && (
        <span className="absolute right-0.5 top-0.5 min-w-[15px] rounded-full bg-accent px-1 text-[9px] font-bold leading-[15px] text-accent-ink">
          {badge > 99 ? "99+" : badge}
        </span>
      )}
      {/* In the sheet the label is inline — there is no hover to reveal it. */}
      {inSheet && <span className="text-center">{label}</span>}
      {/* Tooltip (desktop rail only — the sheet shows the label inline) */}
      <span
        className={cn(
          "surface-float pointer-events-none absolute right-full z-50 mr-2 whitespace-nowrap rounded-control border border-line-0 px-2.5 py-1.5 text-[11.5px] text-ink-0 opacity-0 transition-opacity duration-[140ms] group-hover:opacity-100",
          inSheet && "hidden",
        )}
      >
        {label}
      </span>
    </button>
  );
}

function ResizePopover({
  onClose,
  onResize,
}: {
  onClose: () => void;
  onResize: (op: string, args: Record<string, unknown>) => Promise<void>;
}) {
  const project = useEditorStore((s) => s.project);
  const projectId = useEditorStore((s) => s.projectId);
  const [autoReframe, setAutoReframe] = React.useState(true);
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [onClose]);

  const resize = (w: number, h: number) => {
    onClose();
    const doReframe = autoReframe;
    void (async () => {
      try {
        // 1. Resize the canvas first (the reframe targets the new dims).
        await onResize("resizeCanvas", { width: w, height: h });
        if (!doReframe || !projectId) {
          toast.success(`Canvas resized to ${w}×${h}`);
          return;
        }
        // 2. Reframe placed video items to follow the subject on the new aspect.
        const t = toast.loading("Auto-reframing content…");
        try {
          const res = await engine.reframe(projectId, {
            targetWidth: w,
            targetHeight: h,
          });
          const n = res.results.length;
          if (n === 0) {
            toast.success(`Canvas resized to ${w}×${h}`, { id: t });
          } else {
            const det = res.results[0]?.detector ?? "";
            toast.success(
              `Reframed ${n} clip${n === 1 ? "" : "s"} to ${w}×${h}` +
                (det ? ` · ${det}` : ""),
              { id: t },
            );
          }
        } catch (e) {
          toast.error(
            e instanceof Error ? e.message : "Auto-reframe failed",
            { id: t },
          );
        }
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Resize failed");
      }
    })();
  };

  return (
    <div
      ref={ref}
      className="surface-float absolute right-full top-0 z-50 mr-2 w-56 overflow-hidden rounded-modal border border-line-0 p-1"
    >
      <div className="micro-label px-3 py-1.5">
        Canvas size
      </div>
      {CANVAS_PRESETS.map((p) => {
        const active =
          project?.width === p.width && project?.height === p.height;
        return (
          <button
            key={p.label}
            onClick={() => resize(p.width, p.height)}
            className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-ink-1 transition-colors hover:bg-bg-3 hover:text-ink-0"
          >
            <span>
              {p.label}
              <span className="ml-1 font-mono tabular-nums text-[11px] text-ink-2">
                {p.width}×{p.height}
              </span>
            </span>
            {active && <Check className="h-3.5 w-3.5 text-accent" />}
          </button>
        );
      })}

      <div className="my-1 h-px w-full bg-line-0" />
      <label className="flex cursor-pointer items-start gap-2 px-3 py-1.5 text-xs text-ink-1 transition-colors hover:text-ink-0">
        <input
          type="checkbox"
          checked={autoReframe}
          onChange={(e) => setAutoReframe(e.target.checked)}
          className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-accent"
        />
        <span>
          Auto-reframe content
          <span className="block text-[11px] leading-tight text-ink-2">
            Track the subject and pan the crop to the new aspect.
          </span>
        </span>
      </label>
    </div>
  );
}
