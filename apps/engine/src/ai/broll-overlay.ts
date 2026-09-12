import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { StoryBeat } from "./story-draft.js";
import { suggestBroll, type SuggestBrollResult } from "./broll.js";
import { coverScale } from "./reference-draft.js";

/**
 * Lay short b-roll OVERLAYS from the user's other footage over talking body
 * beats — the drone shot over "let me show you the view", not just silent
 * clips spliced between beats (that is story-draft.ts's job).
 *
 * Runs after the story is placed (ai/story-draft.ts) and the beats are on the
 * timeline: for each talking BODY beat long enough to carry a cutaway, it asks
 * ai/broll.ts what in the OTHER footage matches what is being said, and — when
 * the match is good enough — adds a short clip on a dedicated overlay track,
 * time-anchored to the moment the words that prompted it are spoken.
 *
 * Deliberately conservative: hook and payoff are never covered (they carry the
 * open and the close), only one overlay per beat, overlays never touch the
 * first/last fraction of a beat (so the cut to/from the talking shot still
 * reads), and the total stays under a fraction of the picture so b-roll
 * punctuates rather than replaces the story.
 *
 * Pure aside from the `suggestBroll` call: returns ops, never applies them.
 */

/** Beats shorter than this have no room for a cutaway without swallowing the whole beat. */
const MIN_BEAT_FOR_OVERLAY = 3.0;
/** Keep clear of the cut in/out of the talking shot (seconds). */
const LEAD_IN = 0.6;
const TAIL_OUT = 0.4;
/** Longest overlay (seconds). */
const MAX_OVERLAY = 2.5;
/** Shortest overlay worth placing — below this it reads as a flash frame. */
const MIN_OVERLAY = 1.0;
/** A suggestion below this score is not a real match. */
const SCORE_FLOOR = 0.2;
/** Overlays may cover at most this fraction of the total picture. */
const MAX_COVERAGE_FRACTION = 0.3;

export interface BrollOverlay {
  /** The talking beat's placed item id that this overlay plays over. */
  beatItemId: string;
  assetId: string;
  filename: string;
  start: number;
  end: number;
  score: number;
  via: string;
}

export interface BrollOverlayPlan {
  ops: Array<{ op: string; args: Record<string, unknown> }>;
  overlays: BrollOverlay[];
  /** Total overlay seconds placed. */
  coveredSeconds: number;
}

export interface BrollOverlayInput {
  project: Project;
  assets: AssetMeta[];
  /** Beat → the item it became, in whatever order the place stage produced. */
  beatItems: Array<{ beat: StoryBeat; itemId: string }>;
  /** Overlay track id. Defaults to "t_broll". */
  trackId?: string;
}

type Suggester = (
  project: Project,
  assets: AssetMeta[],
  itemId: string,
  perUtterance?: number,
) => Promise<SuggestBrollResult>;

let suggesterStub: Suggester | null = null;
/** Inject a scripted suggester for tests (no models, no vector search). */
export function setBrollSuggesterStub(fn: Suggester | null): void {
  suggesterStub = fn;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

interface PlacedItem {
  id: string;
  trackId: string;
  type: string;
  assetId?: string;
  start: number;
  end: number;
}

function findItem(project: Project, itemId: string): PlacedItem | undefined {
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (i.id === itemId) return i as unknown as PlacedItem;
    }
  }
  return undefined;
}

export async function planBrollOverlay(input: BrollOverlayInput): Promise<BrollOverlayPlan> {
  const { project, assets, beatItems } = input;
  const trackId = input.trackId ?? "t_broll";
  const suggest = suggesterStub ?? suggestBroll;

  const ops: BrollOverlayPlan["ops"] = [];
  const overlays: BrollOverlay[] = [];

  // The picture this cut is made of — every beat that was actually placed,
  // hook/body/payoff alike — is what the 30% coverage cap is a fraction of.
  let pictureSeconds = 0;
  for (const { itemId } of beatItems) {
    const item = findItem(project, itemId);
    if (item) pictureSeconds += item.end - item.start;
  }
  const capSeconds = pictureSeconds * MAX_COVERAGE_FRACTION;

  // Candidate beats: talking BODY beats long enough to carry a cutaway,
  // walked in the order they play on the timeline.
  const candidates = beatItems
    .map((b) => ({ ...b, item: findItem(project, b.itemId) }))
    .filter(
      (b): b is (typeof beatItems)[number] & { item: PlacedItem } =>
        b.item != null &&
        b.beat.role === "body" &&
        !!b.beat.text &&
        b.beat.length >= MIN_BEAT_FOR_OVERLAY,
    )
    .sort((a, b) => a.item.start - b.item.start);

  let trackCreated = project.tracks.some((t) => t.id === trackId);
  let coveredSeconds = 0;

  for (const { beat, itemId, item } of candidates) {
    let result: SuggestBrollResult;
    try {
      result = await suggest(project, assets, itemId, 2);
    } catch {
      continue; // a single beat's suggestion failing must not take the rest down
    }

    // Best suggestion across every utterance in this beat, excluding the
    // beat's own source clip (b-roll of itself is not b-roll).
    let best: { utteranceTime: number; assetId: string; filename?: string; frameT: number; score: number; via: string } | null = null;
    for (const u of result.results) {
      for (const s of u.suggestions) {
        if (s.assetId === beat.assetId) continue;
        if (s.score < SCORE_FLOOR) continue;
        if (!best || s.score > best.score) {
          best = { utteranceTime: u.timelineTime, assetId: s.assetId, filename: s.filename, frameT: s.frameT, score: s.score, via: s.via };
        }
      }
    }
    if (!best) continue;

    const start = Math.max(item.start + LEAD_IN, best.utteranceTime);
    const length = Math.min(MAX_OVERLAY, item.end - TAIL_OUT - start);
    if (length < MIN_OVERLAY) continue;

    if (coveredSeconds + length > capSeconds) break; // cap reached — stop laying more

    const asset = assets.find((a) => a.id === best!.assetId);
    if (!asset) continue;

    const end = round(start + length);
    const roundedStart = round(start);

    if (!trackCreated) {
      // Insert AT the story track's own index: addTrack shifts every track at
      // or below that index down by one, so the story track ends up just
      // below us — lower index paints on top (ops.ts `addTrack`/`addItem`).
      const storyTrack = project.tracks.find((t) => t.items.some((i) => i.id === itemId));
      const belowIndex = storyTrack?.index ?? 1;
      ops.push({
        op: "addTrack",
        args: { kind: "video", index: belowIndex, id: trackId },
      });
      trackCreated = true;
    }

    const item2: Record<string, unknown> = {
      type: asset.kind === "image" ? "image" : "video",
      assetId: asset.id,
      start: roundedStart,
      end,
    };
    if (asset.kind !== "image") {
      const dur = asset.duration ?? length;
      let trimStart = Math.max(0, best.frameT - length / 2);
      if (trimStart + length > dur) trimStart = Math.max(0, dur - length);
      item2.trimStart = round(trimStart);
      item2.trimEnd = round(trimStart + length);
      item2.volume = 0;
    }
    const scale = coverScale(asset, project.width, project.height);
    if (scale != null && scale > 1.001) {
      item2.transform = { x: 0, y: 0, scale: round(scale), rotation: 0, opacity: 1 };
    }

    ops.push({ op: "addItem", args: { item: item2, trackId } });
    overlays.push({
      beatItemId: itemId,
      assetId: asset.id,
      filename: asset.filename,
      start: roundedStart,
      end,
      score: best.score,
      via: best.via,
    });
    coveredSeconds += length;
  }

  return { ops, overlays, coveredSeconds: round(coveredSeconds) };
}
