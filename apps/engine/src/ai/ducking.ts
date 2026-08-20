import type { Project } from "@lyra/timeline";
import { listAssets, type AssetMeta } from "../db/repo.js";
import { loadProject } from "../mcp/helpers.js";
import { applyOps, type OpSpec, type MutationSource } from "../services/apply-ops.js";
import { createCheckpoint } from "../services/checkpoints.js";
import { timelineWords } from "./transcript-map.js";

/**
 * Auto-ducking (Wave 15-P1): lower music/other-audio under speech.
 *
 * Pipeline:
 *   1. Collect SPEECH SPANS from transcript word times of every video/audio item
 *      that has a transcript (via transcript-map.timelineWords), mapped to
 *      timeline time. Each word becomes a span; spans are padded by ±`padding`
 *      (default 250ms) and merged when they touch/overlap.
 *   2. Pick TARGET items to duck: audio items (music/VO beds) by default, minus
 *      any item that is itself a source of speech (so we never duck the voice).
 *      Callers may pass explicit `targetItemIds`.
 *   3. For each target item that OVERLAPS any speech span, write `volume`
 *      keyframes that dip the item to `duckTo` (default 0.22) during speech with
 *      80ms ramps in/out, and restore to the item's base volume in gaps longer
 *      than `restoreGap` (default 600ms). Short gaps stay ducked (no pumping).
 *
 * Keyframes are item-LOCAL seconds (0 = item.start), matching writeKeyframes
 * and the composition's interpolateKeyframes(volume). The volume keyframes are
 * read by AudioItemView/VideoItemView per frame, so ducking is baked into the
 * exported audio, not just the preview.
 *
 * Op-level: ONE batched writeKeyframes (mode "replace") per ducked item, applied
 * through the shared applyOps service (so REST and MCP are byte-identical and
 * the editor updates live). Non-destructive: a "Before auto-ducking" checkpoint
 * is created first.
 */

/* ------------------------------- parameters ------------------------------- */

/** Default duck target volume (fraction of base). */
const DEFAULT_DUCK_TO = 0.22;
/** Default speech-span padding (seconds) applied on each side before merging. */
const DEFAULT_PADDING = 0.25;
/** Ramp time (seconds) for the volume transition into/out of a duck. */
const RAMP = 0.08;
/** Restore only across gaps longer than this (seconds); shorter gaps stay low. */
const DEFAULT_RESTORE_GAP = 0.6;

export interface DuckSpan {
  /** Timeline-time seconds. */
  start: number;
  end: number;
}

export interface DuckedItemResult {
  itemId: string;
  trackId: string;
  assetId?: string;
  /** Base (pre-duck) volume the item restores to. */
  baseVolume: number;
  /** Number of volume keyframes written. */
  keyframeCount: number;
  /** Number of speech spans that overlapped this item. */
  duckedSpans: number;
}

export interface DuckResult {
  version: number;
  checkpointId: string | null;
  duckTo: number;
  padding: number;
  /** Merged speech spans (timeline time). */
  speechSpans: DuckSpan[];
  results: DuckedItemResult[];
  skipped: Array<{ itemId: string; reason: string }>;
}

/* --------------------------------- helpers -------------------------------- */

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Merge raw spans (sorted or not) that touch/overlap into disjoint spans.
 * Adjacent spans within `bridge` seconds are also merged (so speech with tiny
 * gaps stays a single ducked region rather than pumping).
 */
export function mergeSpans(spans: DuckSpan[], bridge = 0): DuckSpan[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: DuckSpan[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = out[out.length - 1]!;
    if (cur.start <= last.end + bridge) {
      last.end = Math.max(last.end, cur.end);
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

/**
 * Build the merged speech spans for a project from every transcript-bearing
 * media item's word times, padded by `padding` and merged (bridging gaps up to
 * `restoreGap` so the ducked region isn't chopped by inter-word silence).
 */
export function speechSpansFor(
  project: Project,
  assets: Parameters<typeof timelineWords>[1],
  padding: number,
  restoreGap: number,
): DuckSpan[] {
  const words = timelineWords(project, assets);
  const raw: DuckSpan[] = words.map((w) => ({
    start: Math.max(0, w.start - padding),
    end: w.end + padding,
  }));
  // Bridge gaps up to restoreGap: short silences between words stay ducked.
  return mergeSpans(raw, restoreGap);
}

/** Item ids that are themselves a source of speech (never duck the voice). */
function speechSourceItemIds(
  project: Project,
  assets: Parameters<typeof timelineWords>[1],
): Set<string> {
  const words = timelineWords(project, assets);
  return new Set(words.map((w) => w.itemId));
}

interface DuckableItem {
  id: string;
  trackId: string;
  type: string;
  start: number;
  end: number;
  volume?: number;
  assetId?: string;
}

/** All audio/video items across the timeline. */
function audibleItems(project: Project): DuckableItem[] {
  const out: DuckableItem[] = [];
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (i.type === "audio" || i.type === "video") {
        out.push(i as unknown as DuckableItem);
      }
    }
  }
  return out;
}

/**
 * Compute the item-local `volume` keyframes that duck `item` under the given
 * (timeline-time) speech spans. Returns null when no span overlaps the item.
 *
 * The envelope is a step function with 80ms linear ramps at each edge, clamped
 * to the item's [0, duration] window:
 *   - base volume outside speech,
 *   - `base * duckTo` inside speech.
 * Only spans clipped to the item are considered; short gaps between clipped
 * spans (< restoreGap) are already merged upstream so the item stays ducked.
 */
export function computeDuckKeyframes(
  item: DuckableItem,
  spans: DuckSpan[],
  base: number,
  duckTo: number,
): { keyframes: Array<{ property: "volume"; time: number; value: number; easing: "linear" }>; overlaps: number } | null {
  const dur = item.end - item.start;
  const low = round(base * duckTo);
  const hi = round(base);

  // Clip spans to the item window, in item-local seconds.
  const local: DuckSpan[] = [];
  for (const s of spans) {
    const start = Math.max(item.start, s.start);
    const end = Math.min(item.end, s.end);
    if (end - start > 1e-4) {
      local.push({ start: round(start - item.start), end: round(end - item.start) });
    }
  }
  if (local.length === 0) return null;
  const merged = mergeSpans(local, 0);

  // Build keyframes. Guard the item's endpoints so the level is defined there.
  const kfs: Array<{ property: "volume"; time: number; value: number; easing: "linear" }> = [];
  const push = (time: number, value: number) => {
    const t = Math.min(dur, Math.max(0, round(time)));
    kfs.push({ property: "volume", time: t, value, easing: "linear" });
  };

  // Start at base unless a span begins at t=0.
  if (merged[0]!.start > 0) push(0, hi);

  for (let i = 0; i < merged.length; i++) {
    const s = merged[i]!;
    // Ramp DOWN into the duck (unless the span starts at the very head).
    if (s.start > 0) {
      push(Math.max(0, s.start - RAMP), hi);
    }
    push(s.start, low);
    // Hold low until the span end, then ramp UP (unless it ends at the tail).
    push(s.end, low);
    if (s.end < dur) {
      push(Math.min(dur, s.end + RAMP), hi);
    }
  }

  // Ensure the tail is defined at base if the last span ends before the item.
  const lastSpan = merged[merged.length - 1]!;
  if (lastSpan.end < dur) push(dur, hi);

  // De-dup identical consecutive (time,value) points and sort.
  kfs.sort((a, b) => a.time - b.time);
  const dedup: typeof kfs = [];
  for (const k of kfs) {
    const prev = dedup[dedup.length - 1];
    if (prev && Math.abs(prev.time - k.time) < 1e-6 && prev.value === k.value) continue;
    // If two keyframes share a time with different values (a hard step at the
    // window edge), keep the later — writeKeyframes tolerates duplicates but a
    // clean step reads better. Overwrite the value in place.
    if (prev && Math.abs(prev.time - k.time) < 1e-6) {
      prev.value = k.value;
      continue;
    }
    dedup.push(k);
  }

  return { keyframes: dedup, overlaps: merged.length };
}

/* ------------------------------ orchestration ----------------------------- */

export interface DuckPlan {
  ops: OpSpec[];
  duckTo: number;
  padding: number;
  speechSpans: DuckSpan[];
  results: DuckedItemResult[];
  skipped: Array<{ itemId: string; reason: string }>;
}

/**
 * Pure planner: work out the ducking ops for an in-memory project without
 * touching the database. `duckProject` below is this plus a checkpoint and one
 * applyOps; the auto-edit pipeline (routes/draft.ts) folds these ops into its
 * own single-undo batch instead, which is why the planning half has to be
 * callable on a doc that hasn't been saved yet.
 *
 * `targetItemIds` limits which items get ducked; by default every audio item
 * that is NOT itself a speech source and overlaps a speech span is ducked.
 * `excludeItemIds` subtracts from whichever set that produces — the sound
 * design layer passes its own SFX item ids so the clicks and dings it just
 * placed are never ducked under the voice they are meant to punctuate.
 */
export function planDuckOps(
  project: Project,
  assets: AssetMeta[],
  params: {
    targetItemIds?: string[];
    excludeItemIds?: string[];
    duckTo?: number;
    padding?: number;
    restoreGap?: number;
  } = {},
): DuckPlan {
  const duckTo = clamp01(params.duckTo ?? DEFAULT_DUCK_TO);
  const padding = Math.max(0, params.padding ?? DEFAULT_PADDING);
  const restoreGap = Math.max(0, params.restoreGap ?? DEFAULT_RESTORE_GAP);

  const speechSpans = speechSpansFor(project, assets, padding, restoreGap);
  const speechSources = speechSourceItemIds(project, assets);

  const wantIds =
    params.targetItemIds && params.targetItemIds.length
      ? new Set(params.targetItemIds)
      : null;
  const excludeIds =
    params.excludeItemIds && params.excludeItemIds.length
      ? new Set(params.excludeItemIds)
      : null;

  const skipped: Array<{ itemId: string; reason: string }> = [];
  const results: DuckedItemResult[] = [];
  const ops: OpSpec[] = [];

  if (speechSpans.length === 0) {
    return {
      ops: [],
      duckTo,
      padding,
      speechSpans: [],
      results: [],
      skipped: [{ itemId: "*", reason: "no speech spans found (no transcripts?)" }],
    };
  }

  for (const item of audibleItems(project)) {
    if (excludeIds?.has(item.id)) {
      skipped.push({ itemId: item.id, reason: "explicitly excluded" });
      continue;
    }
    if (wantIds) {
      if (!wantIds.has(item.id)) continue;
    } else {
      // Default policy: duck AUDIO items only (music/VO beds), never the item
      // that is the speech source.
      if (item.type !== "audio") continue;
    }
    if (speechSources.has(item.id) && !wantIds) {
      skipped.push({ itemId: item.id, reason: "item is a speech source" });
      continue;
    }

    const base = item.volume ?? 1;
    const plan = computeDuckKeyframes(item, speechSpans, base, duckTo);
    if (!plan) {
      skipped.push({ itemId: item.id, reason: "no speech overlaps this item" });
      continue;
    }

    ops.push({
      op: "writeKeyframes",
      args: { itemId: item.id, keyframes: plan.keyframes, mode: "replace" },
    });
    results.push({
      itemId: item.id,
      trackId: item.trackId,
      assetId: item.assetId,
      baseVolume: base,
      keyframeCount: plan.keyframes.length,
      duckedSpans: plan.overlaps,
    });
  }

  return { ops, duckTo, padding, speechSpans, results, skipped };
}

/**
 * Duck music/audio under speech across a project: plan, checkpoint, apply.
 * Returns the ducking plan + the version after the ops land. Callers that need
 * the ops folded into a larger batch should use `planDuckOps` instead.
 */
export async function duckProject(
  projectId: string,
  params: {
    targetItemIds?: string[];
    excludeItemIds?: string[];
    duckTo?: number;
    padding?: number;
    restoreGap?: number;
    source?: MutationSource;
  } = {},
): Promise<DuckResult> {
  const project = await loadProject(projectId);
  const assets = await listAssets(projectId);

  const plan = planDuckOps(project, assets, params);

  if (plan.ops.length === 0) {
    return {
      version: project.version,
      checkpointId: null,
      duckTo: plan.duckTo,
      padding: plan.padding,
      speechSpans: plan.speechSpans,
      results: [],
      skipped: plan.skipped,
    };
  }

  const checkpoint = await createCheckpoint(projectId, "Before auto-ducking");

  const { version } = await applyOps(projectId, plan.ops, {
    source:
      params.source ??
      {
        kind: "ui",
        label: `auto-duck (${plan.ops.length} item${plan.ops.length === 1 ? "" : "s"})`,
      },
  });

  return {
    version,
    checkpointId: checkpoint?.id ?? null,
    duckTo: plan.duckTo,
    padding: plan.padding,
    speechSpans: plan.speechSpans,
    results: plan.results,
    skipped: plan.skipped,
  };
}


function clamp01(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_DUCK_TO;
  return Math.min(1, Math.max(0, n));
}
