import { resolve } from "node:path";
import { findItem, type Project } from "@lyra/timeline";
import { MEDIA_DIR } from "../paths.js";
import { decodeAudio22k } from "../ai/beats.js";
import { timelineWords } from "../ai/transcript-map.js";
import { extractFrame } from "../services/thumbnails.js";
import { prepareAddSfx } from "./sfx.js";
import type { AssetMeta } from "../db/repo.js";

/**
 * Wave 17 — meme edit "moves": compound, ops-level actions that produce a
 * viral-edit gesture out of the primitive timeline ops. Each builder returns a
 * list of `{op, args}` specs (applied by the caller through `applyOps`, so the
 * WS broadcast + version bump happen once) plus a human summary. Nothing here
 * mutates the DB directly — the moves that need side effects (SFX ingest, frame
 * extraction) do them and return the resulting op specs.
 *
 *   crashZoom     scale keyframes 1 → 1.18 → 1 over ~200ms (+ optional boom SFX)
 *   freezeScratch extract the frame at atSeconds → freeze image insert + scratch
 *   impactCaption bold-center title-card motion graphic w/ 700ms pop-in
 *   shake         deterministic x/y jitter keyframes over a window
 *   emphasisZooms auto crash-zooms at the loudest transcript words (PCM RMS)
 */

export interface OpSpecLite {
  op: string;
  args: unknown;
}

export interface MoveResult {
  ops: OpSpecLite[];
  summary: string;
  /** Extra structured info for the tool/REST response. */
  detail?: Record<string, unknown>;
}

/* -------------------------------- helpers --------------------------------- */

function requireItem(project: Project, itemId: string) {
  const found = findItem(project, itemId);
  if (!found) throw new Error(`ITEM_NOT_FOUND: ${itemId}`);
  return found.item;
}

/** Clamp an item-local time into [0, duration]. */
function clampLocal(t: number, duration: number): number {
  return Math.max(0, Math.min(t, duration));
}

function originalPathFor(asset: AssetMeta): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

/* -------------------------------- crashZoom ------------------------------- */

export interface CrashZoomArgs {
  itemId: string;
  atSeconds: number;
  /** 1..3 — scales the pop amount and whether a boom SFX is added. */
  intensity?: number;
  /** Explicitly force/skip the boom SFX (defaults by intensity). */
  boom?: boolean;
  projectId?: string;
}

/**
 * Punch the scale up and back on `itemId` centered at `atSeconds`. Writes three
 * transform.scale keyframes (base → peak → base) over ~200ms. Item-local times.
 */
export async function crashZoom(
  project: Project,
  args: CrashZoomArgs,
  ctx: { projectId: string },
): Promise<MoveResult> {
  const item = requireItem(project, args.itemId);
  if (!("transform" in item)) {
    throw new Error(`UNSUPPORTED_ITEM_TYPE: ${item.type} has no transform to zoom`);
  }
  const duration = item.end - item.start;
  const intensity = Math.max(1, Math.min(3, Math.round(args.intensity ?? 2)));
  // Base scale respected so repeated zooms compose off the current value.
  const baseScale = item.transform.scale ?? 1;
  const pop = baseScale * (1 + 0.09 * intensity); // 1.09 / 1.18 / 1.27

  const center = clampLocal(args.atSeconds - item.start, duration);
  const half = 0.1; // 200ms total
  const startT = clampLocal(center - half, duration);
  const peakT = clampLocal(center, duration);
  const endT = clampLocal(center + half, duration);

  const keyframes = [
    { time: startT, value: baseScale, easing: "easeOut" as const },
    { time: peakT, value: pop, easing: "easeInOut" as const },
    { time: endT, value: baseScale, easing: "easeIn" as const },
  ].filter((k, i, arr) => i === 0 || k.time > arr[i - 1]!.time); // strictly increasing

  const ops: OpSpecLite[] = [
    {
      op: "writeKeyframes",
      args: { itemId: args.itemId, keyframes: keyframes.map((k) => ({ property: "transform.scale", ...k })), mode: "merge" },
    },
  ];

  // Optional boom SFX at the impact for intensity >= 2 (or when forced).
  const wantBoom = args.boom ?? intensity >= 2;
  let sfxAdded = false;
  if (wantBoom) {
    try {
      const sfx = await prepareAddSfx(ctx.projectId, "boom", args.atSeconds, 0.9);
      ops.push(sfx.op);
      sfxAdded = true;
    } catch {
      // No boom SFX in the library — the zoom still lands.
    }
  }

  return {
    ops,
    summary: `Crash zoom on ${args.itemId} at ${args.atSeconds.toFixed(2)}s (intensity ${intensity}, scale→${pop.toFixed(2)})${sfxAdded ? " + boom" : ""}.`,
    detail: { itemId: args.itemId, peakScale: pop, intensity, boom: sfxAdded },
  };
}

/* ------------------------------ freezeScratch ----------------------------- */

export interface FreezeScratchArgs {
  itemId: string;
  atSeconds: number;
  /** Freeze length in seconds (default 0.6). */
  holdSeconds?: number;
  projectId?: string;
}

/**
 * Freeze-frame reaction: grab the frame of `itemId` at `atSeconds` as a full-res
 * image, insert it as a held image over the timeline, and drop a record-scratch
 * SFX at the freeze. Returns the ops that place the freeze image + scratch. The
 * frame extraction runs here (ffmpeg) since it produces a new asset.
 */
export async function freezeScratch(
  project: Project,
  args: FreezeScratchArgs,
  ctx: { projectId: string },
): Promise<MoveResult> {
  const item = requireItem(project, args.itemId);
  if (item.type !== "video") {
    throw new Error(
      `UNSUPPORTED_ITEM_TYPE: freezeScratch needs a video item (got ${item.type}).`,
    );
  }
  const assetId = (item as { assetId: string }).assetId;
  // Source time inside the asset at the freeze point (respect trim + speed).
  const speed =
    "timeRemap" in item && (item as { timeRemap?: { speed: number } }).timeRemap
      ? (item as { timeRemap: { speed: number } }).timeRemap.speed
      : 1;
  const local = Math.max(0, args.atSeconds - item.start);
  const sourceT = (item as { trimStart: number }).trimStart + local * speed;

  const frameAsset = await extractFrame(ctx.projectId, assetId, sourceT);

  const hold = Math.max(0.15, args.holdSeconds ?? 0.6);
  const start = Math.max(0, args.atSeconds);
  const imageItem: Record<string, unknown> = {
    type: "image",
    assetId: frameAsset.id,
    start,
    end: start + hold,
  };
  const ops: OpSpecLite[] = [{ op: "addItem", args: { item: imageItem } }];

  let sfxAdded = false;
  try {
    const sfx = await prepareAddSfx(ctx.projectId, "scratch", args.atSeconds, 0.9);
    ops.push(sfx.op);
    sfxAdded = true;
  } catch {
    // No scratch SFX — the freeze still holds.
  }

  return {
    ops,
    summary: `Freeze-frame on ${args.itemId} at ${args.atSeconds.toFixed(2)}s for ${hold}s${sfxAdded ? " + record scratch" : ""}.`,
    detail: { frameAssetId: frameAsset.id, holdSeconds: hold, scratch: sfxAdded },
  };
}

/* ------------------------------ impactCaption ----------------------------- */

export interface ImpactCaptionArgs {
  text: string;
  atSeconds: number;
  /** Card length (default 1.2s). */
  durationSeconds?: number;
  /** Accent color for the card (persona style can override). */
  accentColor?: string;
  projectId?: string;
}

/**
 * A bold, center-screen title card that pops in (~700ms) at `atSeconds`. Built
 * on the `boldStatement` MG preset (the "impact" text preset) with a scale
 * pop-in keyframe so it slams onto the canvas. Respects a persona accent color.
 */
export function impactCaption(
  project: Project,
  args: ImpactCaptionArgs,
): MoveResult {
  const start = Math.max(0, args.atSeconds);
  const dur = Math.max(0.7, args.durationSeconds ?? 1.2);
  const end = start + dur;

  const props: Record<string, unknown> = {
    preset: "boldStatement",
    title: args.text,
  };
  if (args.accentColor) props.accentColor = args.accentColor;

  // Pop-in over ~700ms + a fast opacity fade. Keyframes are embedded directly on
  // the item (item-local times) so the whole card is one self-contained addItem.
  const keyframes = [
    { property: "transform.scale", time: 0, value: 0.6, easing: "easeOut" },
    { property: "transform.scale", time: 0.7, value: 1, easing: [0.2, 1.4, 0.4, 1] },
    { property: "transform.opacity", time: 0, value: 0, easing: "easeOut" },
    { property: "transform.opacity", time: 0.2, value: 1, easing: "linear" },
  ];

  const item: Record<string, unknown> = {
    type: "motionGraphic",
    code: "",
    props,
    start,
    end,
    transform: { scale: 1 },
    keyframes,
  };

  return {
    ops: [{ op: "addItem", args: { item } }],
    summary: `Impact caption "${args.text}" at ${start.toFixed(2)}s (${dur}s pop-in).`,
    detail: { text: args.text, start, end },
  };
}

/* --------------------------------- shake ---------------------------------- */

export interface ShakeArgs {
  itemId: string;
  atSeconds: number;
  /** Shake window length (default 0.4s). */
  duration?: number;
  /** Max jitter in px (default 18). */
  amplitude?: number;
  projectId?: string;
}

/**
 * Deterministic camera-shake: x/y jitter keyframes over a short window centered
 * at `atSeconds`. Uses a fixed pseudo-random sequence so the same call always
 * produces the same shake (reproducible edits / tests).
 */
export function shake(project: Project, args: ShakeArgs): MoveResult {
  const item = requireItem(project, args.itemId);
  if (!("transform" in item)) {
    throw new Error(`UNSUPPORTED_ITEM_TYPE: ${item.type} has no transform to shake`);
  }
  const itemDur = item.end - item.start;
  const win = Math.max(0.15, args.duration ?? 0.4);
  const amp = Math.max(2, args.amplitude ?? 18);

  const center = clampLocal(args.atSeconds - item.start, itemDur);
  let startT = clampLocal(center - win / 2, itemDur);
  let endT = clampLocal(center + win / 2, itemDur);
  if (endT <= startT) endT = clampLocal(startT + 0.15, itemDur);

  // Deterministic jitter: a small LCG seeded on the itemId + atSeconds.
  let seed =
    (hashString(args.itemId) ^ Math.round(args.atSeconds * 1000)) >>> 0;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  const steps = 8;
  const xKfs: Array<{ property: string; time: number; value: number; easing: string }> = [];
  const yKfs: Array<{ property: string; time: number; value: number; easing: string }> = [];
  for (let i = 0; i <= steps; i++) {
    const t = startT + ((endT - startT) * i) / steps;
    // Decay so the shake settles back to 0 by the end.
    const decay = 1 - i / steps;
    const isEdge = i === 0 || i === steps;
    const jx = isEdge ? 0 : (rand() * 2 - 1) * amp * decay;
    const jy = isEdge ? 0 : (rand() * 2 - 1) * amp * decay;
    xKfs.push({ property: "transform.x", time: t, value: Math.round(jx), easing: "linear" });
    yKfs.push({ property: "transform.y", time: t, value: Math.round(jy), easing: "linear" });
  }

  return {
    ops: [
      { op: "writeKeyframes", args: { itemId: args.itemId, keyframes: xKfs, mode: "merge" } },
      { op: "writeKeyframes", args: { itemId: args.itemId, keyframes: yKfs, mode: "merge" } },
    ],
    summary: `Shake on ${args.itemId} at ${args.atSeconds.toFixed(2)}s (${win}s, ±${amp}px).`,
    detail: { window: [startT, endT], amplitude: amp, keyframes: steps + 1 },
  };
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* ------------------------------ emphasisZooms ----------------------------- */

export interface EmphasisZoomsArgs {
  itemId: string;
  /** Cap on how many zooms to place (also capped by memeIntensity). */
  maxZooms?: number;
  /** Persona meme intensity 0..3 — caps the density. */
  memeIntensity?: number;
  projectId?: string;
}

export interface EmphasisZoomPlan {
  ops: OpSpecLite[];
  summary: string;
  words: Array<{ text: string; atSeconds: number; rms: number }>;
}

/**
 * Auto crash-zoom at the loudest transcript words on `itemId`. Loudness is the
 * PCM RMS of the item's backing audio at each word's time window. Picks the top
 * words (by RMS), capped by `memeIntensity` (0 → none, 1→2, 2→4, 3→6) and
 * `maxZooms`, and emits a `crashZoom`-shaped keyframe batch at each. This is
 * the deterministic planning half; the caller applies the ops.
 */
export async function planEmphasisZooms(
  project: Project,
  assets: AssetMeta[],
  args: EmphasisZoomsArgs,
): Promise<EmphasisZoomPlan> {
  const item = requireItem(project, args.itemId);
  if (item.type !== "video") {
    throw new Error(
      `UNSUPPORTED_ITEM_TYPE: emphasisZooms needs a video item (got ${item.type}).`,
    );
  }
  const intensity = Math.max(0, Math.min(3, Math.round(args.memeIntensity ?? 2)));
  const capByIntensity = [0, 2, 4, 6][intensity] ?? 4;
  const cap = Math.min(capByIntensity, Math.max(1, args.maxZooms ?? capByIntensity));
  if (intensity === 0 || cap === 0) {
    return { ops: [], summary: "emphasisZooms: memeIntensity 0 — no zooms.", words: [] };
  }

  // Words for this item, on the timeline clock.
  const words = timelineWords(project, assets, {}).filter(
    (w) => w.itemId === args.itemId,
  );
  if (words.length === 0) {
    return {
      ops: [],
      summary: "emphasisZooms: no transcript words on this item.",
      words: [],
    };
  }

  // Decode the backing asset's audio once for RMS analysis.
  const asset = assets.find((a) => a.id === (item as { assetId: string }).assetId);
  const input = asset ? originalPathFor(asset) : null;
  let pcm: Float32Array | null = null;
  if (input) {
    try {
      pcm = await decodeAudio22k(input);
    } catch {
      pcm = null;
    }
  }
  const SR = 22050;
  const trimStart = (item as { trimStart: number }).trimStart;
  const speed =
    "timeRemap" in item && (item as { timeRemap?: { speed: number } }).timeRemap
      ? (item as { timeRemap: { speed: number } }).timeRemap.speed
      : 1;

  const rmsAt = (timelineStart: number, timelineEnd: number): number => {
    if (!pcm) return 0;
    // Map timeline time back to source seconds → PCM sample index.
    const srcStart = trimStart + (timelineStart - item.start) * speed;
    const srcEnd = trimStart + (timelineEnd - item.start) * speed;
    const i0 = Math.max(0, Math.floor(srcStart * SR));
    const i1 = Math.min(pcm.length, Math.ceil(srcEnd * SR));
    if (i1 <= i0) return 0;
    let sum = 0;
    for (let i = i0; i < i1; i++) sum += pcm[i]! * pcm[i]!;
    return Math.sqrt(sum / (i1 - i0));
  };

  const scored = words
    .map((w) => ({ text: w.text, atSeconds: (w.start + w.end) / 2, start: w.start, end: w.end, rms: rmsAt(w.start, w.end) }))
    .filter((w) => w.text.trim().length >= 3); // skip tiny filler words

  // If we have loudness, pick the loudest; otherwise fall back to evenly spaced.
  let picks: typeof scored;
  if (pcm) {
    picks = [...scored].sort((a, b) => b.rms - a.rms).slice(0, cap);
  } else {
    const stride = Math.max(1, Math.floor(scored.length / cap));
    picks = scored.filter((_, i) => i % stride === 0).slice(0, cap);
  }
  // De-dup zooms that are too close together (< 0.5s apart).
  picks.sort((a, b) => a.atSeconds - b.atSeconds);
  const spaced: typeof picks = [];
  for (const p of picks) {
    if (!spaced.length || p.atSeconds - spaced[spaced.length - 1]!.atSeconds > 0.5) {
      spaced.push(p);
    }
  }

  const itemDur = item.end - item.start;
  const ops: OpSpecLite[] = [];
  for (const p of spaced) {
    const center = clampLocal(p.atSeconds - item.start, itemDur);
    const half = 0.1;
    const kfs = [
      { property: "transform.scale", time: clampLocal(center - half, itemDur), value: 1, easing: "easeOut" as const },
      { property: "transform.scale", time: center, value: 1.15, easing: "easeInOut" as const },
      { property: "transform.scale", time: clampLocal(center + half, itemDur), value: 1, easing: "easeIn" as const },
    ].filter((k, i, arr) => i === 0 || k.time > arr[i - 1]!.time);
    ops.push({ op: "writeKeyframes", args: { itemId: args.itemId, keyframes: kfs, mode: "merge" } });
  }

  return {
    ops,
    summary: `Placed ${spaced.length} emphasis zoom(s) on ${args.itemId}${pcm ? " at the loudest words" : " (evenly spaced — no audio)"}, capped by meme intensity ${intensity}.`,
    words: spaced.map((p) => ({ text: p.text, atSeconds: p.atSeconds, rms: Math.round(p.rms * 1000) / 1000 })),
  };
}
