import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { runFfmpeg } from "../media/ffmpeg.js";
import {
  visionEmbedImage,
  visionEmbedTexts,
  getTransformers,
  quantize,
  cosine,
  activeVisionModelId,
  visionThresholds,
  LEGACY_VISION_MODEL_ID,
} from "./pipelines.js";
import { TAG_VOCAB, type TagLabel } from "./vocab.js";

/**
 * Visual understanding (Wave 3b): extract frames at chosen timestamps, embed
 * each with the active vision-language encoder (SigLIP2, falling back to CLIP),
 * derive zero-shot tags against the label vocabulary, and store per-frame
 * embeddings for semantic visual search.
 *
 * Frame embeddings are stored quantized to 3 decimals as a plain number[], with
 * the producing model id recorded alongside — dimensionality and the cosine
 * distribution both change with the model, so vectors from different models are
 * never comparable.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface ClipFrame {
  /** Timeline-second timestamp the frame was sampled at. */
  t: number;
  /** Quantized image embedding (dimension depends on the producing model). */
  embedding: number[];
  /**
   * Zero-shot tags for THIS frame specifically (score ≥ the vision floor),
   * across all vocab categories. Kept alongside the asset-level aggregate
   * `tags` (best-similarity-per-tag across every frame) rather than instead of
   * it: the aggregate answers "what did this clip contain anywhere", this
   * answers "what does this one frame look like" — which is what a per-shot
   * join (ai/shots.ts) needs and the aggregate alone cannot give back, since it
   * discards which frame produced each tag's winning score.
   */
  tags?: string[];
}

export interface VisionResult {
  frames: ClipFrame[];
  tags: string[];
  /** Id of the encoder that produced `frames` (see VISION_MODELS). */
  model: string;
}

const FRAME_WIDTH = 320;
const MAX_TAGS = 18;
/** Per-frame tag cap — smaller than the asset aggregate; a single frame is a
 * narrower slice of content than a whole clip, so fewer labels earn their keep. */
const MAX_FRAME_TAGS = 8;

/** Extract a single JPEG frame at time `t` to `outPath` (320px wide). */
async function extractFrame(
  input: string,
  t: number,
  outPath: string,
): Promise<void> {
  await runFfmpeg([
    "-y",
    "-ss",
    String(Math.max(0, t)),
    "-i",
    input,
    "-frames:v",
    "1",
    "-vf",
    `scale=${FRAME_WIDTH}:-2`,
    "-q:v",
    "4",
    outPath,
  ]);
}

/* ---- vocabulary text embeddings (computed once, reused per asset) ---- */

let vocabEmbeddingsPromise: Promise<number[][]> | null = null;

async function getVocabEmbeddings(): Promise<number[][]> {
  if (!vocabEmbeddingsPromise) {
    vocabEmbeddingsPromise = (async () => {
      const prompts = TAG_VOCAB.map((v) => v.prompt);
      // Batch in chunks to keep tensors small.
      const out: number[][] = [];
      const B = 32;
      for (let i = 0; i < prompts.length; i += B) {
        const rows = await visionEmbedTexts(prompts.slice(i, i + B));
        out.push(...rows);
      }
      return out;
    })().catch((err) => {
      vocabEmbeddingsPromise = null;
      throw err;
    });
  }
  return vocabEmbeddingsPromise;
}

/** Embed one frame image (path) → normalized embedding for the active model. */
async function embedFrame(imagePath: string): Promise<number[]> {
  const mod = await getTransformers();
  const image = await mod.RawImage.read(imagePath);
  return visionEmbedImage(image);
}

/**
 * Analyze frames at the given timestamps: embed each, aggregate zero-shot tags.
 * Returns per-frame embeddings (quantized) + the top asset-level tags.
 */
export async function analyzeFrames(
  input: string,
  timestamps: number[],
): Promise<VisionResult> {
  const dir = await mkdtemp(join(tmpdir(), "lyra-frames-"));
  const frames: ClipFrame[] = [];
  // tag -> best similarity seen across frames (the asset-level aggregate).
  const tagScores = new Map<string, number>();
  const { tagFloor } = visionThresholds();
  try {
    const vocab = await getVocabEmbeddings();
    let idx = 0;
    for (const t of timestamps) {
      const outPath = resolve(dir, `f${idx++}.jpg`);
      try {
        await extractFrame(input, t, outPath);
      } catch {
        continue; // skip unextractable frame
      }
      let emb: number[];
      try {
        emb = await embedFrame(outPath);
      } catch {
        continue;
      }
      // Zero-shot tags: cosine(frame, each vocab prompt embedding). Scored per
      // frame first, THEN folded into the asset aggregate — the per-frame list
      // is kept on the ClipFrame itself instead of being discarded, since a
      // per-shot join needs to know which frame a tag came from, not just that
      // the clip contained it somewhere.
      const frameScores: Array<[string, number]> = [];
      for (let i = 0; i < TAG_VOCAB.length; i++) {
        const sim = cosine(emb, vocab[i]!);
        const tag = TAG_VOCAB[i]!.tag;
        frameScores.push([tag, sim]);
        const prev = tagScores.get(tag) ?? -Infinity;
        if (sim > prev) tagScores.set(tag, sim);
      }
      const frameTags = frameScores
        .filter(([, s]) => s >= tagFloor)
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_FRAME_TAGS)
        .map(([tag]) => tag);
      frames.push({ t: round(t), embedding: quantize(emb), tags: frameTags });
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const tags = Array.from(tagScores.entries())
    .filter(([, s]) => s >= tagFloor)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TAGS)
    .map(([tag]) => tag);

  return { frames, tags, model: activeVisionModelId() };
}

/**
 * Score an arbitrary (already-embedded) frame against the tag vocabulary,
 * optionally restricted to one category, sorted best-first.
 *
 * Exists so a consumer that only has a STORED embedding (e.g. ai/shots.ts,
 * reading a persisted `clipFrames[i].embedding` on a re-entrant run where the
 * vision stage itself already skipped) can still ask "what shot size is this
 * frame" without re-decoding or re-embedding anything — the vocab text
 * embeddings are cached (getVocabEmbeddings), so this is just N cosines.
 */
export async function scoreEmbeddingTags(
  embedding: number[],
  category?: TagLabel["category"],
): Promise<Array<{ tag: string; score: number }>> {
  const vocab = await getVocabEmbeddings();
  const out: Array<{ tag: string; score: number }> = [];
  for (let i = 0; i < TAG_VOCAB.length; i++) {
    const label = TAG_VOCAB[i]!;
    if (category && label.category !== category) continue;
    out.push({ tag: label.tag, score: cosine(embedding, vocab[i]!) });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** Embed an arbitrary query string in the active vision text space. */
export async function embedVisionText(query: string): Promise<number[]> {
  const [vec] = await visionEmbedTexts([query]);
  return vec ?? [];
}

/** @deprecated Older name for {@link embedVisionText}. */
export const embedClipText = embedVisionText;

/* --------------------------- embedding staleness -------------------------- */

/** Minimal shape of the asset fields the staleness helpers read. */
export interface VisionIndexed {
  clipFrames?: Array<{ t: number; embedding: number[] }>;
  visionModel?: string;
}

/** Which model produced an asset's frames (unstamped ⇒ the legacy CLIP). */
export function visionModelOf(asset: VisionIndexed): string {
  return asset.visionModel ?? LEGACY_VISION_MODEL_ID;
}

/**
 * True when an asset's stored frame embeddings live in the SAME space as a
 * query embedded right now. Callers must check this before scoring: a query is
 * embedded with the active model, and comparing it to another model's vectors
 * is meaningless, not merely less accurate.
 */
export function visionFramesUsable(asset: VisionIndexed): boolean {
  return (
    !!asset.clipFrames?.length && visionModelOf(asset) === activeVisionModelId()
  );
}

/** Assets whose frame embeddings are from a superseded model (re-index these). */
export function staleVisionAssets<T extends VisionIndexed & { id: string }>(
  assets: T[],
): T[] {
  return assets.filter(
    (a) => !!a.clipFrames?.length && visionModelOf(a) !== activeVisionModelId(),
  );
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
