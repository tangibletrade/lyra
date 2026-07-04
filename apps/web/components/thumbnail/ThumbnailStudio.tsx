"use client";
import * as React from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Thumbnail } from "@remotion/player";
import { TimelineComposition } from "@lyra/compositions";
import {
  ArrowLeft,
  Download,
  Save,
  Sparkles,
  Trash2,
  ChevronUp,
  ChevronDown,
  Type as TypeIcon,
  Square,
  Circle,
  MoveUpRight,
  Smile,
  Loader2,
  Image as ImageIcon,
  Wand2,
} from "lucide-react";
import { engine, type EngineAsset } from "@/lib/engine-client";
import { buildAssetMap } from "@/lib/assets";
import { Button } from "@/components/ui/button";
import {
  CANVAS_SIZES,
  emptyStudioDoc,
  items as docItems,
  addLayer,
  deleteLayer,
  moveLayer,
  updateTransform,
  resizeDoc,
  layerLabel,
  makeText,
  makeShape,
  makeEmoji,
  makeBackground,
  makeSubject,
  TEXT_PRESETS,
  type StudioDoc,
} from "@/lib/thumbnail-doc";
import { FramePicker } from "./FramePicker";

/* eslint-disable @typescript-eslint/no-explicit-any */

const EMOJIS = ["🔥", "😱", "😮", "💰", "✅", "❌", "👀", "🤯", "⚡", "🚀", "💯", "👉"];
const PRESET_STYLES = [
  { name: "big-bold", label: "Big Bold" },
  { name: "tech-clean", label: "Tech Clean" },
  { name: "vlog-pop", label: "Vlog Pop" },
  { name: "before-after", label: "Before / After" },
  { name: "reaction", label: "Reaction" },
  { name: "minimal-luxe", label: "Minimal Luxe" },
];
const BG_MODES = [
  { key: "gradient", label: "Gradient" },
  { key: "solid", label: "Solid" },
  { key: "blurred-frame", label: "Blurred frame" },
  { key: "frame", label: "Frame" },
] as const;

export function ThumbnailStudio({
  projectId,
  project,
  initialAssets,
}: {
  projectId: string;
  project: any;
  initialAssets: EngineAsset[];
}) {
  const [sizeKey, setSizeKey] = React.useState<string>("yt");
  const size = CANVAS_SIZES.find((s) => s.key === sizeKey) ?? CANVAS_SIZES[0];
  const [doc, setDoc] = React.useState<StudioDoc>(() =>
    emptyStudioDoc(projectId, size.width, size.height, project?.style),
  );
  const [selected, setSelected] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<string>("");

  const accent = project?.style?.colors?.accent ?? "#ffd400";

  const assetsQ = useQuery({
    queryKey: ["assets", projectId],
    queryFn: () => engine.getAssets(projectId),
    initialData: initialAssets,
    refetchInterval: 4000,
  });
  const assets = assetsQ.data ?? [];
  const assetMap = React.useMemo(() => buildAssetMap(assets), [assets]);

  // Keep doc canvas in sync with the size preset.
  React.useEffect(() => {
    setDoc((d) => resizeDoc(d, size.width, size.height));
  }, [size.width, size.height]);

  function push(next: StudioDoc) {
    setDoc(next);
  }
  function addAndSelect(item: any) {
    push(addLayer(doc, item));
    setSelected(item.id);
  }

  /* ------------------------------ backgrounds --------------------------- */
  const [bgMode, setBgMode] = React.useState<(typeof BG_MODES)[number]["key"]>("gradient");
  const [bgColor, setBgColor] = React.useState("#1a1030");
  const [bgColor2, setBgColor2] = React.useState("#0b0b12");
  const [bgFrameId, setBgFrameId] = React.useState<string>("");

  async function applyBackground() {
    setBusy("bg");
    setStatus("Baking background…");
    try {
      const { asset } = await engine.thumbnailBackground(projectId, {
        mode: bgMode,
        sizeKey,
        color: bgColor,
        color2: bgColor2,
        frameAssetId: bgMode === "frame" || bgMode === "blurred-frame" ? bgFrameId : undefined,
      });
      // Replace any existing background (first image with no big effect stack) —
      // simplest: drop a fresh cover image at the BOTTOM of the layer list.
      const list = docItems(doc).filter((it) => !it._bg);
      const bg = { ...makeBackground(asset.id), _bg: true };
      push({ ...doc, tracks: [{ ...doc.tracks[0]!, items: [bg, ...list] }] });
      assetsQ.refetch();
      setStatus("Background applied.");
    } catch (e: any) {
      setStatus(`Background failed: ${e?.message ?? e}`);
    } finally {
      setBusy(null);
    }
  }

  /* ------------------------------ preset compose ------------------------ */
  const [presetName, setPresetName] = React.useState("big-bold");
  const [title, setTitle] = React.useState("YOUR TITLE");
  const [subtitle, setSubtitle] = React.useState("");

  async function composePreset() {
    setBusy("compose");
    setStatus("Composing preset (extract + cutout + render)…");
    try {
      const res = await engine.composeThumbnail(projectId, {
        preset: presetName,
        title,
        subtitle: subtitle || undefined,
        sizeKey,
        assetId: bgFrameId || undefined,
        cutout: !!bgFrameId,
      });
      setDoc(res.doc as StudioDoc);
      setSelected(null);
      assetsQ.refetch();
      setStatus("Preset composed.");
    } catch (e: any) {
      setStatus(`Compose failed: ${e?.message ?? e}`);
    } finally {
      setBusy(null);
    }
  }

  /* ------------------------------ export -------------------------------- */
  async function exportPng(saveAsAsset: boolean) {
    setBusy(saveAsAsset ? "save" : "download");
    setStatus(saveAsAsset ? "Saving as asset…" : "Rendering PNG…");
    try {
      if (saveAsAsset) {
        const { asset } = await engine.saveThumbnailAsset(projectId, docForRender(doc), title || "thumbnail");
        assetsQ.refetch();
        setStatus(`Saved as ${asset.id}.`);
      } else {
        const blob = await engine.renderThumbnailDoc(projectId, docForRender(doc), { scale: 2 });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${(title || "thumbnail").replace(/\s+/g, "-")}.png`;
        a.click();
        URL.revokeObjectURL(url);
        setStatus("Downloaded PNG.");
      }
    } catch (e: any) {
      setStatus(`Export failed: ${e?.message ?? e}`);
    } finally {
      setBusy(null);
    }
  }

  const list = docItems(doc);
  const previewInput = React.useMemo(
    () => ({ project: docForRender(doc), assets: assetMap }),
    [doc, assetMap],
  );

  return (
    <div className="flex h-screen flex-col bg-zinc-950 text-zinc-100">
      {/* top bar */}
      <header className="flex items-center gap-3 border-b border-zinc-800 px-4 py-2">
        <Link href={`/project/${projectId}`}>
          <Button variant="ghost" size="sm">
            <ArrowLeft className="h-4 w-4" /> Editor
          </Button>
        </Link>
        <span className="text-sm font-semibold">Thumbnail Studio</span>
        <div className="ml-2 flex gap-1">
          {CANVAS_SIZES.map((s) => (
            <button
              key={s.key}
              onClick={() => setSizeKey(s.key)}
              className={`rounded px-2 py-1 text-[11px] ${
                sizeKey === s.key
                  ? "bg-violet-600 text-white"
                  : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
              }`}
            >
              {s.label.split(" ")[0]}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {status && <span className="text-[11px] text-zinc-400">{status}</span>}
          <Button variant="outline" size="sm" onClick={() => exportPng(true)} disabled={!!busy}>
            {busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            Save asset
          </Button>
          <Button variant="primary" size="sm" onClick={() => exportPng(false)} disabled={!!busy}>
            {busy === "download" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
            Export PNG
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* left tools */}
        <aside className="w-72 shrink-0 space-y-4 overflow-y-auto border-r border-zinc-800 p-3">
          <Section title="Quick preset" icon={<Sparkles className="h-3.5 w-3.5" />}>
            <select
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              className="w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs"
            >
              {PRESET_STYLES.map((p) => (
                <option key={p.name} value={p.name}>{p.label}</option>
              ))}
            </select>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Title"
              className="w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs"
            />
            <input
              value={subtitle}
              onChange={(e) => setSubtitle(e.target.value)}
              placeholder="Subtitle (optional)"
              className="w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs"
            />
            <Button size="sm" variant="primary" className="w-full" onClick={composePreset} disabled={!!busy}>
              {busy === "compose" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wand2 className="h-3.5 w-3.5" />}
              Build from preset
            </Button>
            <p className="text-[10px] text-zinc-500">
              Pick a frame source below first for an auto subject cutout.
            </p>
          </Section>

          <Section title="Grab frame / cutout" icon={<ImageIcon className="h-3.5 w-3.5" />}>
            <FramePicker
              projectId={projectId}
              assets={assets}
              onFrame={(a) => {
                setBgFrameId(a.id);
                setStatus(`Frame ${a.id} grabbed.`);
              }}
              onSubject={(a) => {
                addAndSelect(makeSubject(doc, a.id, { outline: true, src: { width: a.width, height: a.height } }));
                setStatus(`Subject ${a.id} added.`);
              }}
              onAssetsChanged={() => assetsQ.refetch()}
            />
          </Section>

          <Section title="Background" icon={<ImageIcon className="h-3.5 w-3.5" />}>
            <div className="flex flex-wrap gap-1">
              {BG_MODES.map((m) => (
                <button
                  key={m.key}
                  onClick={() => setBgMode(m.key)}
                  className={`rounded px-2 py-1 text-[11px] ${
                    bgMode === m.key ? "bg-violet-600 text-white" : "bg-zinc-800 text-zinc-300"
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {(bgMode === "solid" || bgMode === "gradient") && (
              <div className="flex items-center gap-2">
                <ColorInput value={bgColor} onChange={setBgColor} label="Color" />
                {bgMode === "gradient" && <ColorInput value={bgColor2} onChange={setBgColor2} label="→" />}
              </div>
            )}
            {(bgMode === "frame" || bgMode === "blurred-frame") && (
              <p className="text-[10px] text-zinc-500">
                {bgFrameId ? `Using frame ${bgFrameId}.` : "Grab a frame above to use as background."}
              </p>
            )}
            <Button size="sm" variant="outline" className="w-full" onClick={applyBackground} disabled={!!busy}>
              {busy === "bg" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              Apply background
            </Button>
          </Section>

          <Section title="Text" icon={<TypeIcon className="h-3.5 w-3.5" />}>
            <div className="grid grid-cols-2 gap-1">
              {TEXT_PRESETS.map((p) => (
                <button
                  key={p.key}
                  onClick={() => addAndSelect(makeText(doc, title || "HEADLINE", p.key, accent))}
                  className="rounded bg-zinc-800 px-2 py-1.5 text-[11px] hover:bg-zinc-700"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </Section>

          <Section title="Shapes" icon={<Square className="h-3.5 w-3.5" />}>
            <div className="flex gap-1">
              <IconBtn onClick={() => addAndSelect(makeShape(doc, "rect", accent))}><Square className="h-4 w-4" /></IconBtn>
              <IconBtn onClick={() => addAndSelect(makeShape(doc, "ellipse", accent))}><Circle className="h-4 w-4" /></IconBtn>
              <IconBtn onClick={() => addAndSelect(makeShape(doc, "arrow", "#ff2020"))}><MoveUpRight className="h-4 w-4" /></IconBtn>
            </div>
          </Section>

          <Section title="Emoji" icon={<Smile className="h-3.5 w-3.5" />}>
            <div className="flex flex-wrap gap-1">
              {EMOJIS.map((e) => (
                <button
                  key={e}
                  onClick={() => addAndSelect(makeEmoji(doc, e))}
                  className="rounded bg-zinc-800 px-2 py-1 text-base hover:bg-zinc-700"
                >
                  {e}
                </button>
              ))}
            </div>
          </Section>
        </aside>

        {/* center preview */}
        <main className="flex min-w-0 flex-1 items-center justify-center overflow-auto bg-[#0d0d10] p-6">
          <div
            className="max-h-full max-w-full overflow-hidden rounded-lg shadow-2xl ring-1 ring-zinc-800"
            style={{ aspectRatio: `${size.width} / ${size.height}`, width: previewWidth(size) }}
          >
            <Thumbnail
              component={TimelineComposition as any}
              inputProps={previewInput as any}
              compositionWidth={size.width}
              compositionHeight={size.height}
              frameToDisplay={0}
              durationInFrames={1}
              fps={30}
              style={{ width: "100%", height: "100%" }}
            />
          </div>
        </main>

        {/* right: layer list + selected transform */}
        <aside className="w-64 shrink-0 space-y-3 overflow-y-auto border-l border-zinc-800 p-3">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
            Layers ({list.length})
          </h3>
          <div className="space-y-1">
            {list.length === 0 && (
              <p className="text-[11px] text-zinc-500">
                No layers yet. Add a background, text, or build from a preset.
              </p>
            )}
            {/* Topmost first (last in array renders on top per RenderItem order). */}
            {[...list].reverse().map((it) => (
              <div
                key={it.id}
                onClick={() => setSelected(it.id)}
                className={`flex items-center gap-1 rounded px-2 py-1.5 text-[11px] cursor-pointer ${
                  selected === it.id ? "bg-violet-600/30 ring-1 ring-violet-500" : "bg-zinc-900 hover:bg-zinc-800"
                }`}
              >
                <span className="min-w-0 flex-1 truncate">{layerLabel(it)}</span>
                <button onClick={(e) => { e.stopPropagation(); push(moveLayer(doc, it.id, 1)); }} className="text-zinc-400 hover:text-white">
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
                <button onClick={(e) => { e.stopPropagation(); push(moveLayer(doc, it.id, -1)); }} className="text-zinc-400 hover:text-white">
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
                <button onClick={(e) => { e.stopPropagation(); push(deleteLayer(doc, it.id)); if (selected === it.id) setSelected(null); }} className="text-red-400 hover:text-red-300">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>

          {selected && <SelectedControls doc={doc} itemId={selected} onChange={push} />}
        </aside>
      </div>
    </div>
  );
}

/* --------------------------------- helpers -------------------------------- */

/** Strip client-only fields (_bg) before sending the doc to the engine. */
function docForRender(doc: StudioDoc): any {
  return {
    ...doc,
    tracks: doc.tracks.map((t) => ({
      ...t,
      items: t.items.map(({ _bg, ...rest }: any) => rest),
    })),
  };
}

function previewWidth(size: { width: number; height: number }): number {
  // Cap the preview so tall (9:16) formats fit vertically.
  const maxH = 620;
  const byH = (size.width / size.height) * maxH;
  return Math.min(760, byH);
}

function Section({ title, icon, children }: { title: string; icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
        {icon} {title}
      </div>
      {children}
    </div>
  );
}

function IconBtn({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} className="flex h-9 w-9 items-center justify-center rounded bg-zinc-800 hover:bg-zinc-700">
      {children}
    </button>
  );
}

function ColorInput({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <label className="flex items-center gap-1 text-[11px] text-zinc-400">
      {label}
      <input type="color" value={value} onChange={(e) => onChange(e.target.value)} className="h-6 w-8 rounded border border-zinc-700 bg-transparent" />
    </label>
  );
}

/** Position/scale/rotation sliders for the selected layer. */
function SelectedControls({ doc, itemId, onChange }: { doc: StudioDoc; itemId: string; onChange: (d: StudioDoc) => void }) {
  const item = docItems(doc).find((it: any) => it.id === itemId) as any;
  if (!item?.transform) return null;
  const t = item.transform;
  const w = doc.width;
  const h = doc.height;
  return (
    <div className="space-y-2 rounded-md border border-zinc-800 p-2">
      <h4 className="text-[11px] font-semibold text-zinc-300">Selected · {item.type}</h4>
      {item.type === "text" && (
        <input
          value={item.text}
          onChange={(e) => onChange({ ...doc, tracks: [{ ...doc.tracks[0]!, items: docItems(doc).map((it: any) => it.id === itemId ? { ...it, text: e.target.value } : it) }] })}
          className="w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px]"
        />
      )}
      <Range label="X" value={t.x} min={-w / 2} max={w / 2} onChange={(v) => onChange(updateTransform(doc, itemId, { x: v }))} />
      <Range label="Y" value={t.y} min={-h / 2} max={h / 2} onChange={(v) => onChange(updateTransform(doc, itemId, { y: v }))} />
      <Range label="Scale" value={t.scale} min={0.1} max={3} step={0.02} onChange={(v) => onChange(updateTransform(doc, itemId, { scale: v }))} />
      <Range label="Rotate" value={t.rotation} min={-45} max={45} step={1} onChange={(v) => onChange(updateTransform(doc, itemId, { rotation: v }))} />
    </div>
  );
}

function Range({ label, value, min, max, step = 1, onChange }: { label: string; value: number; min: number; max: number; step?: number; onChange: (v: number) => void }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-12 text-[10px] text-zinc-500">{label}</span>
      <input type="range" value={value} min={min} max={max} step={step} onChange={(e) => onChange(parseFloat(e.target.value))} className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-zinc-700 accent-violet-500" />
    </div>
  );
}
