"use client";
import * as React from "react";
import type { Item, Mask, Project } from "@lyra/timeline";
import { EFFECT_REGISTRY, listEffects, CAPTION_TEMPLATES } from "@lyra/timeline";
import { Plus, Trash2, Wand2, Square, Circle, X, Scissors, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { engine } from "@/lib/engine-client";
import { useEditorStore } from "@/state/editor-store";
import { useDebouncedOp } from "./useDebouncedOp";
import { findItemById } from "./timeline-actions";
import { KeyframeControl } from "./keyframe-control";
import { ScrubNumber } from "@/components/ui/scrub-number";
import { Slider } from "@/components/ui/slider";
import { Dropdown, DropdownItem } from "@/components/ui/dropdown";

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

/** Deep-set a dotted path into a cloned object (for optimistic local patch). */
function setPath<T>(obj: T, path: string, value: unknown): T {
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

function patchLocalItem(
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

export function Inspector() {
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

  if (!item) {
    return (
      <aside
        ref={asideRef}
        className="flex w-72 shrink-0 flex-col border-l border-zinc-800 bg-zinc-900"
      >
        <Header>Inspector</Header>
        <div className="p-4 text-center text-xs text-zinc-600">
          {selection.length > 1
            ? `${selection.length} items selected`
            : "Select a clip to edit its properties"}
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
      className="lyra-scroll flex w-72 shrink-0 flex-col overflow-y-auto border-l border-zinc-800 bg-zinc-900"
    >
      <Header>
        <span className="capitalize">{item.type}</span>
        <span className="ml-2 font-mono text-[11px] text-zinc-500">{item.id}</span>
      </Header>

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
            className="h-16 w-full resize-none rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-100 outline-none focus:border-violet-500"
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
          <PositionPreset item={item} project={project} />
          <label className="flex items-center gap-2 text-[11px] text-zinc-400">
            <input
              type="checkbox"
              checked={item.style.uppercase}
              onChange={(e) =>
                updateProp({
                  style: { ...item.style, uppercase: e.target.checked },
                })
              }
              className="accent-violet-500"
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
        </Section>
      )}

      {item.type === "image" && <ImageSection item={item} />}

      {BLENDABLE_TYPES.has(item.type) && (
        <BlendModeSection item={item} onUpdate={updateProp} />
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
        <span className="text-[11px] text-zinc-500">Blend mode</span>
        <select
          value={current}
          onChange={(e) => {
            const v = e.target.value;
            onUpdate({ blendMode: v === "normal" ? null : v });
          }}
          className="h-8 w-full rounded border border-zinc-700 bg-zinc-950 px-2 text-xs capitalize text-zinc-100 outline-none focus:border-violet-500"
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
        className="flex w-full items-center justify-center gap-1.5 rounded-md border border-zinc-700 py-1.5 text-xs text-zinc-200 hover:border-violet-500 disabled:opacity-50"
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Scissors className="h-3.5 w-3.5" />
        )}
        Remove background
      </button>
      {alreadyRemoved && (
        <p className="text-[11px] text-zinc-600">
          A transparent version already exists in your assets.
        </p>
      )}
      <p className="text-[11px] text-zinc-600">
        Creates a new transparent PNG asset — the original stays untouched.
      </p>
    </Section>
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

  return (
    <div>
      <div className="mb-1 text-[11px] text-zinc-500">Quick styles</div>
      <div className="grid grid-cols-2 gap-1">
        {CAPTION_TEMPLATES.map((t) => (
          <button
            key={t.name}
            onClick={() => applyTemplate(t.style as unknown as Record<string, unknown>)}
            title={t.description}
            className="truncate rounded border border-zinc-700 px-1.5 py-1 text-[11px] text-zinc-300 hover:border-violet-500 hover:text-zinc-100"
          >
            {t.label}
          </button>
        ))}
        <button
          onClick={matchProjectStyle}
          className="col-span-2 rounded border border-dashed border-zinc-700 px-1.5 py-1 text-[11px] text-zinc-400 hover:border-violet-500 hover:text-zinc-200"
        >
          Match project style
        </button>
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
      <div className="mb-1 text-[11px] text-zinc-500">Position</div>
      <div className="grid grid-cols-3 gap-1">
        {(["top", "middle", "bottom"] as const).map((pos) => (
          <button
            key={pos}
            onClick={() => setPos(pos)}
            className={`rounded border px-1.5 py-1 text-[11px] capitalize transition-colors ${
              current === pos
                ? "border-violet-500 bg-violet-500/15 text-violet-300"
                : "border-zinc-700 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200"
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
    { key: "accentColor", label: "Accent", type: "color" },
  ],
  statRow: [
    { key: "value1", label: "Value 1", type: "number" },
    { key: "label1", label: "Label 1", type: "text" },
    { key: "value2", label: "Value 2", type: "number" },
    { key: "label2", label: "Label 2", type: "text" },
    { key: "value3", label: "Value 3", type: "number" },
    { key: "label3", label: "Label 3", type: "text" },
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
        <p className="text-[11px] text-zinc-600">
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
              <span className="text-[11px] text-zinc-500">{f.label}</span>
              <textarea
                value={typeof raw === "string" ? raw : ""}
                onChange={(e) => update(f.key, e.target.value)}
                className="h-14 w-full resize-none rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-100 outline-none focus:border-violet-500"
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
              <span className="text-[11px] text-zinc-500">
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
                className="h-20 w-full resize-none rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-100 outline-none focus:border-violet-500"
              />
            </label>
          );
        }
        return (
          <label key={f.key} className="flex flex-col gap-1">
            <span className="text-[11px] text-zinc-500">{f.label}</span>
            <input
              value={typeof raw === "string" ? raw : ""}
              onChange={(e) => update(f.key, e.target.value)}
              className="h-7 w-full rounded border border-zinc-700 bg-zinc-950 px-2 text-xs text-zinc-100 outline-none focus:border-violet-500"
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
      <p className="rounded border border-dashed border-zinc-700 px-2 py-2 text-[11px] text-zinc-500">
        Upload an image or video in the Footage panel, then pick it here.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[11px] font-medium text-zinc-500">
        {multi ? `Media (${slots} slots)` : "Media"}
      </span>
      {Array.from({ length: slots }).map((_, i) => (
        <select
          key={i}
          value={current[i] ?? ""}
          onChange={(e) => setSlot(i, e.target.value)}
          className="h-8 w-full rounded border border-zinc-700 bg-zinc-950 px-2 text-xs text-zinc-100 outline-none focus:border-violet-500"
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
            className="flex items-center justify-center gap-1.5 rounded-md border border-dashed border-zinc-700 py-1.5 text-xs text-zinc-400 hover:border-violet-500 hover:text-zinc-200"
          >
            <Square className="h-3.5 w-3.5" /> Rect
          </button>
          <button
            onClick={() => addMask("ellipse")}
            className="flex items-center justify-center gap-1.5 rounded-md border border-dashed border-zinc-700 py-1.5 text-xs text-zinc-400 hover:border-violet-500 hover:text-zinc-200"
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
        <span className="text-xs capitalize text-zinc-300">{mask.shape}</span>
        <button
          onClick={remove}
          className="flex items-center gap-1 text-[11px] text-zinc-500 hover:text-red-400"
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
        <p className="text-[11px] text-zinc-600">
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
      <label className="flex items-center gap-2 text-[11px] text-zinc-400">
        <input
          type="checkbox"
          checked={mask.inverted}
          onChange={(e) => apply({ ...mask, inverted: e.target.checked })}
          className="accent-violet-500"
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
          <p className="text-[11px] text-zinc-600">No effects</p>
        )}
        {item.effects.map((fx) => {
          const def = EFFECT_REGISTRY[fx.name];
          return (
            <div
              key={fx.id}
              className="rounded-lg border border-zinc-800 bg-zinc-950/50 p-2"
            >
              <div className="mb-1.5 flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
                  <Wand2 className="h-3 w-3 text-violet-400" />
                  {def?.label ?? fx.name}
                </span>
                <button
                  onClick={() =>
                    void runOp("writeEffects", {
                      itemId: item.id,
                      remove: [fx.id],
                    })
                  }
                  className="text-zinc-500 hover:text-red-400"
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
            <button className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-zinc-700 py-1.5 text-xs text-zinc-400 hover:border-violet-500 hover:text-zinc-200">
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
    <div className="flex h-9 shrink-0 items-center border-b border-zinc-800 px-3 text-xs font-semibold uppercase tracking-wide text-zinc-400">
      {children}
    </div>
  );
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
  return (
    <div
      className="border-b border-zinc-800/70 p-3 transition-colors"
      {...(marker ? { [`data-${marker}`]: "" } : {})}
    >
      <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
        {title}
      </div>
      <div className="flex flex-col gap-2">{children}</div>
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
      <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-500">
        <span>{label}</span>
        <span className="font-mono text-zinc-400">{value.toFixed(2)}</span>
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
      {label && <span className="text-[11px] text-zinc-500">{label}</span>}
      <input
        type="color"
        value={/^#[0-9a-fA-F]{6}$/.test(value) ? value : "#ffffff"}
        onChange={(e) => onChange(e.target.value)}
        className="h-7 w-full cursor-pointer rounded border border-zinc-700 bg-zinc-950"
      />
    </label>
  );
}
