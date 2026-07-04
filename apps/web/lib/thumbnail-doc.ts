import type { Project } from "@lyra/timeline";

/**
 * Client-side helpers for building & editing thumbnail docs in the studio.
 *
 * A thumbnail is a single-frame Lyra Project doc (one overlay track, items at
 * t=[0,1)). These helpers create canonical items the read-only compositions
 * renderer understands: positioned via `transform` where the item box is
 * full-canvas & centered (transform.x/y = pixel offset from center).
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

let seq = 0;
function uid(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}${seq}`;
}

export const CANVAS_SIZES = [
  { key: "yt", label: "YouTube 1280×720", width: 1280, height: 720 },
  { key: "ig", label: "Instagram 1080×1350", width: 1080, height: 1350 },
  { key: "tiktok", label: "TikTok 1080×1920", width: 1080, height: 1920 },
  { key: "linkedin", label: "LinkedIn 1200×627", width: 1200, height: 627 },
] as const;

export interface StudioDoc {
  id: string;
  name: string;
  fps: number;
  width: number;
  height: number;
  durationOverride: number;
  tracks: Array<{ id: string; index: number; kind: string; items: any[] }>;
  assets: any[];
  style?: unknown;
  version: number;
}

export function emptyStudioDoc(
  projectId: string,
  width: number,
  height: number,
  style?: unknown,
): StudioDoc {
  return {
    id: projectId,
    name: "thumbnail",
    fps: 30,
    width,
    height,
    durationOverride: 1,
    tracks: [{ id: "overlay_1", index: 1, kind: "overlay", items: [] }],
    assets: [],
    style,
    version: 0,
  };
}

export function items(doc: StudioDoc): any[] {
  return doc.tracks[0]?.items ?? [];
}

export function withItems(doc: StudioDoc, next: any[]): StudioDoc {
  return { ...doc, tracks: [{ ...doc.tracks[0]!, items: next }] };
}

/** Resize the canvas (keeps items; positions are relative to center). */
export function resizeDoc(doc: StudioDoc, width: number, height: number): StudioDoc {
  return { ...doc, width, height };
}

/* ------------------------------ item factories ---------------------------- */

const DUR = 1;

function base(trackId = "overlay_1") {
  return { start: 0, end: DUR, trackId, locked: false, effects: [], keyframes: [] };
}

export interface TextPresetKind {
  key: string;
  label: string;
}
export const TEXT_PRESETS: TextPresetKind[] = [
  { key: "stroke", label: "Thick Stroke" },
  { key: "shadow", label: "Soft Shadow" },
  { key: "chip", label: "Accent Chip" },
  { key: "gradient", label: "Bright Fill" },
];

export function makeText(
  doc: StudioDoc,
  text: string,
  preset: string,
  accent = "#ffd400",
): any {
  const fs = Math.round(doc.height * 0.12);
  const common = {
    id: uid("text"),
    type: "text",
    ...base(),
    text,
    fontFamily: "Impact, 'Arial Black', sans-serif",
    fontSize: fs,
    fill: "#ffffff",
    align: "center",
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
  };
  if (preset === "stroke") {
    return {
      ...common,
      stroke: { color: "#000000", width: Math.round(fs * 0.08) },
      effects: [dropShadow(0, 8, 18, "#000000", 0.7)],
    };
  }
  if (preset === "shadow") {
    return { ...common, effects: [dropShadow(0, 10, 22, "#000000", 0.85)] };
  }
  if (preset === "chip") {
    return {
      ...common,
      fill: "#111111",
      background: { color: accent, padding: 24, radius: 18 },
      effects: [dropShadow(0, 8, 16, "#000000", 0.5)],
    };
  }
  // gradient / bright fill
  return {
    ...common,
    fill: accent,
    stroke: { color: "#000000", width: Math.round(fs * 0.06) },
    effects: [dropShadow(0, 6, 14, "#000000", 0.6)],
  };
}

export function makeEmoji(doc: StudioDoc, emoji: string): any {
  return {
    id: uid("text"),
    type: "text",
    ...base(),
    text: emoji,
    fontFamily: "Arial, sans-serif",
    fontSize: Math.round(doc.height * 0.2),
    fill: "#ffffff",
    align: "center",
    transform: { x: -doc.width * 0.25, y: -doc.height * 0.2, scale: 1, rotation: 0, opacity: 1 },
  };
}

export function makeShape(
  doc: StudioDoc,
  shape: "rect" | "ellipse" | "arrow" | "line",
  accent = "#ff2d55",
): any {
  const cx = doc.width / 2;
  const cy = doc.height / 2;
  if (shape === "arrow" || shape === "line") {
    return {
      id: uid("shape"),
      type: "shape",
      ...base(),
      shape,
      fill: accent,
      stroke: { color: accent, width: Math.round(doc.height * 0.03) },
      points: [
        { x: cx - doc.width * 0.15, y: cy },
        { x: cx + doc.width * 0.15, y: cy },
      ],
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
      effects: [dropShadow(0, 6, 12, "#000000", 0.5)],
    };
  }
  if (shape === "ellipse") {
    return {
      id: uid("shape"),
      type: "shape",
      ...base(),
      shape,
      fill: "#00000000",
      stroke: { color: accent, width: Math.round(doc.height * 0.02) },
      transform: { x: 0, y: 0, scale: 0.7, rotation: 0, opacity: 1 },
    };
  }
  return {
    id: uid("shape"),
    type: "shape",
    ...base(),
    shape: "rect",
    fill: accent,
    transform: { x: 0, y: 0, scale: 0.8, rotation: 0, opacity: 0.95 },
  };
}

/** A full-cover background image item (frame / gradient / blurred / solid PNG). */
export function makeBackground(assetId: string): any {
  return {
    id: uid("image"),
    type: "image",
    ...base(),
    assetId,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
  };
}

/** A placed subject cutout (transparent PNG) with a white sticker outline. */
export function makeSubject(
  doc: StudioDoc,
  assetId: string,
  opts: { outline?: boolean; outlineColor?: string; src?: { width?: number; height?: number } } = {},
): any {
  let scale = 0.9;
  const src = opts.src;
  if (src?.width && src?.height) {
    const fit = Math.min(doc.width / src.width, doc.height / src.height);
    const drawnH = src.height * fit;
    scale = (doc.height * 0.92) / drawnH;
  }
  const effects: any[] = [dropShadow(0, 18, 40, "#000000", 0.55)];
  if (opts.outline) {
    const oc = opts.outlineColor ?? "#ffffff";
    const R = 10;
    for (const [dx, dy] of [
      [R, 0], [-R, 0], [0, R], [0, -R], [R, R], [-R, -R], [R, -R], [-R, R],
    ]) {
      effects.push(dropShadow(dx, dy, 2, oc, 1));
    }
  }
  return {
    id: uid("image"),
    type: "image",
    ...base(),
    assetId,
    transform: { x: doc.width * 0.22, y: doc.height * 0.04, scale, rotation: 0, opacity: 1 },
    effects,
  };
}

function dropShadow(offsetX: number, offsetY: number, blur: number, color: string, opacity: number) {
  return {
    id: uid("effect"),
    name: "drop-shadow",
    params: { offsetX, offsetY, blur, color, opacity },
    enabled: true,
  };
}

/* ------------------------------ item mutation ----------------------------- */

export function moveLayer(doc: StudioDoc, itemId: string, dir: -1 | 1): StudioDoc {
  const list = [...items(doc)];
  const i = list.findIndex((it) => it.id === itemId);
  if (i < 0) return doc;
  const j = i + dir;
  if (j < 0 || j >= list.length) return doc;
  [list[i], list[j]] = [list[j]!, list[i]!];
  return withItems(doc, list);
}

export function deleteLayer(doc: StudioDoc, itemId: string): StudioDoc {
  return withItems(doc, items(doc).filter((it) => it.id !== itemId));
}

export function addLayer(doc: StudioDoc, item: any, atFront = true): StudioDoc {
  const list = items(doc);
  return withItems(doc, atFront ? [...list, item] : [item, ...list]);
}

export function updateLayer(doc: StudioDoc, itemId: string, patch: any): StudioDoc {
  return withItems(
    doc,
    items(doc).map((it) => (it.id === itemId ? { ...it, ...patch } : it)),
  );
}

export function updateTransform(doc: StudioDoc, itemId: string, patch: any): StudioDoc {
  return withItems(
    doc,
    items(doc).map((it) =>
      it.id === itemId ? { ...it, transform: { ...it.transform, ...patch } } : it,
    ),
  );
}

/** A short human label for a layer in the list. */
export function layerLabel(item: any): string {
  if (item.type === "text") return `Text: ${String(item.text).slice(0, 18)}`;
  if (item.type === "shape") return `Shape: ${item.shape}`;
  if (item.type === "image") return item.effects?.length > 2 ? "Subject cutout" : "Image";
  return item.type;
}

export type { Project };
