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
  Ratio,
  Check,
} from "lucide-react";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";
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

export function RightRail() {
  const railDrawer = useEditorStore((s) => s.railDrawer);
  const setRailDrawer = useEditorStore((s) => s.setRailDrawer);
  const requestLeftTab = useEditorStore((s) => s.requestLeftTab);
  const runOp = useEditorStore((s) => s.runOp);
  const playhead = useEditorStore((s) => s.playhead);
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
    <div className="flex w-14 shrink-0 flex-col items-center gap-1 border-l border-zinc-800 bg-zinc-900 py-2">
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

      <div className="my-1 h-px w-7 bg-zinc-800" />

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
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className={cn(
        "group relative flex h-10 w-10 items-center justify-center rounded-lg transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500",
        disabled
          ? "cursor-not-allowed text-zinc-700"
          : active
            ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/40"
            : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100",
      )}
    >
      <span className="[&>svg]:h-[18px] [&>svg]:w-[18px]">{icon}</span>
      {/* Tooltip */}
      <span className="pointer-events-none absolute right-full mr-2 whitespace-nowrap rounded bg-zinc-950 px-2 py-1 text-[11px] text-zinc-200 opacity-0 shadow-lg ring-1 ring-zinc-800 transition-opacity duration-150 group-hover:opacity-100">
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
    void onResize("resizeCanvas", { width: w, height: h }).catch((e) =>
      toast.error(e instanceof Error ? e.message : "Resize failed"),
    );
  };

  return (
    <div
      ref={ref}
      className="absolute right-full top-0 z-50 mr-2 w-48 overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900 py-1 shadow-2xl"
    >
      <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-500">
        Canvas size
      </div>
      {CANVAS_PRESETS.map((p) => {
        const active =
          project?.width === p.width && project?.height === p.height;
        return (
          <button
            key={p.label}
            onClick={() => resize(p.width, p.height)}
            className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
          >
            <span>
              {p.label}
              <span className="ml-1 text-[10px] text-zinc-600">
                {p.width}×{p.height}
              </span>
            </span>
            {active && <Check className="h-3.5 w-3.5 text-violet-400" />}
          </button>
        );
      })}
    </div>
  );
}
