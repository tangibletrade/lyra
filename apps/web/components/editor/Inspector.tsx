"use client";
import * as React from "react";
import type { CaptionStyle, Item, Mask, Project } from "@lyra/timeline";
import {
  EFFECT_REGISTRY,
  listEffects,
  CAPTION_TEMPLATES,
  CaptionRenderMode,
} from "@lyra/timeline";

/** Human labels for the renderMode dropdown; falls back to the raw value. */
const CAPTION_RENDER_MODE_LABELS: Record<string, string> = {
  default: "Default",
  highlight: "Highlight",
  "word-by-word": "Word by word",
  "slide-up": "Slide up",
  "slide-left": "Slide left",
};

/** Faces loaded for video text (see packages/compositions/src/fonts.ts). */
const CAPTION_FONTS = ["Anton", "Baloo 2", "Nunito", "Inter"];
import {
  Plus,
  Trash2,
  Wand2,
  Square,
  Circle,
  X,
  Scissors,
  Loader2,
  ChevronRight,
  ChevronsUpDown,
  Film,
  Music,
  Image as ImageIcon,
  Type as TypeIcon,
  Captions as CaptionsIcon,
  Sparkles,
  Copy,
  AlignStartVertical,
  AlignCenterVertical,
  AlignEndVertical,
  Crop,
  ZoomIn,
  Snowflake,
  Zap,
  Vibrate,
  MousePointerSquareDashed,
} from "lucide-react";
import { toast } from "sonner";
import { engine, type EngineAsset } from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { speakerColor, speakerDisplayName } from "@/lib/speakers";
import { useEditorStore } from "@/state/editor-store";
import { useDebouncedOp } from "./useDebouncedOp";
import { findItemById, useTimelineActions } from "./timeline-actions";
import { KeyframeControl } from "./keyframe-control";
import { ScrubNumber } from "@/components/ui/scrub-number";
import { Slider } from "@/components/ui/slider";
import { Dropdown, DropdownItem } from "@/components/ui/dropdown";
import { Timecode } from "@/components/ui/timecode";

/** Visual items that support a CSS mix-blend-mode. */
const BLEND_MODES = [
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "difference",
  "hue",
  "saturation",
  "color",
  "luminosity",
] as const;
const BLENDABLE_TYPES = new Set([
  "video",
  "image",
  "text",
  "shape",
  "caption",
  "motionGraphic",
]);

/** Wave 16-Q1: item types that support boundary transitions (visual only). */
const TRANSITIONABLE_TYPES = new Set([
  "video",
  "image",
  "text",
  "shape",
  "caption",
  "motionGraphic",
]);
const TRANSITION_KINDS = [
  "crossfade",
  "fade-black",
  "wipe-left",
  "wipe-right",
  "push-up",
  "blur",
] as const;

/** Deep-set a dotted path into a cloned object (for optimistic local patch). */
export function setPath<T>(obj: T, path: string, value: unknown): T {
  const clone = structuredClone(obj);
  const keys = path.split(".");
  let cur = clone as Record<string, unknown>;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i]!;
    if (typeof cur[k] !== "object" || cur[k] == null) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]!] = value;
  return clone;
}

export function patchLocalItem(
  project: Project,
  itemId: string,
  mutate: (i: Item) => Item,
): Project {
  return {
    ...project,
    tracks: project.tracks.map((t) => ({
      ...t,
      items: t.items.map((i) => (i.id === itemId ? mutate(i) : i)),
    })),
  };
}

/** Type icon shown in the sticky selection header. */
const TYPE_ICON: Record<string, React.ReactNode> = {
  video: <Film className="h-3.5 w-3.5" />,
  audio: <Music className="h-3.5 w-3.5" />,
  image: <ImageIcon className="h-3.5 w-3.5" />,
  text: <TypeIcon className="h-3.5 w-3.5" />,
  shape: <Square className="h-3.5 w-3.5" />,
  caption: <CaptionsIcon className="h-3.5 w-3.5" />,
  motionGraphic: <Sparkles className="h-3.5 w-3.5" />,
};

// `width` accepts a string so the mobile sheet can pass "100%" instead of a
// desktop pixel column.
export function Inspector({ width = 288 }: { width?: number | string }) {
  const project = useEditorStore((s) => s.project);
  const selection = useEditorStore((s) => s.selection);
  const patchLocal = useEditorStore((s) => s.patchLocal);
  const debounced = useDebouncedOp();
  const asideRef = React.useRef<HTMLElement>(null);

  // Rail "Effects" button → scroll the effects section into view + flash it.
  React.useEffect(() => {
    const onFocus = () => {
      const el = asideRef.current?.querySelector("[data-effects-section]");
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.classList.add("lyra-flash");
        window.setTimeout(() => el.classList.remove("lyra-flash"), 800);
      }
    };
    window.addEventListener("lyra:focus-effects", onFocus as EventListener);
    return () =>
      window.removeEventListener("lyra:focus-effects", onFocus as EventListener);
  }, []);

  const item =
    project && selection.length === 1
      ? findItemById(project, selection[0]!)
      : undefined;

  if (!project) return null;

  // Multi-select: shared actions instead of a blank panel (item 6).
  if (!item && selection.length > 1) {
    return (
      <aside
        ref={asideRef}
        className="surface-panel relative z-10 flex shrink-0 flex-col border-l border-line-1 bg-bg-2"
        style={{ width }}
      >
        <MultiSelectPanel project={project} selection={selection} />
      </aside>
    );
  }

  if (!item) {
    return (
      <aside
        ref={asideRef}
        className="surface-panel relative z-10 flex shrink-0 flex-col border-l border-line-1 bg-bg-2"
        style={{ width }}
      >
        <Header>Inspector</Header>
        <div className="flex flex-1 flex-col items-center justify-center p-6">
          <div className="flex w-full max-w-[220px] flex-col items-center gap-3 rounded-card border border-line-1 bg-bg-1 px-5 py-8 text-center shadow-raise">
            <div className="flex h-11 w-11 items-center justify-center rounded-full border border-line-1 bg-bg-3 text-ink-2">
              <MousePointerSquareDashed className="h-5 w-5" />
            </div>
            <div className="text-[13px] font-semibold text-ink-1">
              Nothing selected
            </div>
            <p className="text-[11.5px] leading-relaxed text-ink-2">
              Select a clip on the timeline to edit its transform, audio,
              effects, and more.
            </p>
          </div>
        </div>
      </aside>
    );
  }

  const hasTransform = "transform" in item;
  const transform = (item as { transform?: Record<string, number> }).transform;

  const updateTransform = (key: string, value: number) => {
    patchLocal(
      patchLocalItem(project, item.id, (i) =>
        setPath(i, `transform.${key}`, value),
      ),
    );
    debounced(`transform-${item.id}`, "setTransform", {
      itemId: item.id,
      transform: { [key]: value },
    });
  };

  const updateProp = (patch: Record<string, unknown>) => {
    patchLocal(
      patchLocalItem(project, item.id, (i) => ({ ...i, ...patch }) as Item),
    );
    debounced(`props-${item.id}`, "editItemProperties", {
      itemId: item.id,
      patch,
    });
  };

  return (
    <aside
      ref={asideRef}
      // h-full + min-h-0: a flex child needs a definite height before
      // overflow-y-auto will scroll instead of growing to fit its content.
      // Without them the panel silently expands past the viewport and the
      // lower sections become unreachable.
      className="lyra-scroll surface-panel relative z-10 flex h-full min-h-0 shrink-0 flex-col overflow-y-auto border-l border-line-1 bg-bg-2 pb-3"
      style={{ width }}
    >
      {/* Sticky selection header: type icon + label + timecode range (item 6). */}
      <div className="hi-edge sticky top-0 z-10 flex h-11 shrink-0 items-center gap-2 border-b border-line-1 bg-bg-2 px-3.5">
        <span className="text-ink-1">{TYPE_ICON[item.type]}</span>
        <span className="micro-label">{item.type}</span>
        <span className="truncate font-mono tabular-nums text-[11px] text-ink-2" title={item.id}>
          {item.id}
        </span>
        <span className="ml-auto flex items-center gap-1 text-[11px] text-ink-1">
          <Timecode seconds={item.start} fps={project.fps} />
          <span className="text-ink-2">→</span>
          <Timecode seconds={item.end} fps={project.fps} />
        </span>
        <button
          onClick={expandAllSections}
          title="Expand all sections"
          aria-label="Expand all sections"
          className="-mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-ink-2 hover:bg-bg-3 hover:text-ink-0"
        >
          <ChevronsUpDown className="h-3.5 w-3.5" />
        </button>
      </div>

      <RecipeSection item={item} />

      {hasTransform && transform && (
        <Section title="Transform">
          <div className="flex items-center gap-1">
            <ScrubNumber
              label="X"
              value={transform.x ?? 0}
              step={1}
              onChange={(v) => updateTransform("x", v)}
              className="min-w-0 flex-1"
            />
            <KeyframeControl item={item} property="transform.x" currentValue={transform.x ?? 0} />
          </div>
          <div className="flex items-center gap-1">
            <ScrubNumber
              label="Y"
              value={transform.y ?? 0}
              step={1}
              onChange={(v) => updateTransform("y", v)}
              className="min-w-0 flex-1"
            />
            <KeyframeControl item={item} property="transform.y" currentValue={transform.y ?? 0} />
          </div>
          <div className="flex items-center gap-1">
            <ScrubNumber
              label="S"
              value={transform.scale ?? 1}
              step={0.01}
              min={0.01}
              precision={2}
              onChange={(v) => updateTransform("scale", v)}
              className="min-w-0 flex-1"
            />
            <KeyframeControl item={item} property="transform.scale" currentValue={transform.scale ?? 1} />
          </div>
          <div className="flex items-center gap-1">
            <ScrubNumber
              label="R"
              value={transform.rotation ?? 0}
              step={1}
              onChange={(v) => updateTransform("rotation", v)}
              className="min-w-0 flex-1"
            />
            <KeyframeControl item={item} property="transform.rotation" currentValue={transform.rotation ?? 0} />
          </div>
          <div className="flex items-end gap-1">
            <div className="min-w-0 flex-1">
              <LabeledSlider
                label="Opacity"
                value={transform.opacity ?? 1}
                min={0}
                max={1}
                onChange={(v) => updateTransform("opacity", v)}
              />
            </div>
            <KeyframeControl item={item} property="transform.opacity" currentValue={transform.opacity ?? 1} />
          </div>
        </Section>
      )}

      {item.type === "text" && (
        <Section title="Text">
          <textarea
            value={item.text}
            onChange={(e) => updateProp({ text: e.target.value })}
            className="h-16 w-full resize-none rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-xs text-ink-0 outline-none"
          />
          <div className="grid grid-cols-2 gap-2">
            <ScrubNumber
              label="Sz"
              value={item.fontSize}
              step={1}
              min={1}
              onChange={(v) => updateProp({ fontSize: v })}
            />
            <ColorInput
              value={item.fill}
              onChange={(v) => updateProp({ fill: v })}
            />
          </div>
        </Section>
      )}

      {item.type === "shape" && (
        <Section title="Shape">
          <ColorInput
            value={item.fill}
            onChange={(v) => updateProp({ fill: v })}
          />
        </Section>
      )}

      {item.type === "caption" && (
        <Section title="Caption style">
          <CaptionSpeakerStyles item={item} project={project} />
          <CaptionQuickPicks item={item} project={project} />
          <div className="grid grid-cols-2 gap-2">
            <ScrubNumber
              label="Sz"
              value={item.style.fontSize}
              step={1}
              min={1}
              onChange={(v) =>
                updateProp({ style: { ...item.style, fontSize: v } })
              }
            />
            <ScrubNumber
              label="Max"
              value={item.style.maxWords}
              step={1}
              min={0}
              precision={0}
              onChange={(v) =>
                updateProp({ style: { ...item.style, maxWords: Math.round(v) } })
              }
            />
            <ColorInput
              label="Text"
              value={item.style.fill}
              onChange={(v) =>
                updateProp({ style: { ...item.style, fill: v } })
              }
            />
            <ColorInput
              label="Hi"
              value={item.style.activeFill}
              onChange={(v) =>
                updateProp({ style: { ...item.style, activeFill: v } })
              }
            />
          </div>

          {/* Font, background and outline are all in the schema but had no
              control here — so a template's black backing plate or heavy
              outline could not be removed from the UI at all. */}
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-ink-2">Font</span>
            <select
              value={item.style.fontFamily}
              onChange={(e) =>
                updateProp({
                  style: { ...item.style, fontFamily: e.target.value },
                })
              }
              className="h-8 w-full rounded-control border border-line-1 bg-bg-2 px-2 text-xs text-ink-0 outline-none"
            >
              {CAPTION_FONTS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
              {!CAPTION_FONTS.includes(item.style.fontFamily) && (
                <option value={item.style.fontFamily}>
                  {item.style.fontFamily}
                </option>
              )}
            </select>
          </label>

          {/* Vyra-style render modes: word-by-word reveal and slide-in
              entrances, alongside the existing default/highlight karaoke
              look. Lives here (not the EFFECT panel) because it's a caption
              style field, not a numeric effect param. */}
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-ink-2">Animation</span>
            <select
              value={item.style.renderMode ?? "default"}
              onChange={(e) =>
                updateProp({
                  style: { ...item.style, renderMode: e.target.value as CaptionStyle["renderMode"] },
                })
              }
              className="h-8 w-full rounded-control border border-line-1 bg-bg-2 px-2 text-xs text-ink-0 outline-none"
            >
              {CaptionRenderMode.options.map((m) => (
                <option key={m} value={m}>
                  {CAPTION_RENDER_MODE_LABELS[m] ?? m}
                </option>
              ))}
            </select>
          </label>

          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2 text-[11px] text-ink-1">
              <input
                type="checkbox"
                checked={item.style.background != null}
                onChange={(e) =>
                  updateProp({
                    style: {
                      ...item.style,
                      // undefined (not "") is what the schema treats as "no
                      // backing plate" — an empty string would render as a
                      // transparent-but-present box and still add padding.
                      background: e.target.checked
                        ? "rgba(0,0,0,0.55)"
                        : undefined,
                    },
                  })
                }
                className="accent-accent"
              />
              Background
            </label>
            {item.style.background != null && (
              <div className="min-w-0 flex-1">
                <ColorInput
                  value={
                    /^#[0-9a-fA-F]{6}$/.test(item.style.background)
                      ? item.style.background
                      : "#000000"
                  }
                  onChange={(v) =>
                    updateProp({ style: { ...item.style, background: v } })
                  }
                />
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2 text-[11px] text-ink-1">
              <input
                type="checkbox"
                checked={item.style.stroke != null}
                onChange={(e) =>
                  updateProp({
                    style: {
                      ...item.style,
                      stroke: e.target.checked
                        ? { color: "#000000", width: 4 }
                        : undefined,
                    },
                  })
                }
                className="accent-accent"
              />
              Outline
            </label>
            {item.style.stroke && (
              <>
                <div className="w-16">
                  <ScrubNumber
                    label="W"
                    value={item.style.stroke.width}
                    step={1}
                    min={0}
                    precision={0}
                    onChange={(v) =>
                      updateProp({
                        style: {
                          ...item.style,
                          stroke: { ...item.style.stroke!, width: v },
                        },
                      })
                    }
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <ColorInput
                    value={item.style.stroke.color}
                    onChange={(v) =>
                      updateProp({
                        style: {
                          ...item.style,
                          stroke: { ...item.style.stroke!, color: v },
                        },
                      })
                    }
                  />
                </div>
              </>
            )}
          </div>

          <PositionPreset item={item} project={project} />
          <label className="flex items-center gap-2 text-[11px] text-ink-1">
            <input
              type="checkbox"
              checked={item.style.uppercase}
              onChange={(e) =>
                updateProp({
                  style: { ...item.style, uppercase: e.target.checked },
                })
              }
              className="accent-accent"
            />
            Uppercase
          </label>
        </Section>
      )}

      {item.type === "motionGraphic" && <MotionGraphicSection item={item} />}

      {(item.type === "video" || item.type === "audio") && (
        <Section title="Audio">
          <LabeledSlider
            label="Volume"
            value={item.volume}
            min={0}
            max={2}
            onChange={(v) => {
              patchLocal(
                patchLocalItem(project, item.id, (i) => ({ ...i, volume: v }) as Item),
              );
              debounced(`vol-${item.id}`, "setVolume", {
                itemId: item.id,
                volume: v,
              });
            }}
          />
          <AudioToolsSection item={item} onUpdate={updateProp} />
        </Section>
      )}

      {item.type === "video" && <ReframeSection item={item} />}

      {(item.type === "video" || item.type === "image" || item.type === "motionGraphic") && (
        <MemeSection item={item} />
      )}

      {item.type === "image" && <ImageSection item={item} />}

      {BLENDABLE_TYPES.has(item.type) && (
        <BlendModeSection item={item} onUpdate={updateProp} />
      )}

      {TRANSITIONABLE_TYPES.has(item.type) && (
        <TransitionSection item={item} />
      )}

      {hasTransform && <MaskSection item={item} />}

      <EffectsSection item={item} />
    </aside>
  );
}

/* -------------------------------------------------------------------------- */
/* Blend mode                                                                 */
/* -------------------------------------------------------------------------- */

function BlendModeSection({
  item,
  onUpdate,
}: {
  item: Item;
  onUpdate: (patch: Record<string, unknown>) => void;
}) {
  const current =
    (item as { blendMode?: string }).blendMode ?? "normal";
  return (
    <Section title="Blend">
      <label className="flex flex-col gap-1">
        <span className="text-[11px] text-ink-2">Blend mode</span>
        <select
          value={current}
          onChange={(e) => {
            const v = e.target.value;
            onUpdate({ blendMode: v === "normal" ? null : v });
          }}
          className="h-8 w-full rounded-control border border-line-1 bg-bg-2 px-2 text-xs capitalize text-ink-0 outline-none"
        >
          {BLEND_MODES.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */
/* Transitions (Wave 16-Q1)                                                   */
/* -------------------------------------------------------------------------- */

interface TransitionValue {
  kind: string;
  duration: number;
}

function TransitionSection({ item }: { item: Item }) {
  const runOp = useEditorStore((s) => s.runOp);
  const inT = (item as { transitionIn?: TransitionValue }).transitionIn;
  const outT = (item as { transitionOut?: TransitionValue }).transitionOut;

  const set = (edge: "in" | "out", transition: TransitionValue | null) => {
    void runOp("setTransition", {
      itemId: item.id,
      edge,
      transition,
    }).catch((e) =>
      toast.error(e instanceof Error ? e.message : "Transition failed"),
    );
  };

  return (
    <Section title="Transition">
      <TransitionEdge label="In (head)" value={inT} onChange={(v) => set("in", v)} />
      <TransitionEdge label="Out (tail)" value={outT} onChange={(v) => set("out", v)} />
      <p className="text-[11px] text-ink-2">
        A crossfade OUT dissolves into the next abutting clip. Others animate
        against the canvas.
      </p>
    </Section>
  );
}

function TransitionEdge({
  label,
  value,
  onChange,
}: {
  label: string;
  value: TransitionValue | undefined;
  onChange: (v: TransitionValue | null) => void;
}) {
  const kind = value?.kind ?? "none";
  const duration = value?.duration ?? 0.5;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] text-ink-2">{label}</span>
      <div className="flex items-center gap-1.5">
        <select
          value={kind}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "none") onChange(null);
            else onChange({ kind: v, duration });
          }}
          className="h-8 flex-1 rounded-control border border-line-1 bg-bg-2 px-2 text-xs text-ink-0 outline-none"
        >
          <option value="none">None</option>
          {TRANSITION_KINDS.map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-0.5">
          <input
            type="number"
            value={duration}
            min={0.1}
            max={5}
            step={0.1}
            disabled={kind === "none"}
            onChange={(e) => {
              const d = Number(e.target.value);
              if (kind !== "none" && Number.isFinite(d) && d > 0) {
                onChange({ kind, duration: Math.min(5, Math.max(0.1, d)) });
              }
            }}
            className="h-8 w-14 rounded-control border border-line-1 bg-bg-2 px-1.5 font-mono text-[12px] tabular-nums text-ink-0 outline-none focus:border-accent disabled:opacity-40"
          />
          <span className="text-[10px] text-ink-2">s</span>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Image tools (remove background)                                            */
/* -------------------------------------------------------------------------- */

function ImageSection({ item }: { item: Item & { type: "image" } }) {
  const projectId = useEditorStore((s) => s.projectId);
  const assets = useEditorStore((s) => s.assets);
  const setAssets = useEditorStore((s) => s.setAssets);
  const [busy, setBusy] = React.useState(false);

  const asset = assets.find((a) => a.id === item.assetId);
  const alreadyRemoved = asset?.backgroundRemoved != null;

  const removeBg = async () => {
    if (!projectId || !asset) return;
    setBusy(true);
    const toastId = toast.loading("Removing background… (first run downloads the model)");
    try {
      const { asset: created } = await engine.removeBackground(projectId, asset.id);
      // Merge the new transparent-PNG asset into the store immediately.
      const map = new Map(assets.map((a) => [a.id, a]));
      map.set(created.id, created);
      setAssets([...map.values()]);
      toast.success(`Created ${created.filename}`, { id: toastId });
    } catch (e) {
      toast.error(
        e instanceof Error ? e.message : "Background removal failed",
        { id: toastId },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Image">
      <button
        onClick={removeBg}
        disabled={busy || !asset}
        className="flex w-full items-center justify-center gap-1.5 rounded-control border border-line-1 py-1.5 text-xs text-ink-0 hover:border-accent disabled:opacity-50"
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Scissors className="h-3.5 w-3.5" />
        )}
        Remove background
      </button>
      {alreadyRemoved && (
        <p className="text-[11px] text-ink-2">
          A transparent version already exists in your assets.
        </p>
      )}
      <p className="text-[11px] text-ink-2">
        Creates a new transparent PNG asset — the original stays untouched.
      </p>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */
/* Recipe (G1 / Wave 19) — "every clip remembers how it was made"              */
/* -------------------------------------------------------------------------- */

/**
 * The provenance panel on any GENERATED clip: shows the recipe (prompt, model,
 * seed, frame/ref thumbs) and the three re-rolls — Regenerate (new seed),
 * Variations (spin N), and Edit prompt & rerun. All non-destructive: each
 * yields a NEW asset; the current clip is never touched.
 */
function RecipeSection({ item }: { item: Item }) {
  const projectId = useEditorStore((s) => s.projectId);
  const assets = useEditorStore((s) => s.assets);
  const setAssets = useEditorStore((s) => s.setAssets);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [draftPrompt, setDraftPrompt] = React.useState("");
  const [inflight, setInflight] = React.useState(0);

  const assetId = (item as { assetId?: string }).assetId;
  const asset = assetId ? assets.find((a) => a.id === assetId) : undefined;
  const recipe = asset?.generation;

  React.useEffect(() => {
    if (recipe) setDraftPrompt(recipe.prompt);
  }, [recipe?.prompt]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!asset || !recipe) return null;

  const assetById = new Map(assets.map((a) => [a.id, a]));

  /** Poll a job, then merge the resulting asset into the store. */
  const trackJob = (jobId: string) => {
    setInflight((n) => n + 1);
    let tries = 0;
    const tick = async () => {
      try {
        const { job } = await engine.getGenJob(jobId);
        if (job.status === "done" || job.status === "error") {
          setInflight((n) => Math.max(0, n - 1));
          if (job.status === "done" && job.resultAssetId && projectId) {
            const list = await engine.getAssets(projectId);
            const map = new Map(assets.map((a) => [a.id, a]));
            for (const a of list) map.set(a.id, a);
            setAssets([...map.values()]);
            toast.success("New variant ready in your assets ✦");
          } else if (job.status === "error") {
            toast.error(job.error ?? "Generation failed");
          }
          return;
        }
      } catch {
        /* keep polling */
      }
      if (tries++ < 120) setTimeout(tick, 1000);
      else setInflight((n) => Math.max(0, n - 1));
    };
    setTimeout(tick, 800);
  };

  const regenerate = async (overrides?: { prompt?: string }) => {
    if (!projectId) return;
    setBusy("regen");
    try {
      const { job } = await engine.regenerateAsset(projectId, {
        assetId: asset.id,
        overrides,
      });
      trackJob(job.id);
      toast.message(`Regenerating (seed ${job.recipe.seed})…`);
      setEditing(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Regenerate failed");
    } finally {
      setBusy(null);
    }
  };

  const variations = async () => {
    if (!projectId) return;
    setBusy("vary");
    try {
      const { jobs } = await engine.generateVariations(projectId, asset.id, 3);
      jobs.forEach((j) => trackJob(j.id));
      toast.message(`Spinning ${jobs.length} variations…`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Variations failed");
    } finally {
      setBusy(null);
    }
  };

  return (
    <Section title="Recipe ✦">
      <p className="text-[11px] text-ink-2">
        This clip was generated. Every re-roll makes a NEW asset — the original
        is kept.
      </p>

      {/* Prompt (view / edit) */}
      {editing ? (
        <textarea
          value={draftPrompt}
          onChange={(e) => setDraftPrompt(e.target.value)}
          rows={3}
          className="w-full resize-none rounded-control border border-line-1 bg-bg-1 p-2 text-xs text-ink-0 outline-none focus:border-accent"
        />
      ) : (
        <div className="rounded-control border border-line-0 bg-bg-1 p-2 text-xs text-ink-1">
          “{recipe.prompt}”
        </div>
      )}

      {/* Meta chips */}
      <div className="flex flex-wrap gap-1 text-[10px] text-ink-2">
        <Chip>{recipe.provider}</Chip>
        {recipe.model && <Chip>{recipe.model}</Chip>}
        {recipe.seed != null && <Chip>seed {recipe.seed}</Chip>}
        <Chip>{recipe.kind}</Chip>
      </div>

      {/* Frame + ref thumbnails */}
      <RecipeThumbs recipe={recipe} assetById={assetById} />

      {/* Actions */}
      {editing ? (
        <div className="flex gap-1.5">
          <button
            onClick={() => void regenerate({ prompt: draftPrompt.trim() })}
            disabled={busy != null || !draftPrompt.trim()}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-control bg-accent py-1.5 text-xs font-medium text-white disabled:opacity-50"
          >
            {busy === "regen" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wand2 className="h-3.5 w-3.5" />}
            Rerun
          </button>
          <button
            onClick={() => {
              setEditing(false);
              setDraftPrompt(recipe.prompt);
            }}
            className="rounded-control border border-line-1 px-2 text-xs text-ink-1 hover:border-line-2"
          >
            Cancel
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <div className="flex gap-1.5">
            <RecipeBtn onClick={() => void regenerate()} disabled={busy != null} busy={busy === "regen"} icon={<Wand2 className="h-3.5 w-3.5" />}>
              Regenerate
            </RecipeBtn>
            <RecipeBtn onClick={() => void variations()} disabled={busy != null} busy={busy === "vary"} icon={<Sparkles className="h-3.5 w-3.5" />}>
              Variations
            </RecipeBtn>
          </div>
          <RecipeBtn onClick={() => setEditing(true)} disabled={busy != null} icon={<TypeIcon className="h-3.5 w-3.5" />}>
            Edit prompt &amp; rerun
          </RecipeBtn>
        </div>
      )}

      {inflight > 0 && (
        <p className="flex items-center gap-1.5 text-[11px] text-ink-2">
          <Loader2 className="h-3 w-3 animate-spin" /> {inflight} generation
          {inflight > 1 ? "s" : ""} in progress — new assets will appear in the panel.
        </p>
      )}
    </Section>
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-full bg-bg-3 px-1.5 py-0.5 font-mono text-ink-1">
      {children}
    </span>
  );
}

function RecipeBtn({
  onClick,
  disabled,
  busy,
  icon,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="flex flex-1 items-center justify-center gap-1.5 rounded-control border border-line-1 py-1.5 text-xs text-ink-0 hover:border-accent disabled:opacity-50"
    >
      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : icon}
      {children}
    </button>
  );
}

function RecipeThumbs({
  recipe,
  assetById,
}: {
  recipe: NonNullable<EngineAsset["generation"]>;
  assetById: Map<string, EngineAsset>;
}) {
  const rows: Array<{ label: string; id: string }> = [];
  if (recipe.firstFrameAssetId) rows.push({ label: "First", id: recipe.firstFrameAssetId });
  if (recipe.lastFrameAssetId) rows.push({ label: "Last", id: recipe.lastFrameAssetId });
  for (const id of recipe.refImageAssetIds ?? []) rows.push({ label: "Ref", id });
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {rows.map((r, i) => {
        const a = assetById.get(r.id);
        const thumb = absoluteUrl(a?.thumbUrl ?? a?.originalUrl);
        return (
          <div key={`${r.id}_${i}`} className="flex flex-col items-center gap-0.5" title={`${r.label}: ${a?.filename ?? r.id}`}>
            <div className="h-9 w-12 overflow-hidden rounded-control border border-line-1 bg-bg-1">
              {thumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={thumb} alt="" className="h-full w-full object-cover" />
              ) : null}
            </div>
            <span className="text-[9px] text-ink-2">{r.label}</span>
          </div>
        );
      })}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Auto-reframe (Wave 13R)                                                     */
/* -------------------------------------------------------------------------- */

function ReframeSection({ item }: { item: Item & { type: "video" } }) {
  const projectId = useEditorStore((s) => s.projectId);
  const project = useEditorStore((s) => s.project);
  const [busy, setBusy] = React.useState(false);

  const reframe = async () => {
    if (!projectId || !project) return;
    setBusy(true);
    const toastId = toast.loading(
      "Auto-reframing… (first run downloads the detector)",
    );
    try {
      const res = await engine.reframe(projectId, {
        targetWidth: project.width,
        targetHeight: project.height,
        itemIds: [item.id],
      });
      const r = res.results[0];
      if (!r) {
        const why = res.skipped[0]?.reason ?? "nothing to reframe";
        toast.error(`Not reframed: ${why}`, { id: toastId });
      } else {
        toast.success(
          `Reframed to ${project.width}×${project.height} · ${r.detector} · ${r.xKeyframeCount} keyframe${r.xKeyframeCount === 1 ? "" : "s"}`,
          { id: toastId },
        );
      }
    } catch (e) {
      toast.error(
        e instanceof Error ? e.message : "Auto-reframe failed",
        { id: toastId },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Reframe">
      <button
        onClick={reframe}
        disabled={busy || !project}
        className="flex w-full items-center justify-center gap-1.5 rounded-control border border-line-1 py-1.5 text-xs text-ink-0 hover:border-accent disabled:opacity-50"
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Crop className="h-3.5 w-3.5" />
        )}
        Auto-reframe to canvas
      </button>
      <p className="text-[11px] text-ink-2">
        Tracks the subject and writes pan keyframes so the crop follows it on the
        current {project ? `${project.width}×${project.height}` : ""} canvas. A
        checkpoint is saved first — undoable.
      </p>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */
/* Meme quick-actions (Wave 17)                                                 */
/* -------------------------------------------------------------------------- */

/**
 * One-tap meme moves on the selected item, applied at the current playhead:
 * crash zoom, shake, freeze-frame (video only), impact caption, and emphasis
 * zooms (video only, uses transcript loudness). Each posts to the meme REST and
 * applies the returned project.
 */
function MemeSection({ item }: { item: Item }) {
  const projectId = useEditorStore((s) => s.projectId);
  const playhead = useEditorStore((s) => s.playhead);
  const patchLocal = useEditorStore((s) => s.patchLocal);
  const [busy, setBusy] = React.useState<string | null>(null);

  const isVideo = item.type === "video";

  const run = async (
    move: "crashZoom" | "freezeScratch" | "impactCaption" | "shake" | "emphasisZooms",
    extra: Record<string, unknown> = {},
  ) => {
    if (!projectId) return;
    setBusy(move);
    try {
      const body: Record<string, unknown> = { itemId: item.id, atSeconds: playhead, ...extra };
      const res = await engine.memeMove(projectId, move, body);
      if (res.project) patchLocal(res.project);
      toast.success(res.summary || `${move} applied`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : `${move} failed`);
    } finally {
      setBusy(null);
    }
  };

  const impact = async () => {
    if (!projectId) return;
    const text = window.prompt("Impact caption text:", "WAIT WHAT");
    if (!text) return;
    setBusy("impactCaption");
    try {
      const res = await engine.memeMove(projectId, "impactCaption", { text, atSeconds: playhead });
      if (res.project) patchLocal(res.project);
      toast.success(res.summary || "Impact caption added");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "impactCaption failed");
    } finally {
      setBusy(null);
    }
  };

  const btn = (
    label: string,
    icon: React.ReactNode,
    key: string,
    onClick: () => void,
  ) => (
    <button
      onClick={onClick}
      disabled={busy !== null}
      className="flex items-center justify-center gap-1.5 rounded-control border border-line-1 py-1.5 text-[11px] text-ink-0 hover:border-accent disabled:opacity-50"
    >
      {busy === key ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : icon}
      {label}
    </button>
  );

  return (
    <Section title="Meme moves">
      <div className="grid grid-cols-2 gap-1.5">
        {btn("Crash zoom", <ZoomIn className="h-3.5 w-3.5" />, "crashZoom", () => run("crashZoom", { intensity: 2 }))}
        {btn("Shake", <Vibrate className="h-3.5 w-3.5" />, "shake", () => run("shake"))}
        {btn("Impact caption", <Zap className="h-3.5 w-3.5" />, "impactCaption", impact)}
        {isVideo && btn("Freeze + scratch", <Snowflake className="h-3.5 w-3.5" />, "freezeScratch", () => run("freezeScratch"))}
        {isVideo && btn("Emphasis zooms", <Sparkles className="h-3.5 w-3.5" />, "emphasisZooms", () => run("emphasisZooms"))}
      </div>
      <p className="text-[11px] text-ink-2">
        Applied at the playhead ({playhead.toFixed(1)}s). Undoable.
      </p>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */
/* Audio tools — duck under speech + fix audio (Wave 15-P1)                     */
/* -------------------------------------------------------------------------- */

/**
 * Audio-cleanup + ducking controls shown under the Volume slider for video and
 * audio items:
 *   - "Duck under speech" runs auto-ducking for the whole project (writes volume
 *     keyframes on music/audio beds under speech; checkpointed, undoable).
 *   - "Fix audio" cleans the backing asset (highpass + denoise + loudnorm) into
 *     a fixed variant, then the "Use cleaned audio" toggle plays it.
 */
function AudioToolsSection({
  item,
  onUpdate,
}: {
  item: Item & { type: "video" | "audio" };
  onUpdate: (patch: Record<string, unknown>) => void;
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const assets = useEditorStore((s) => s.assets);
  const setAssets = useEditorStore((s) => s.setAssets);
  const [ducking, setDucking] = React.useState(false);
  const [fixing, setFixing] = React.useState(false);

  const asset = assets.find((a) => a.id === item.assetId);
  const hasFixed = Boolean(asset?.audioFixedUrl);
  const useFixed = Boolean((item as { useFixedAudio?: boolean }).useFixedAudio);
  const hasVolumeKfs = item.keyframes.some((k) => k.property === "volume");

  const duck = async () => {
    if (!projectId) return;
    setDucking(true);
    const toastId = toast.loading("Ducking music under speech…");
    try {
      const res = await engine.duck(projectId, { targetItemIds: [item.id] });
      const r = res.results[0];
      if (!r) {
        const why = res.skipped[0]?.reason ?? "no speech overlaps this item";
        toast.error(`Not ducked: ${why}`, { id: toastId });
      } else {
        toast.success(
          `Ducked to ${Math.round(res.duckTo * 100)}% under ${res.speechSpans.length} speech span${res.speechSpans.length === 1 ? "" : "s"} · ${r.keyframeCount} keyframes`,
          { id: toastId },
        );
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Ducking failed", { id: toastId });
    } finally {
      setDucking(false);
    }
  };

  const fix = async () => {
    if (!projectId || !asset) return;
    setFixing(true);
    const toastId = toast.loading("Cleaning audio (highpass + denoise + loudnorm)…");
    try {
      const res = await engine.fixAudio(projectId, asset.id);
      // Merge the updated asset (now carrying audioFixedUrl) into the store.
      const map = new Map(assets.map((a) => [a.id, a]));
      map.set(res.asset.id, res.asset);
      setAssets([...map.values()]);
      const lufs = res.stats.integratedLufs;
      toast.success(
        `Cleaned${lufs != null ? ` · ${lufs} LUFS` : ""}. Enable "Use cleaned audio".`,
        { id: toastId },
      );
      // Auto-enable the cleaned track for this item.
      onUpdate({ useFixedAudio: true });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Fix audio failed", { id: toastId });
    } finally {
      setFixing(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5 pt-1">
      <button
        onClick={duck}
        disabled={ducking || !projectId}
        className="flex w-full items-center justify-center gap-1.5 rounded-control border border-line-1 py-1.5 text-xs text-ink-0 hover:border-accent disabled:opacity-50"
      >
        {ducking ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Music className="h-3.5 w-3.5" />
        )}
        Duck under speech
      </button>
      {hasVolumeKfs && (
        <p className="text-[11px] text-ink-2">
          Volume keyframes are active on this clip (ducked under speech).
        </p>
      )}

      <button
        onClick={fix}
        disabled={fixing || !asset}
        className="flex w-full items-center justify-center gap-1.5 rounded-control border border-line-1 py-1.5 text-xs text-ink-0 hover:border-accent disabled:opacity-50"
      >
        {fixing ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Wand2 className="h-3.5 w-3.5" />
        )}
        Fix audio
      </button>

      <label
        className={`flex items-center gap-2 text-xs ${hasFixed ? "text-ink-0" : "text-ink-2"}`}
      >
        <input
          type="checkbox"
          checked={useFixed}
          disabled={!hasFixed}
          onChange={(e) => onUpdate({ useFixedAudio: e.target.checked })}
          className="accent-accent"
        />
        Use cleaned audio
      </label>
      <p className="text-[11px] text-ink-2">
        {hasFixed
          ? "Plays the cleaned variant in preview and export. The original is untouched."
          : "Run Fix audio first to create a cleaned variant of this clip."}
      </p>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Caption per-speaker styles (Wave 14D)                                       */
/* -------------------------------------------------------------------------- */

/** Every caption item across the project, with its optional speaker label. */
function projectCaptionItems(
  project: Project,
): Array<Item & { type: "caption" }> {
  const out: Array<Item & { type: "caption" }> = [];
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (i.type === "caption") out.push(i as Item & { type: "caption" });
    }
  }
  return out;
}

/**
 * When diarized caption items are present, offer speaker chips + a per-speaker
 * caption-template picker. Choosing a template batch-restyles every caption
 * item carrying that speaker label (one editItemProperties op per item). Speaker
 * display names come from the backing asset's speakerNames (resolved via the
 * asset store). Muted per-speaker colors mirror the transcript panel.
 */
function CaptionSpeakerStyles({
  item,
  project,
}: {
  item: Item & { type: "caption" };
  project: Project;
}) {
  const runOps = useEditorStore((s) => s.runOps);
  const assets = useEditorStore((s) => s.assets);

  const captions = React.useMemo(
    () => projectCaptionItems(project),
    [project],
  );
  // Distinct speaker labels present on caption items, first-seen order.
  const speakers = React.useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const c of captions) {
      const sp = (c as { speaker?: string }).speaker;
      if (sp && !seen.has(sp)) {
        seen.add(sp);
        list.push(sp);
      }
    }
    return list.sort();
  }, [captions]);

  // Merge speakerNames across all assets that have transcripts (labels are
  // globally SPEAKER_N; a project usually diarizes one clip, but merge to be safe).
  const names = React.useMemo(() => {
    const merged: Record<string, string> = {};
    for (const a of assets) {
      if (a.speakerNames) Object.assign(merged, a.speakerNames);
    }
    return merged;
  }, [assets]);

  if (speakers.length === 0) return null;

  const applyToSpeaker = (speaker: string, styleObj: Record<string, unknown>) => {
    const ops = captions
      .filter((c) => (c as { speaker?: string }).speaker === speaker)
      .map((c) => ({
        op: "editItemProperties",
        args: { itemId: c.id, patch: { style: styleObj } },
      }));
    if (ops.length === 0) return;
    void runOps(ops)
      .then(() =>
        toast.success(
          `Styled ${ops.length} caption${ops.length === 1 ? "" : "s"} for ${speakerDisplayName(speaker, names)}`,
        ),
      )
      .catch((e) =>
        toast.error(e instanceof Error ? e.message : "Failed to style speaker"),
      );
  };

  const activeSpeaker = (item as { speaker?: string }).speaker;

  return (
    <div className="mb-2">
      <div className="mb-1 text-[11px] text-ink-2">Per-speaker styles</div>
      <div className="flex flex-col gap-1.5">
        {speakers.map((speaker) => {
          const sc = speakerColor(speaker);
          return (
            <div key={speaker} className="flex items-center gap-1.5">
              <span
                title={speaker}
                style={{ color: sc.fg, backgroundColor: sc.bg, borderColor: sc.border }}
                className={[
                  "flex h-5 shrink-0 items-center gap-1 rounded-full border px-1.5 text-[11px] font-medium",
                  speaker === activeSpeaker ? "ring-1 ring-inset" : "",
                ].join(" ")}
              >
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: sc.fg }}
                />
                {speakerDisplayName(speaker, names)}
              </span>
              <Dropdown
                trigger={
                  <button className="flex h-6 flex-1 items-center justify-between rounded-control border border-line-1 bg-bg-2 px-1.5 text-[11px] text-ink-1 hover:text-ink-0">
                    Set style
                    <ChevronRight className="h-3 w-3 rotate-90 text-ink-2" />
                  </button>
                }
              >
                {(close) =>
                  CAPTION_TEMPLATES.map((t) => (
                    <DropdownItem
                      key={t.name}
                      onClick={() => {
                        applyToSpeaker(
                          speaker,
                          t.style as unknown as Record<string, unknown>,
                        );
                        close();
                      }}
                    >
                      {t.label}
                    </DropdownItem>
                  ))
                }
              </Dropdown>
            </div>
          );
        })}
      </div>
      <p className="mt-1 text-[10px] text-ink-2">
        Restyles every caption for that speaker. Rename speakers in the
        Transcript panel.
      </p>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Caption quick-picks (templates + match project style)                      */
/* -------------------------------------------------------------------------- */

function CaptionQuickPicks({
  item,
  project,
}: {
  item: Item & { type: "caption" };
  project: Project;
}) {
  const runOp = useEditorStore((s) => s.runOp);

  const applyTemplate = (styleObj: Record<string, unknown>) => {
    void runOp("editItemProperties", {
      itemId: item.id,
      patch: { style: styleObj },
    }).catch((e) =>
      toast.error(e instanceof Error ? e.message : "Failed to apply style"),
    );
  };

  const matchProjectStyle = () => {
    const s = project.style;
    // Derive a caption style from the project style; fall back to defaults.
    const patch: Record<string, unknown> = {
      fontFamily: s?.bodyFont ?? "Inter",
      fill: s?.colors.text ?? "#ffffff",
      activeFill: s?.colors.captionHighlight ?? "#ffe600",
    };
    // If the style names a caption template, use it as the base.
    const base = s?.captionTemplate
      ? CAPTION_TEMPLATES.find((t) => t.name === s.captionTemplate)?.style
      : undefined;
    applyTemplate(base ? { ...base, ...patch } : patch);
  };

  // Which template the current style matches, so the active one reads as
  // selected instead of you having to remember what you last clicked.
  const activeName = CAPTION_TEMPLATES.find(
    (t) =>
      t.style.fill === item.style.fill &&
      t.style.activeFill === item.style.activeFill &&
      t.style.fontSize === item.style.fontSize &&
      t.style.maxWords === item.style.maxWords,
  )?.name;

  return (
    <div>
      <div className="mb-1 text-[11px] text-ink-2">Quick styles</div>
      {/* Each swatch renders the real style (font, fill, highlight, outline,
          background, caps) on sample words. A name alone — "Subtle Lower" —
          tells you nothing about what you'll get, so picking one meant
          applying it and checking the canvas, every time. */}
      <div className="grid grid-cols-2 gap-1.5">
        {CAPTION_TEMPLATES.map((t) => (
          <button
            key={t.name}
            onClick={() => applyTemplate(t.style as unknown as Record<string, unknown>)}
            title={t.description}
            aria-pressed={activeName === t.name}
            className={`flex h-[52px] flex-col items-center justify-center gap-1 overflow-hidden rounded-control border px-1 transition-colors ${
              activeName === t.name
                ? "border-accent bg-accent-dim/25"
                : "border-line-1 hover:border-accent"
            }`}
          >
            <CaptionSwatch style={t.style} />
            <span className="w-full truncate text-center text-[9.5px] leading-none text-ink-2">
              {t.label}
            </span>
          </button>
        ))}
        <button
          onClick={matchProjectStyle}
          className="col-span-2 rounded-control border border-dashed border-line-1 px-1.5 py-1 text-[11px] text-ink-1 hover:border-accent hover:text-ink-0"
        >
          Match project style
        </button>
      </div>
    </div>
  );
}

/**
 * Miniature of a caption style: two sample words, the second styled as the
 * "spoken" one so the highlight colour is visible. Sizes are scaled down to
 * fit the swatch rather than using the style's real fontSize (which is sized
 * for a 1080-wide canvas and would overflow).
 */
export function CaptionSwatch({ style: s }: { style: CaptionStyle }) {
  const word = (text: string, active: boolean) => (
    <span
      style={{
        color: active ? s.activeFill : s.fill,
        fontFamily: s.fontFamily,
        fontWeight: active ? 800 : 600,
        WebkitTextStrokeWidth: s.stroke ? Math.min(s.stroke.width, 2) : undefined,
        WebkitTextStrokeColor: s.stroke?.color,
        paintOrder: "stroke fill" as unknown as React.CSSProperties["paintOrder"],
      }}
    >
      {s.uppercase ? text.toUpperCase() : text}
    </span>
  );
  return (
    <div className="flex h-6 w-full items-center justify-center overflow-hidden rounded-[3px] bg-black/70">
      <div
        className="flex items-baseline gap-[3px] whitespace-nowrap text-[11px] leading-none"
        style={{
          background: s.background ?? undefined,
          padding: s.background ? "2px 4px" : 0,
          borderRadius: s.background ? 2 : 0,
        }}
      >
        {word("your", false)}
        {word("words", true)}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Caption position preset (top / middle / bottom via transform.y)            */
/* -------------------------------------------------------------------------- */

function PositionPreset({ item, project }: { item: Item; project: Project }) {
  const runOp = useEditorStore((s) => s.runOp);
  const y =
    "transform" in item
      ? ((item as { transform?: { y?: number } }).transform?.y ?? 0)
      : 0;
  const offset = Math.round(project.height * 0.35);
  const current = y < -offset / 2 ? "top" : y > offset / 2 ? "bottom" : "middle";

  const setPos = (pos: "top" | "middle" | "bottom") => {
    const ny = pos === "top" ? -offset : pos === "bottom" ? offset : 0;
    void runOp("setTransform", { itemId: item.id, transform: { y: ny } }).catch(
      (e) => toast.error(e instanceof Error ? e.message : "Position failed"),
    );
  };

  return (
    <div>
      <div className="mb-1 text-[11px] text-ink-2">Position</div>
      <div className="grid grid-cols-3 gap-1">
        {(["top", "middle", "bottom"] as const).map((pos) => (
          <button
            key={pos}
            onClick={() => setPos(pos)}
            className={`rounded-control border px-1.5 py-1 text-[11px] capitalize transition-colors ${
              current === pos
                ? "border-accent bg-accent-dim text-accent"
                : "border-line-1 text-ink-1 hover:border-line-1 hover:text-ink-0"
            }`}
          >
            {pos}
          </button>
        ))}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Motion graphic props                                                       */
/* -------------------------------------------------------------------------- */

type MgFieldType = "text" | "textarea" | "number" | "color" | "list";
type MgField = { key: string; label: string; type: MgFieldType };
const MG_FIELDS: Record<string, MgField[]> = {
  /* text */
  boldStatement: [
    { key: "kicker", label: "Kicker", type: "text" },
    { key: "text", label: "Word", type: "text" },
    { key: "subtitle", label: "Subtitle", type: "text" },
  ],
  titleDuo: [
    { key: "title", label: "Line 1", type: "text" },
    { key: "subtitle", label: "Line 2", type: "text" },
  ],
  boldItalicDuo: [
    { key: "title", label: "Line 1", type: "text" },
    { key: "subtitle", label: "Line 2", type: "text" },
  ],
  elegantTitleSplit: [
    { key: "title", label: "Title", type: "text" },
    { key: "subtitle", label: "Subtitle", type: "text" },
  ],
  kineticWords: [
    { key: "text", label: "Words", type: "text" },
    { key: "highlight", label: "Highlight #", type: "number" },
  ],
  quoteBlock: [
    { key: "quote", label: "Quote", type: "textarea" },
    { key: "author", label: "Author", type: "text" },
  ],
  titleCard: [
    { key: "title", label: "Title", type: "text" },
    { key: "subtitle", label: "Subtitle", type: "text" },
    { key: "accentColor", label: "Accent", type: "color" },
  ],
  /* lower-thirds */
  lowerThird: [
    { key: "title", label: "Title", type: "text" },
    { key: "subtitle", label: "Subtitle", type: "text" },
    { key: "accentColor", label: "Accent", type: "color" },
  ],
  lowerThirdMinimal: [
    { key: "title", label: "Name", type: "text" },
    { key: "subtitle", label: "Role", type: "text" },
  ],
  lowerThirdBadge: [
    { key: "badge", label: "Badge", type: "text" },
    { key: "title", label: "Title", type: "text" },
    { key: "subtitle", label: "Subtitle", type: "text" },
  ],
  lowerThirdSocial: [
    { key: "handle", label: "@handle", type: "text" },
    { key: "name", label: "Name", type: "text" },
  ],
  nameTag: [
    { key: "name", label: "Name", type: "text" },
    { key: "role", label: "Role", type: "text" },
    { key: "index", label: "Stack slot", type: "number" },
    { key: "total", label: "Cast size", type: "number" },
    { key: "accentColor", label: "Accent", type: "color" },
  ],
  /* info-cards */
  slideUpPanel: [
    { key: "title", label: "Title", type: "text" },
    { key: "items", label: "Items", type: "list" },
  ],
  statCounter: [
    { key: "value", label: "Value", type: "number" },
    { key: "prefix", label: "Prefix", type: "text" },
    { key: "suffix", label: "Suffix", type: "text" },
    { key: "label", label: "Label", type: "text" },
    { key: "source", label: "Source", type: "text" },
    { key: "accentColor", label: "Accent", type: "color" },
  ],
  statRow: [
    { key: "value1", label: "Value 1", type: "number" },
    { key: "label1", label: "Label 1", type: "text" },
    { key: "value2", label: "Value 2", type: "number" },
    { key: "label2", label: "Label 2", type: "text" },
    { key: "value3", label: "Value 3", type: "number" },
    { key: "label3", label: "Label 3", type: "text" },
    { key: "source", label: "Source", type: "text" },
  ],
  checklistCard: [
    { key: "title", label: "Title", type: "text" },
    { key: "items", label: "Items", type: "list" },
  ],
  /* panels */
  sidePanel: [
    { key: "kicker", label: "Kicker", type: "text" },
    { key: "title", label: "Title", type: "text" },
    { key: "body", label: "Body", type: "textarea" },
  ],
  framedMedia: [{ key: "caption", label: "Caption", type: "text" }],
  pipCircle: [{ key: "label", label: "Label", type: "text" }],
  /* collages */
  filmstripRow: [],
  photoGrid: [],
  splitDuo: [
    { key: "labelLeft", label: "Left label", type: "text" },
    { key: "labelRight", label: "Right label", type: "text" },
  ],
  /* misc */
  progressBar: [
    { key: "label", label: "Label", type: "text" },
    { key: "value", label: "Value %", type: "number" },
    { key: "accentColor", label: "Accent", type: "color" },
  ],
  endCard: [
    { key: "title", label: "Title", type: "text" },
    { key: "cta", label: "CTA", type: "text" },
    { key: "accentColor", label: "Accent", type: "color" },
  ],
  calloutBox: [
    { key: "title", label: "Title", type: "text" },
    { key: "body", label: "Body", type: "text" },
    { key: "accentColor", label: "Accent", type: "color" },
  ],
  countdownRing: [
    { key: "from", label: "From", type: "number" },
    { key: "endText", label: "End text", type: "text" },
    { key: "label", label: "Label", type: "text" },
  ],
  confettiBurst: [
    { key: "title", label: "Title", type: "text" },
    { key: "count", label: "Count", type: "number" },
  ],
};

/**
 * usesAssets presets and how many media slots each takes. Single-slot presets
 * write `props.assetId`; multi-slot write `props.assetIds` (array).
 */
const PRESET_ASSET_SLOTS: Record<string, number> = {
  sidePanel: 1,
  framedMedia: 1,
  pipCircle: 1,
  photoGrid: 4,
  filmstripRow: 3,
  splitDuo: 2,
};

function MotionGraphicSection({
  item,
}: {
  item: Item & { type: "motionGraphic" };
}) {
  const project = useEditorStore((s) => s.project);
  const patchLocal = useEditorStore((s) => s.patchLocal);
  const debounced = useDebouncedOp();

  const props = (item.props ?? {}) as Record<string, unknown>;
  const preset = typeof props.preset === "string" ? props.preset : undefined;
  const fields = preset ? MG_FIELDS[preset] : undefined;
  const assetSlots = preset ? PRESET_ASSET_SLOTS[preset] : undefined;

  const update = (key: string, value: unknown) => {
    if (!project) return;
    patchLocal(
      patchLocalItem(project, item.id, (i) => ({
        ...i,
        props: { ...(i as { props?: Record<string, unknown> }).props, [key]: value },
      }) as Item),
    );
    debounced(`mg-${item.id}-${key}`, "editItemProperties", {
      itemId: item.id,
      patch: { props: { [key]: value } },
    });
  };

  const title = preset
    ? preset.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase())
    : undefined;

  return (
    <Section title={`Graphic${title ? ` · ${title}` : ""}`}>
      {!fields && !assetSlots && (
        <p className="text-[11px] text-ink-2">
          {preset ? `"${preset}" — edit via Claude` : "Custom code graphic"}
        </p>
      )}

      {assetSlots ? (
        <AssetSlots
          item={item}
          slots={assetSlots}
          onWrite={(ids) =>
            update(assetSlots === 1 ? "assetId" : "assetIds", ids)
          }
          multi={assetSlots > 1}
        />
      ) : null}

      {fields?.map((f) => {
        const raw = props[f.key];
        if (f.type === "number") {
          return (
            <ScrubNumber
              key={f.key}
              label={f.label}
              value={typeof raw === "number" ? raw : 0}
              step={1}
              onChange={(v) => update(f.key, v)}
            />
          );
        }
        if (f.type === "color") {
          return (
            <ColorInput
              key={f.key}
              label={f.label}
              value={typeof raw === "string" ? raw : "#8b5cf6"}
              onChange={(v) => update(f.key, v)}
            />
          );
        }
        if (f.type === "textarea") {
          return (
            <label key={f.key} className="flex flex-col gap-1">
              <span className="text-[11px] text-ink-2">{f.label}</span>
              <textarea
                value={typeof raw === "string" ? raw : ""}
                onChange={(e) => update(f.key, e.target.value)}
                className="h-14 w-full resize-none rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-xs text-ink-0 outline-none"
              />
            </label>
          );
        }
        if (f.type === "list") {
          const arr = Array.isArray(raw)
            ? (raw as unknown[]).filter((x): x is string => typeof x === "string")
            : [];
          return (
            <label key={f.key} className="flex flex-col gap-1">
              <span className="text-[11px] text-ink-2">
                {f.label} (one per line)
              </span>
              <textarea
                value={arr.join("\n")}
                onChange={(e) =>
                  update(
                    f.key,
                    e.target.value.split("\n").map((s) => s).filter((s) => s.length > 0),
                  )
                }
                className="h-20 w-full resize-none rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-xs text-ink-0 outline-none"
              />
            </label>
          );
        }
        return (
          <label key={f.key} className="flex flex-col gap-1">
            <span className="text-[11px] text-ink-2">{f.label}</span>
            <input
              value={typeof raw === "string" ? raw : ""}
              onChange={(e) => update(f.key, e.target.value)}
              className="h-7 w-full rounded-control border border-line-1 bg-bg-2 px-2 text-xs text-ink-0 outline-none"
            />
          </label>
        );
      })}
    </Section>
  );
}

/**
 * Media picker(s) for usesAssets presets. Each slot is a dropdown of the
 * project's image/video assets. Writes `assetId` (single) or `assetIds` (array)
 * onto props, and keeps `item.assetRefs` in sync for dependency tracking.
 */
function AssetSlots({
  item,
  slots,
  multi,
  onWrite,
}: {
  item: Item & { type: "motionGraphic" };
  slots: number;
  multi: boolean;
  onWrite: (value: string | string[]) => void;
}) {
  const assets = useEditorStore((s) => s.assets);
  const project = useEditorStore((s) => s.project);
  const patchLocal = useEditorStore((s) => s.patchLocal);
  const debounced = useDebouncedOp();

  const media = React.useMemo(
    () => assets.filter((a) => a.kind === "image" || a.kind === "video"),
    [assets],
  );

  const props = (item.props ?? {}) as Record<string, unknown>;
  const current: string[] = multi
    ? Array.isArray(props.assetIds)
      ? (props.assetIds as unknown[]).filter((x): x is string => typeof x === "string")
      : []
    : typeof props.assetId === "string"
      ? [props.assetId]
      : [];

  const setSlot = (index: number, assetId: string) => {
    const next = current.slice();
    while (next.length < slots) next.push("");
    next[index] = assetId;
    const cleaned = next.map((x) => x).filter((_, i) => i < slots);
    const nonEmpty = cleaned.filter((x) => x.length > 0);

    // Write props (assetId/assetIds) + assetRefs so the renderer + deps agree.
    onWrite(multi ? cleaned : cleaned[0] ?? "");
    if (project) {
      patchLocal(
        patchLocalItem(project, item.id, (i) => ({
          ...i,
          assetRefs: nonEmpty,
        }) as Item),
      );
    }
    debounced(`mg-refs-${item.id}`, "editItemProperties", {
      itemId: item.id,
      patch: { assetRefs: nonEmpty },
    });
  };

  if (media.length === 0) {
    return (
      <p className="rounded-control border border-dashed border-line-1 px-2 py-2 text-[11px] text-ink-2">
        Upload an image or video in the Footage panel, then pick it here.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[11px] font-medium text-ink-2">
        {multi ? `Media (${slots} slots)` : "Media"}
      </span>
      {Array.from({ length: slots }).map((_, i) => (
        <select
          key={i}
          value={current[i] ?? ""}
          onChange={(e) => setSlot(i, e.target.value)}
          className="h-8 w-full rounded-control border border-line-1 bg-bg-2 px-2 text-xs text-ink-0 outline-none"
        >
          <option value="">
            {multi ? `Slot ${i + 1} — none` : "Select media"}
          </option>
          {media.map((a) => (
            <option key={a.id} value={a.id}>
              {a.kind === "video" ? "🎬 " : "🖼 "}
              {a.filename}
            </option>
          ))}
        </select>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Mask                                                                       */
/* -------------------------------------------------------------------------- */

function maskBounds(points?: Array<{ x: number; y: number }>): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  if (!points || points.length < 2) return { x: 0, y: 0, w: 1, h: 1 };
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function MaskSection({ item }: { item: Item }) {
  const project = useEditorStore((s) => s.project);
  const runOp = useEditorStore((s) => s.runOp);
  const patchLocal = useEditorStore((s) => s.patchLocal);
  const debounced = useDebouncedOp();

  const mask = item.mask;

  const addMask = (shape: "rect" | "ellipse") => {
    void runOp("setMask", {
      itemId: item.id,
      mask: {
        shape,
        points: [
          { x: 0.1, y: 0.1 },
          { x: 0.9, y: 0.9 },
        ],
        feather: 0,
        inverted: false,
        keyframes: [],
      },
    }).catch((e) =>
      toast.error(e instanceof Error ? e.message : "Add mask failed"),
    );
  };

  const apply = (next: Mask) => {
    if (!project) return;
    patchLocal(
      patchLocalItem(project, item.id, (i) => ({ ...i, mask: next }) as Item),
    );
    debounced(`mask-${item.id}`, "setMask", { itemId: item.id, mask: next });
  };

  const remove = () => {
    void runOp("removeMask", { itemId: item.id }).catch((e) =>
      toast.error(e instanceof Error ? e.message : "Remove mask failed"),
    );
  };

  if (!mask) {
    return (
      <Section title="Mask">
        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={() => addMask("rect")}
            className="flex items-center justify-center gap-1.5 rounded-control border border-dashed border-line-1 py-1.5 text-xs text-ink-1 hover:border-accent hover:text-ink-0"
          >
            <Square className="h-3.5 w-3.5" /> Rect
          </button>
          <button
            onClick={() => addMask("ellipse")}
            className="flex items-center justify-center gap-1.5 rounded-control border border-dashed border-line-1 py-1.5 text-xs text-ink-1 hover:border-accent hover:text-ink-0"
          >
            <Circle className="h-3.5 w-3.5" /> Ellipse
          </button>
        </div>
      </Section>
    );
  }

  const b = maskBounds(mask.points);
  const setBounds = (patch: Partial<{ x: number; y: number; w: number; h: number }>) => {
    const nb = { ...b, ...patch };
    const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
    const x = clamp01(nb.x);
    const y = clamp01(nb.y);
    const w = Math.min(1 - x, Math.max(0.01, nb.w));
    const h = Math.min(1 - y, Math.max(0.01, nb.h));
    apply({
      ...mask,
      points: [
        { x, y },
        { x: x + w, y: y + h },
      ],
    });
  };

  return (
    <Section title="Mask">
      <div className="flex items-center justify-between">
        <span className="text-xs capitalize text-ink-1">{mask.shape}</span>
        <button
          onClick={remove}
          className="flex items-center gap-1 text-[11px] text-ink-2 hover:text-danger"
        >
          <X className="h-3 w-3" /> Remove
        </button>
      </div>
      {mask.shape !== "path" && (
        <div className="grid grid-cols-2 gap-2">
          <ScrubNumber
            label="X"
            value={b.x}
            step={0.005}
            min={0}
            max={1}
            precision={3}
            onChange={(v) => setBounds({ x: v })}
          />
          <ScrubNumber
            label="Y"
            value={b.y}
            step={0.005}
            min={0}
            max={1}
            precision={3}
            onChange={(v) => setBounds({ y: v })}
          />
          <ScrubNumber
            label="W"
            value={b.w}
            step={0.005}
            min={0.01}
            max={1}
            precision={3}
            onChange={(v) => setBounds({ w: v })}
          />
          <ScrubNumber
            label="H"
            value={b.h}
            step={0.005}
            min={0.01}
            max={1}
            precision={3}
            onChange={(v) => setBounds({ h: v })}
          />
        </div>
      )}
      {mask.shape === "path" && (
        <p className="text-[11px] text-ink-2">
          Path mask ({mask.points?.length ?? 0} points) — edit points via Claude.
        </p>
      )}
      <LabeledSlider
        label="Feather (px)"
        value={mask.feather}
        min={0}
        max={100}
        step={1}
        onChange={(v) => apply({ ...mask, feather: v })}
      />
      <label className="flex items-center gap-2 text-[11px] text-ink-1">
        <input
          type="checkbox"
          checked={mask.inverted}
          onChange={(e) => apply({ ...mask, inverted: e.target.checked })}
          className="accent-accent"
        />
        Invert
      </label>
    </Section>
  );
}

function EffectsSection({ item }: { item: Item }) {
  const runOp = useEditorStore((s) => s.runOp);
  const debounced = useDebouncedOp();
  const project = useEditorStore((s) => s.project);
  const patchLocal = useEditorStore((s) => s.patchLocal);

  const supported = listEffects().filter((d) =>
    d.supportedTypes.includes(item.type),
  );

  return (
    <Section title="Effects" marker="effects-section">
      <div className="flex flex-col gap-2">
        {item.effects.length === 0 && (
          <p className="text-[11px] text-ink-2">No effects</p>
        )}
        {item.effects.map((fx) => {
          const def = EFFECT_REGISTRY[fx.name];
          return (
            <div
              key={fx.id}
              className="rounded-[9px] border border-line-0 bg-bg-1 p-2.5"
            >
              <div className="mb-1.5 flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-medium text-ink-0">
                  <Wand2 className="h-3 w-3 text-accent" />
                  {def?.label ?? fx.name}
                </span>
                <button
                  onClick={() =>
                    void runOp("writeEffects", {
                      itemId: item.id,
                      remove: [fx.id],
                    })
                  }
                  className="text-ink-2 hover:text-danger"
                  aria-label="Remove effect"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
              {def?.params
                .filter((p) => p.type === "number")
                .map((p) => {
                  const val =
                    typeof fx.params[p.key] === "number"
                      ? (fx.params[p.key] as number)
                      : (p.default as number);
                  return (
                    <LabeledSlider
                      key={p.key}
                      label={p.label}
                      value={val}
                      min={p.min ?? 0}
                      max={p.max ?? 1}
                      step={p.step ?? 0.01}
                      onChange={(v) => {
                        if (!project) return;
                        patchLocal({
                          ...project,
                          tracks: project.tracks.map((t) => ({
                            ...t,
                            items: t.items.map((it) =>
                              it.id === item.id
                                ? {
                                    ...it,
                                    effects: it.effects.map((e) =>
                                      e.id === fx.id
                                        ? { ...e, params: { ...e.params, [p.key]: v } }
                                        : e,
                                    ),
                                  }
                                : it,
                            ),
                          })),
                        });
                        debounced(`fx-${item.id}-${fx.id}-${p.key}`, "writeEffects", {
                          itemId: item.id,
                          update: [{ id: fx.id, params: { [p.key]: v } }],
                        });
                      }}
                    />
                  );
                })}
            </div>
          );
        })}
      </div>

      {supported.length > 0 && (
        <Dropdown
          trigger={
            <button className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-control border border-dashed border-line-1 py-1.5 text-xs text-ink-1 hover:border-accent hover:text-ink-0">
              <Plus className="h-3.5 w-3.5" /> Add effect
            </button>
          }
        >
          {(close) => (
            <div className="max-h-64 overflow-y-auto">
              {supported.map((d) => (
                <DropdownItem
                  key={d.name}
                  onClick={() => {
                    close();
                    void runOp("writeEffects", {
                      itemId: item.id,
                      add: [{ name: d.name }],
                    });
                  }}
                >
                  {d.label}
                </DropdownItem>
              ))}
            </div>
          )}
        </Dropdown>
      )}
    </Section>
  );
}

function Header({ children }: { children: React.ReactNode }) {
  return (
    <div className="micro-label hi-edge flex h-11 shrink-0 items-center border-b border-line-1 bg-bg-2 px-3.5">
      {children}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Multi-select shared actions (item 6)                                       */
/* -------------------------------------------------------------------------- */

function MultiSelectPanel({
  project,
  selection,
}: {
  project: Project;
  selection: string[];
}) {
  const runOps = useEditorStore((s) => s.runOps);
  const actions = useTimelineActions();

  const items = selection
    .map((id) => findItemById(project, id))
    .filter((i): i is Item => Boolean(i));
  const transformables = items.filter((i) => "transform" in i);

  /** Align selected items on the canvas via a batched setTransform. */
  const align = (pos: "left" | "center" | "right") => {
    if (transformables.length === 0) return;
    const offset = Math.round(project.width * 0.25);
    const x = pos === "left" ? -offset : pos === "right" ? offset : 0;
    void runOps(
      transformables.map((i) => ({
        op: "setTransform",
        args: { itemId: i.id, transform: { x } },
      })),
    ).catch((e) =>
      toast.error(e instanceof Error ? e.message : "Align failed"),
    );
  };

  const t0 = items.length ? Math.min(...items.map((i) => i.start)) : 0;
  const t1 = items.length ? Math.max(...items.map((i) => i.end)) : 0;

  return (
    <>
      <div className="hi-edge sticky top-0 z-10 flex h-11 shrink-0 items-center gap-2 border-b border-line-1 bg-bg-2 px-3.5">
        <span className="micro-label">{selection.length} selected</span>
        <span className="ml-auto flex items-center gap-1 text-[11px] text-ink-1">
          <Timecode seconds={t0} fps={project.fps} />
          <span className="text-ink-2">→</span>
          <Timecode seconds={t1} fps={project.fps} />
        </span>
      </div>
      <Section title="Shared actions">
        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={() => void actions.duplicateSelected()}
            className="flex items-center justify-center gap-1.5 rounded-control border border-line-1 py-1.5 text-xs text-ink-0 transition-colors hover:border-accent"
          >
            <Copy className="h-3.5 w-3.5" /> Duplicate
          </button>
          <button
            onClick={() => void actions.deleteSelected()}
            className="flex items-center justify-center gap-1.5 rounded-control border border-line-1 py-1.5 text-xs text-danger transition-colors hover:border-danger"
          >
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </button>
        </div>
      </Section>
      {transformables.length > 0 && (
        <Section title="Align on canvas">
          <div className="grid grid-cols-3 gap-1">
            <button
              onClick={() => align("left")}
              className="flex items-center justify-center gap-1 rounded-control border border-line-1 py-1.5 text-[11px] text-ink-1 transition-colors hover:border-accent hover:text-ink-0"
              title="Align left"
            >
              <AlignStartVertical className="h-3.5 w-3.5" /> Left
            </button>
            <button
              onClick={() => align("center")}
              className="flex items-center justify-center gap-1 rounded-control border border-line-1 py-1.5 text-[11px] text-ink-1 transition-colors hover:border-accent hover:text-ink-0"
              title="Align center"
            >
              <AlignCenterVertical className="h-3.5 w-3.5" /> Center
            </button>
            <button
              onClick={() => align("right")}
              className="flex items-center justify-center gap-1 rounded-control border border-line-1 py-1.5 text-[11px] text-ink-1 transition-colors hover:border-accent hover:text-ink-0"
              title="Align right"
            >
              <AlignEndVertical className="h-3.5 w-3.5" /> Right
            </button>
          </div>
          <p className="text-[11px] text-ink-2">
            Applies to the {transformables.length} visual item
            {transformables.length === 1 ? "" : "s"} in the selection.
          </p>
        </Section>
      )}
    </>
  );
}

/* -------------------------------------------------------------------------- */
/* Collapsible section with open-state memory (item 6)                        */
/* -------------------------------------------------------------------------- */

const SECTIONS_KEY = "lyra.inspectorSections";

function loadSectionState(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(SECTIONS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, boolean>)
      : {};
  } catch {
    return {};
  }
}

function saveSectionState(title: string, open: boolean) {
  try {
    const cur = loadSectionState();
    cur[title] = open;
    window.localStorage.setItem(SECTIONS_KEY, JSON.stringify(cur));
  } catch {
    /* ignore */
  }
}

/**
 * Collapse state persists forever, so a section closed once stays closed in
 * every later session — across every item type. That silently hides whole
 * features (outline, mask, effects, reframe) with no hint they exist, and
 * nothing in the UI put them back. This resets every section to open.
 */
export const EXPAND_SECTIONS_EVENT = "lyra:expand-sections";

function expandAllSections() {
  try {
    window.localStorage.removeItem(SECTIONS_KEY);
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent(EXPAND_SECTIONS_EVENT));
}

function Section({
  title,
  children,
  marker,
}: {
  title: string;
  children: React.ReactNode;
  /** Optional data-* marker used to scroll/flash this section from the rail. */
  marker?: string;
}) {
  // Memory key ignores dynamic suffixes ("Graphic · Title Card" → "Graphic").
  const memKey = title.split("·")[0]!.trim();
  const [open, setOpen] = React.useState(true);
  React.useEffect(() => {
    setOpen(loadSectionState()[memKey] !== false);
  }, [memKey]);

  // The rail "Effects" button focuses this section — make sure it's expanded.
  React.useEffect(() => {
    if (marker !== "effects-section") return;
    const onFocus = () => setOpen(true);
    window.addEventListener("lyra:focus-effects", onFocus);
    return () => window.removeEventListener("lyra:focus-effects", onFocus);
  }, [marker]);

  // "Expand all" — reopen regardless of remembered state.
  React.useEffect(() => {
    const onExpand = () => setOpen(true);
    window.addEventListener(EXPAND_SECTIONS_EVENT, onExpand);
    return () => window.removeEventListener(EXPAND_SECTIONS_EVENT, onExpand);
  }, []);

  const toggle = () => {
    setOpen((v) => {
      saveSectionState(memKey, !v);
      return !v;
    });
  };

  return (
    <div
      // shrink-0 is load-bearing: the Inspector is a flex column, so these
      // cards default to flex-shrink:1 and get COMPRESSED to fit its height
      // instead of overflowing it. scrollHeight then equals clientHeight — no
      // scrollbar ever appears — while each card (overflow-hidden) silently
      // clips its own contents mid-row. That is why the panel would not scroll
      // and its lower controls were unreachable.
      className="card mx-3 mt-3 shrink-0 overflow-hidden border border-line-1 transition-shadow duration-[140ms]"
      {...(marker ? { [`data-${marker}`]: "" } : {})}
    >
      <button
        onClick={toggle}
        aria-expanded={open}
        className="hi-edge flex w-full items-center gap-1.5 px-3.5 py-2 text-left transition-colors hover:bg-bg-4/50"
      >
        <ChevronRight
          className={`h-3 w-3 text-ink-2 transition-transform duration-[140ms] ease-[cubic-bezier(.2,.8,.2,1)] ${
            open ? "rotate-90" : ""
          }`}
        />
        <span className="micro-label">{title}</span>
      </button>
      {open && (
        <div className="flex flex-col gap-2.5 border-t border-line-0 p-3.5">
          {children}
        </div>
      )}
    </div>
  );
}

function LabeledSlider({
  label,
  value,
  min,
  max,
  step = 0.01,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
}) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-[11px] text-ink-2">
        <span>{label}</span>
        <span className="font-mono tabular-nums text-ink-1">{value.toFixed(2)}</span>
      </div>
      <Slider value={value} min={min} max={max} step={step} onChange={onChange} />
    </div>
  );
}

function ColorInput({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  label?: string;
}) {
  return (
    <label className="flex items-center gap-2">
      {label && <span className="text-[11px] text-ink-2">{label}</span>}
      <input
        type="color"
        value={/^#[0-9a-fA-F]{6}$/.test(value) ? value : "#ffffff"}
        onChange={(e) => onChange(e.target.value)}
        className="h-7 w-full cursor-pointer rounded-control border border-line-1 bg-bg-2"
      />
    </label>
  );
}
