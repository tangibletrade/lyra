import {
  resolveCaptionStyle,
  resolveEmphasis,
  type Project,
} from "@lyra/timeline";
import { timelineUtterances } from "./transcript-map.js";
import { brandKitForProject, brandCaptionStyle } from "../brand/apply.js";
import { referenceCaptionStyle } from "./reference.js";
import { getPersona } from "../personas/store.js";
import type { AssetMeta } from "../db/repo.js";

/**
 * Caption construction shared by the `addCaptions` MCP tool and the REST
 * `POST /:id/captions/plan` route the editor's Captions button calls.
 *
 * It lived inline in the MCP tool, which meant captions could only be produced
 * by asking Claude — the UI button had no way to do the same thing and could
 * only tell the user to go ask. Extracting it keeps one implementation (brand /
 * persona style precedence, per-speaker styles, chunking) behind both entry
 * points, so the button and the tool cannot drift apart.
 *
 * Returns ops rather than applying them: the MCP tool feeds them through
 * `mutate`, and the editor posts them to `/ops/batch` so captions land in the
 * normal undo history.
 */

export interface CaptionWord {
  text: string;
  start: number;
  end: number;
  emphasis?: boolean;
}

/** A vocally-stressed timeline instant, as ranked by `collectCuePoints`. */
export interface StressedCue {
  /** Timeline seconds. */
  t: number;
  /** PCM RMS at that instant — used to pick the loudest when a chunk has several. */
  rms: number;
}

export interface CaptionUtterance {
  words: CaptionWord[];
  speaker?: string;
}

export interface BuildCaptionOpsInput {
  projectId: string;
  project: Project;
  assets: AssetMeta[];
  /** Explicit utterances; when omitted they are read from timeline transcripts. */
  utterances?: CaptionUtterance[];
  style?: string | Record<string, unknown>;
  perSpeakerStyles?: Record<string, string | Record<string, unknown>>;
  trackId?: string;
  /** Pre-resolved transform (the MCP tool resolves this from its `anchor`). */
  transform?: unknown;
  /** Words per caption chunk (default 5). */
  maxWordsPerCaption?: number;
  /**
   * Which style source to use when no explicit `style` is passed.
   * "auto" (default) walks the precedence chain; "reference" forces the
   * reference video's palette even when a brand kit is attached — the kit
   * otherwise always wins, which hides the reference's effect entirely.
   */
  styleFrom?: "auto" | "reference" | "brand";
  /**
   * Only caption stretches that have no caption yet.
   *
   * Captioning is otherwise all-or-nothing: it rebuilds every utterance across
   * the whole timeline and emits an `addItem` for each, with no notion of what
   * already exists. Pressing the button twice therefore stacks a second full
   * set of captions on top of the first. That makes the common cases — a clip
   * added later, a clip extended, one whose transcription failed the first
   * time — impossible to service without redoing everything.
   */
  onlyGaps?: boolean;
  /**
   * Timeline instants (seconds) the speaker vocally stressed, loudest-first
   * ties broken by rms — typically `collectCuePoints(...).keywords` filtered
   * to `stressCutoff`, mapped to `{t, rms}`. When given, each caption chunk
   * gets at most one word's `emphasis: true` (the one containing, or nearest
   * within 0.15s to, the loudest stressed instant that falls in it) so the
   * highlighted word is the one actually hit rather than a text guess;
   * chunks with no stressed instant get no flags at all, so
   * `detectCaptionEmphasis` still applies to them via `resolveEmphasis`.
   */
  stressed?: StressedCue[];
}

/** Words within this of a stressed instant still count as containing it. */
const STRESS_SNAP_SECONDS = 0.15;

/**
 * Mark at most one word per chunk as vocally stressed. Exported as a pure
 * unit for testing independent of the transcript/style plumbing above.
 */
export function applyStressedEmphasis(
  chunk: CaptionWord[],
  stressed: StressedCue[],
): CaptionWord[] {
  if (stressed.length === 0) return chunk;
  let best: { index: number; rms: number } | undefined;
  for (const cue of stressed) {
    for (let i = 0; i < chunk.length; i++) {
      const w = chunk[i]!;
      const inWord = cue.t >= w.start && cue.t <= w.end;
      const near =
        !inWord &&
        (Math.abs(cue.t - w.start) <= STRESS_SNAP_SECONDS ||
          Math.abs(cue.t - w.end) <= STRESS_SNAP_SECONDS);
      if (!inWord && !near) continue;
      if (!best || cue.rms > best.rms) best = { index: i, rms: cue.rms };
    }
  }
  if (!best) return chunk;
  return chunk.map((w, i) => ({ ...w, emphasis: i === best!.index }));
}

export interface CaptionOpsResult {
  ops: Array<{ op: string; args: Record<string, unknown> }>;
  count: number;
  speakers: string[];
  /** True when the words came from timeline transcripts rather than the caller. */
  fromTranscripts: boolean;
  /**
   * Where the caption look came from: "explicit", "brand", "reference:<file>",
   * "persona" or "default". Surfaced to the UI so the user can see *that* the
   * reference is driving the style rather than having to guess.
   */
  styleSource: string;
  /**
   * Placed media that produced no captions because its asset has no
   * transcript. These were silently dropped before, so a run over 36 clips
   * where 30 lacked transcripts reported plain success and the user was left
   * to notice the holes themselves.
   */
  skippedNoTranscript: Array<{ assetId: string; filename: string }>;
  /** Words dropped because that stretch already had a caption (`onlyGaps`). */
  skippedAlreadyCaptioned: number;
  /**
   * Count of words across the produced captions that will actually render
   * emphasised: `resolveEmphasis` (packages/timeline) — the engine's own
   * vocal-stress flags where `stressed` produced any, else
   * `detectCaptionEmphasis`'s pure text-based scoring. Surfaced so the UI can
   * report "N key moments found" without the caller re-deriving it from
   * every item's words.
   */
  emphasisHighlights: number;
}

/** Thrown with a stable `code` so both entry points can map it to their own error shape. */
export class CaptionBuildError extends Error {
  constructor(
    readonly code: "NO_UTTERANCES" | "NO_CAPTIONS",
    message: string,
  ) {
    super(message);
    this.name = "CaptionBuildError";
  }
}

export async function buildCaptionOps(
  input: BuildCaptionOpsInput,
): Promise<CaptionOpsResult> {
  const {
    projectId,
    project,
    assets,
    utterances,
    style,
    perSpeakerStyles,
    trackId,
    transform,
    onlyGaps,
    stressed,
  } = input;
  const chunkSize = input.maxWordsPerCaption ?? 5;

  // Source utterances: explicit, or built from timeline transcripts.
  const explicit = !!(utterances && utterances.length > 0);
  let groups: CaptionUtterance[];
  if (explicit) {
    groups = utterances!.map((u) => ({ words: u.words, speaker: u.speaker }));
  } else {
    const utts = timelineUtterances(project, assets);
    if (utts.length === 0) {
      throw new CaptionBuildError(
        "NO_UTTERANCES",
        "No utterances provided and no timeline media has a transcript yet. Upload/place a video or audio clip and wait for analysis, or pass utterances explicitly.",
      );
    }
    groups = utts.map((u) => ({
      words: u.words.map((w) => ({
        text: w.text.trim(),
        start: w.start,
        end: w.end,
      })),
      speaker: u.speaker,
    }));
  }

  // Resolve the base style once. Precedence when no explicit style is given:
  //   1. Reference video palette — while captions are being built the user is
  //      matching the reference; brand comes later as its own pass
  //      (ai/brand-apply-ops.ts), so the kit must NOT pre-empt it here. A kit
  //      winning at this point would style captions for a web page (its
  //      "background" is #ffffff) over footage the reference says is dark.
  //   2. M1 brand kit (attached directly or via persona) — used when there is
  //      no reference to match.
  //   3. Wave 17 persona caption template ("mode" steers the look).
  // `styleFrom: "brand"` forces step 2 for callers that want it.
  let effectiveStyle = style;
  let styleSource = style === undefined ? "default" : "explicit";
  const styleFrom = input.styleFrom ?? "auto";

  if (effectiveStyle === undefined) {
    const reference = assets.find((a) => a.isReference && a.palette);
    const refStyle =
      styleFrom === "brand" || !reference
        ? null
        : referenceCaptionStyle(
            reference,
            (project as { height?: number }).height,
          );
    if (refStyle) {
      effectiveStyle = refStyle as unknown as Record<string, unknown>;
      styleSource = `reference:${reference!.filename}`;
    } else {
      const kit = await brandKitForProject(projectId).catch(() => null);
      if (kit) {
        effectiveStyle = brandCaptionStyle(kit) as unknown as Record<string, unknown>;
        styleSource = "brand";
      } else {
        const personaId = (project as { personaId?: string }).personaId;
        if (personaId) {
          const persona = await getPersona(personaId);
          if (persona?.captionTemplate) {
            effectiveStyle = persona.captionTemplate;
            styleSource = "persona";
          }
        }
      }
    }
  }
  const baseStyle = resolveCaptionStyle(effectiveStyle);
  const speakerStyleCache = new Map<
    string,
    ReturnType<typeof resolveCaptionStyle>
  >();
  const styleForSpeaker = (speaker?: string) => {
    if (speaker && perSpeakerStyles && speaker in perSpeakerStyles) {
      if (!speakerStyleCache.has(speaker)) {
        speakerStyleCache.set(
          speaker,
          resolveCaptionStyle(perSpeakerStyles[speaker]),
        );
      }
      return speakerStyleCache.get(speaker);
    }
    return baseStyle;
  };

  /*
   * Which placed media produced nothing, and why. `timelineUtterances` simply
   * skips items whose asset has no transcript, so this is the only place the
   * omission can be observed and reported.
   */
  const skippedNoTranscript: Array<{ assetId: string; filename: string }> = [];
  if (!explicit) {
    const byId = new Map(assets.map((a) => [a.id, a]));
    const seen = new Set<string>();
    for (const track of project.tracks) {
      for (const item of track.items) {
        if (item.type !== "video" && item.type !== "audio") continue;
        const assetId = (item as { assetId?: string }).assetId;
        if (!assetId || seen.has(assetId)) continue;
        seen.add(assetId);
        const asset = byId.get(assetId);
        if (asset && asset.transcript == null) {
          skippedNoTranscript.push({ assetId, filename: asset.filename });
        }
      }
    }
  }

  /*
   * Gap mode: drop words that already sit under a caption. Matching on the
   * word's midpoint rather than its span keeps a word that merely grazes an
   * existing caption's edge from being discarded, which would silently punch
   * holes in the new captions at every boundary.
   */
  let skippedAlreadyCaptioned = 0;
  if (onlyGaps) {
    const covered: Array<[number, number]> = [];
    for (const track of project.tracks) {
      for (const item of track.items) {
        if (item.type === "caption") covered.push([item.start, item.end]);
      }
    }
    if (covered.length > 0) {
      covered.sort((a, b) => a[0] - b[0]);
      const isCovered = (t: number) =>
        covered.some(([s, e]) => t >= s - 1e-6 && t <= e + 1e-6);
      groups = groups
        .map((g) => {
          const kept = g.words.filter((w) => {
            const mid = (w.start + w.end) / 2;
            if (isCovered(mid)) {
              skippedAlreadyCaptioned++;
              return false;
            }
            return true;
          });
          return { ...g, words: kept };
        })
        .filter((g) => g.words.length > 0);
    }
  }

  // Chunk each utterance into <=chunkSize-word captions, styling by speaker.
  const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
  let count = 0;
  let emphasisHighlights = 0;
  const speakersSeen = new Set<string>();
  for (const group of groups) {
    const words = group.words;
    const resolvedStyle = styleForSpeaker(group.speaker);
    if (group.speaker) speakersSeen.add(group.speaker);
    for (let i = 0; i < words.length; i += chunkSize) {
      let chunk = words.slice(i, i + chunkSize);
      if (chunk.length === 0) continue;
      const start = Math.min(...chunk.map((w) => w.start));
      const end = Math.max(...chunk.map((w) => w.end));
      if (!(end > start)) continue; // skip degenerate
      if (stressed && stressed.length > 0) {
        const inChunk = stressed.filter((c) => c.t >= start - STRESS_SNAP_SECONDS && c.t <= end + STRESS_SNAP_SECONDS);
        chunk = applyStressedEmphasis(chunk, inChunk);
      }
      const item: Record<string, unknown> = {
        type: "caption",
        start,
        end,
        words: chunk,
      };
      if (resolvedStyle) item.style = resolvedStyle;
      if (transform) item.transform = transform;
      if (group.speaker) item.speaker = group.speaker;
      ops.push({ op: "addItem", args: { item, trackId } });
      count++;
      emphasisHighlights += resolveEmphasis(chunk).filter(Boolean).length;
    }
  }
  if (ops.length === 0) {
    // In gap mode an empty result is the ordinary "already fully captioned"
    // outcome, so say that rather than reporting an empty word set — the
    // caller surfaces this message directly and the generic wording reads as
    // a failure when nothing is actually wrong.
    if (onlyGaps && skippedAlreadyCaptioned > 0) {
      throw new CaptionBuildError(
        "NO_CAPTIONS",
        "No gaps to fill — every transcribed stretch already has captions.",
      );
    }
    throw new CaptionBuildError(
      "NO_CAPTIONS",
      skippedNoTranscript.length > 0
        ? `Nothing to caption: ${skippedNoTranscript.length} placed clip${skippedNoTranscript.length === 1 ? "" : "s"} have no transcript yet (${skippedNoTranscript
            .slice(0, 3)
            .map((s) => s.filename)
            .join(", ")}${skippedNoTranscript.length > 3 ? "…" : ""}). Re-run analysis on them first.`
        : "Nothing to caption (empty word set).",
    );
  }

  return {
    ops,
    count,
    speakers: [...speakersSeen],
    fromTranscripts: !explicit,
    styleSource,
    skippedNoTranscript,
    skippedAlreadyCaptioned,
    emphasisHighlights,
  };
}
