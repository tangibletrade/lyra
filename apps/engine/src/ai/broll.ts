import type { Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { cosine } from "./pipelines.js";
import { embedQuery } from "./embeddings.js";
import { embedVisionText, visionFramesUsable } from "./vision.js";
import { timelineUtterances, type TimelineUtterance } from "./transcript-map.js";

/**
 * Wave 16-Q1 — AI b-roll suggestions.
 *
 * For a chosen VIDEO item's transcript utterances, suggest library assets to
 * overlay as b-roll. Each utterance is embedded two ways:
 *   - MiniLM  (cached per utterance text) → matched against library assets'
 *              per-utterance text embeddings (what those assets are ABOUT).
 *   - CLIP-text (cross-modal) → matched against library assets' per-frame CLIP
 *              image embeddings (what those assets LOOK like) + tag overlap.
 * The two signals (plus a lexical tag bonus) are blended into one score and the
 * top matches per utterance are returned as
 *   { utterance, timelineTime, assetId, frameT, score }.
 *
 * Candidate library = every OTHER asset in the project (image/video) that has
 * CLIP frames or tags — i.e. footage the user could drop in as b-roll. The
 * chosen item's own backing asset is excluded so a clip never suggests itself.
 *
 * Best-effort embeddings: if a model fails to load we degrade to the tag/lexical
 * signal, and if everything is empty we still return an empty (not error) list.
 */

export interface BrollSuggestion {
  assetId: string;
  filename: string;
  kind: string;
  /** Asset-time (seconds) of the best-matching frame in the candidate asset. */
  frameT: number;
  /** Blended match score (higher = better). */
  score: number;
  /** Which signal contributed most: "visual" | "text" | "tag". */
  via: "visual" | "text" | "tag";
  thumbUrl?: string;
}

export interface BrollUtteranceResult {
  itemId: string;
  assetId: string;
  /** Utterance text. */
  utterance: string;
  /** Timeline-time (seconds) where the utterance starts — the b-roll anchor. */
  timelineTime: number;
  /** Utterance end on the timeline (for default clip length). */
  timelineEnd: number;
  suggestions: BrollSuggestion[];
}

export interface SuggestBrollResult {
  itemId: string;
  results: BrollUtteranceResult[];
  /** True when at least one semantic embedding signal was available. */
  semantic: boolean;
}

/* Blend weights: visual (CLIP) leads, text supports, tags nudge. */
const W_VISUAL = 0.6;
const W_TEXT = 0.5;
const W_TAG = 0.25;
const SCORE_FLOOR = 0.16;

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Tokenize an utterance to content words for lexical tag overlap. */
function contentWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3),
  );
}

/** Lexical tag overlap: fraction of an asset's tags mentioned in the utterance. */
function tagOverlap(words: Set<string>, tags: string[] | undefined): number {
  if (!tags || tags.length === 0 || words.size === 0) return 0;
  let hits = 0;
  for (const t of tags) {
    const tl = t.toLowerCase();
    if (words.has(tl) || [...words].some((w) => tl.includes(w) || w.includes(tl))) {
      hits++;
    }
  }
  return hits / tags.length;
}

/**
 * Suggest b-roll for a video item's utterances.
 *
 * @param project     the timeline document (for placement mapping)
 * @param assets      all project assets (candidates + the chosen item's asset)
 * @param itemId      the video item whose utterances drive the suggestions
 * @param perUtterance max suggestions to return per utterance (default 4)
 */
export async function suggestBroll(
  project: Project,
  assets: AssetMeta[],
  itemId: string,
  perUtterance = 4,
): Promise<SuggestBrollResult> {
  // Resolve the chosen item + its utterances mapped to TIMELINE time.
  let sourceAssetId: string | undefined;
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (i.id === itemId) {
        sourceAssetId = (i as { assetId?: string }).assetId;
      }
    }
  }
  const utts: TimelineUtterance[] = timelineUtterances(project, assets).filter(
    (u) => u.itemId === itemId,
  );

  // Candidate library: other visual assets with CLIP frames or tags.
  const candidates = assets.filter(
    (a) =>
      a.id !== sourceAssetId &&
      (a.kind === "image" || a.kind === "video") &&
      // Frames only count if they are in the active model's space; an asset
      // with stale frames can still match on tags.
      (visionFramesUsable(a) || (a.tags && a.tags.length > 0)),
  );

  const results: BrollUtteranceResult[] = [];
  let semantic = false;

  for (const u of utts) {
    const words = contentWords(u.text);

    // Embed this utterance both ways (best-effort, independent failures).
    let textVec: number[] | null = null;
    let clipVec: number[] | null = null;
    try {
      textVec = await embedQuery(u.text);
      semantic = true;
    } catch {
      textVec = null;
    }
    try {
      clipVec = await embedVisionText(u.text);
      if (clipVec.length) semantic = true;
    } catch {
      clipVec = null;
    }

    const scored: BrollSuggestion[] = [];
    for (const a of candidates) {
      // Visual: best CLIP frame vs the CLIP-text utterance embedding.
      let visual = 0;
      let frameT = 0;
      if (clipVec && clipVec.length && visionFramesUsable(a)) {
        for (const f of a.clipFrames ?? []) {
          const sim = cosine(clipVec, f.embedding);
          if (sim > visual) {
            visual = sim;
            frameT = f.t;
          }
        }
      }
      // Text: best stored utterance-embedding vs the MiniLM utterance embedding.
      let text = 0;
      if (textVec && a.textEmbeddings?.length) {
        for (const te of a.textEmbeddings) {
          const sim = cosine(textVec, te.embedding);
          if (sim > text) text = sim;
        }
      }
      // Tag: lexical overlap between utterance words and asset tags.
      const tag = tagOverlap(words, a.tags);

      const score = W_VISUAL * visual + W_TEXT * text + W_TAG * tag;
      if (score < SCORE_FLOOR) continue;

      // Attribute the dominant signal for UI/debugging.
      const contribVisual = W_VISUAL * visual;
      const contribText = W_TEXT * text;
      const contribTag = W_TAG * tag;
      const via =
        contribVisual >= contribText && contribVisual >= contribTag
          ? "visual"
          : contribText >= contribTag
            ? "text"
            : "tag";

      scored.push({
        assetId: a.id,
        filename: a.filename,
        kind: a.kind,
        frameT: round(frameT),
        score: round(score),
        via,
        thumbUrl: a.thumbUrl,
      });
    }

    scored.sort((x, y) => y.score - x.score);
    results.push({
      itemId,
      assetId: sourceAssetId ?? "",
      utterance: u.text,
      timelineTime: round(u.start),
      timelineEnd: round(u.end),
      suggestions: scored.slice(0, perUtterance),
    });
  }

  return { itemId, results, semantic };
}
