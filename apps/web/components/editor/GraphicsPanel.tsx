"use client";
import * as React from "react";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";

/**
 * "Graphics" tab: cards for the built-in motion-graphic presets
 * (packages/compositions motion-presets). Each card shows a mini CSS mock of
 * the preset's look; clicking adds a `motionGraphic` item at the playhead via
 * the `addItem` op with sensible default props. Edit props in the Inspector.
 */

interface PresetDef {
  preset: string;
  label: string;
  duration: number;
  props: Record<string, unknown>;
}

const ACCENT = "#8b5cf6";

const PRESETS: PresetDef[] = [
  {
    preset: "lowerThird",
    label: "Lower Third",
    duration: 4,
    props: { title: "Your Name", subtitle: "Your Role", accentColor: ACCENT },
  },
  {
    preset: "titleCard",
    label: "Title Card",
    duration: 4,
    props: { title: "Big Title", subtitle: "A subtitle", accentColor: ACCENT },
  },
  {
    preset: "statCounter",
    label: "Stat Counter",
    duration: 4,
    props: {
      value: 100,
      prefix: "",
      suffix: "+",
      label: "Happy users",
      accentColor: ACCENT,
    },
  },
  {
    preset: "calloutBox",
    label: "Callout Box",
    duration: 4,
    props: { title: "Pro tip", body: "Something worth noting", accentColor: ACCENT },
  },
  {
    preset: "progressBar",
    label: "Progress Bar",
    duration: 4,
    props: { label: "Progress", value: 75, accentColor: ACCENT },
  },
  {
    preset: "endCard",
    label: "End Card",
    duration: 5,
    props: { title: "Thanks for watching", cta: "Subscribe", accentColor: ACCENT },
  },
];

/** Tiny CSS mockups of each preset for the card thumbnails. */
function MiniPreview({ preset }: { preset: string }) {
  const base = "relative h-full w-full overflow-hidden rounded bg-zinc-950";
  switch (preset) {
    case "lowerThird":
      return (
        <div className={base}>
          <div className="absolute bottom-2 left-2">
            <div className="mb-0.5 h-0.5 w-6 rounded bg-violet-500" />
            <div className="rounded-sm border-l-2 border-violet-500 bg-zinc-800/90 px-1.5 py-1">
              <div className="h-1.5 w-12 rounded-sm bg-zinc-200" />
              <div className="mt-0.5 h-1 w-8 rounded-sm bg-zinc-500" />
            </div>
          </div>
        </div>
      );
    case "titleCard":
      return (
        <div className={`${base} flex flex-col items-center justify-center gap-1`}>
          <div className="h-2 w-16 rounded-sm bg-zinc-100" />
          <div className="h-1 w-10 rounded-sm bg-violet-400" />
        </div>
      );
    case "statCounter":
      return (
        <div className={`${base} flex flex-col items-center justify-center gap-1`}>
          <span className="text-lg font-black leading-none text-violet-400">100+</span>
          <div className="h-1 w-10 rounded-sm bg-zinc-500" />
        </div>
      );
    case "calloutBox":
      return (
        <div className={base}>
          <div className="absolute right-1.5 top-1.5 w-14 rounded border border-violet-500 bg-zinc-900 p-1">
            <div className="h-1 w-8 rounded-sm bg-violet-400" />
            <div className="mt-0.5 h-1 w-10 rounded-sm bg-zinc-500" />
          </div>
        </div>
      );
    case "progressBar":
      return (
        <div className={`${base} flex flex-col justify-end gap-1 p-2`}>
          <div className="h-1 w-8 rounded-sm bg-zinc-300" />
          <div className="h-1.5 w-full rounded-full bg-zinc-700">
            <div className="h-full w-3/4 rounded-full bg-violet-500" />
          </div>
        </div>
      );
    case "endCard":
      return (
        <div className={`${base} flex flex-col items-center justify-center gap-1`}>
          <div className="h-1.5 w-14 rounded-sm bg-zinc-100" />
          <div className="rounded-full bg-violet-500 px-2 py-0.5">
            <div className="h-1 w-6 rounded-sm bg-white/90" />
          </div>
        </div>
      );
    default:
      return <div className={base} />;
  }
}

export function GraphicsPanel() {
  const runOp = useEditorStore((s) => s.runOp);
  const playhead = useEditorStore((s) => s.playhead);

  const add = async (def: PresetDef) => {
    const start = Math.max(0, playhead);
    try {
      await runOp("addItem", {
        item: {
          type: "motionGraphic",
          code: "",
          props: { preset: def.preset, ...def.props },
          assetRefs: [],
          start,
          end: start + def.duration,
        },
      });
      toast.success(`Added ${def.label}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not add graphic");
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3">
      <p className="mb-2 text-[11px] text-zinc-600">
        Click to add at the playhead. Edit text &amp; colors in the Inspector.
      </p>
      <div className="grid grid-cols-2 gap-2">
        {PRESETS.map((p) => (
          <button
            key={p.preset}
            onClick={() => void add(p)}
            className="group flex flex-col gap-1 rounded-lg border border-zinc-800 bg-zinc-800/40 p-1.5 text-left transition-colors hover:border-violet-500/60"
            title={`Add ${p.label} at playhead`}
          >
            <div className="aspect-video w-full">
              <MiniPreview preset={p.preset} />
            </div>
            <span className="truncate px-0.5 text-[11px] font-medium text-zinc-300 group-hover:text-zinc-100">
              {p.label}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
