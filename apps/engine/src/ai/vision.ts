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
import { TAG_VOCAB } from "./vocab.js";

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
}

export interface VisionResult {
  frames: ClipFrame[];
  tags: string[];
  /** Id of the encoder that produced `frames` (see VISION_MODELS). */
  model: string;
}

const FRAME_WIDTH = 320;
const MAX_TAGS = 18;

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
  // tag -> best similarity seen across frames.
  const tagScores = new Map<string, number>();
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
      frames.push({ t: round(t), embedding: quantize(emb) });
      // Zero-shot tags: cosine(frame, each vocab prompt embedding).
      for (let i = 0; i < TAG_VOCAB.length; i++) {
        const sim = cosine(emb, vocab[i]!);
        const tag = TAG_VOCAB[i]!.tag;
        const prev = tagScores.get(tag) ?? -Infinity;
        if (sim > prev) tagScores.set(tag, sim);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const { tagFloor } = visionThresholds();
  const tags = Array.from(tagScores.entries())
    .filter(([, s]) => s >= tagFloor)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TAGS)
    .map(([tag]) => tag);

  return { frames, tags, model: activeVisionModelId() };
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
