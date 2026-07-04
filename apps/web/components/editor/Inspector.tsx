"use client";
import * as React from "react";
import type { Item, Project } from "@lyra/timeline";
import { EFFECT_REGISTRY, listEffects } from "@lyra/timeline";
import { Plus, Trash2, Wand2 } from "lucide-react";
import { useEditorStore } from "@/state/editor-store";
import { useDebouncedOp } from "./useDebouncedOp";
import { findItemById } from "./timeline-actions";
import { ScrubNumber } from "@/components/ui/scrub-number";
import { Slider } from "@/components/ui/slider";
import { Dropdown, DropdownItem } from "@/components/ui/dropdown";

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

  const item =
    project && selection.length === 1
      ? findItemById(project, selection[0]!)
      : undefined;

  if (!project) return null;

  if (!item) {
    return (
      <aside className="flex w-72 shrink-0 flex-col border-l border-zinc-800 bg-zinc-900">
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
    <aside className="flex w-72 shrink-0 flex-col overflow-y-auto border-l border-zinc-800 bg-zinc-900">
      <Header>
        <span className="capitalize">{item.type}</span>
        <span className="ml-2 font-mono text-[11px] text-zinc-500">{item.id}</span>
      </Header>

      {hasTransform && transform && (
        <Section title="Transform">
          <div className="grid grid-cols-2 gap-2">
            <ScrubNumber
              label="X"
              value={transform.x ?? 0}
              step={1}
              onChange={(v) => updateTransform("x", v)}
            />
            <ScrubNumber
              label="Y"
              value={transform.y ?? 0}
              step={1}
              onChange={(v) => updateTransform("y", v)}
            />
            <ScrubNumber
              label="S"
              value={transform.scale ?? 1}
              step={0.01}
              min={0.01}
              precision={2}
              onChange={(v) => updateTransform("scale", v)}
            />
            <ScrubNumber
              label="R"
              value={transform.rotation ?? 0}
              step={1}
              onChange={(v) => updateTransform("rotation", v)}
            />
          </div>
          <LabeledSlider
            label="Opacity"
            value={transform.opacity ?? 1}
            min={0}
            max={1}
            onChange={(v) => updateTransform("opacity", v)}
          />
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
            <ColorInput
              label="Active"
              value={item.style.activeFill}
              onChange={(v) =>
                updateProp({ style: { ...item.style, activeFill: v } })
              }
            />
          </div>
        </Section>
      )}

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

      <EffectsSection item={item} />
    </aside>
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
    <Section title="Effects">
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
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="border-b border-zinc-800/70 p-3">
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
