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
} from "lucide-react";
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
  const playhead = useEditorStore((s) => s.playhead);
  const scopesOpen = useEditorStore((s) => s.scopesOpen);
  const setScopesOpen = useEditorStore((s) => s.setScopesOpen);
  const [resizeOpen, setResizeOpen] = React.useState(false);

  const addText = async () => {
    try {
      await runOp("addItem", newTextItem(playhead));
      toast.success("Added text");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not add text");
    }
  };

  const quickCaptions = () => {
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
      toast.message(
        "No transcript yet — place a video/audio clip and wait for analysis, then ask Claude to add captions.",
      );
      return;
    }
    requestLeftTab("transcript");
    toast.message(
      "Transcript ready. Ask Claude “add captions” to auto-generate styled captions from the timeline.",
    );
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
      <RailButton icon={<Captions />} label="Captions" onClick={quickCaptions} />
      <RailButton
        icon={<LayoutTemplate />}
        label="Layouts (soon)"
        disabled
        onClick={() => {}}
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
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
}) {
  const inSheet = React.useContext(SheetContext);
  return (
    <button
      onClick={onClick}
      disabled={disabled}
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
      <span className="[&>svg]:h-[18px] [&>svg]:w-[18px]">{icon}</span>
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
