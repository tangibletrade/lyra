import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { runFfmpeg } from "../media/ffmpeg.js";
import {
  clipEmbedImage,
  clipEmbedTexts,
  getTransformers,
  quantize,
  cosine,
} from "./pipelines.js";
import { TAG_VOCAB } from "./vocab.js";

/**
 * Visual understanding (Wave 3b): extract frames at chosen timestamps, embed
 * each with CLIP, derive zero-shot tags against the label vocabulary, and store
 * per-frame embeddings for semantic visual search.
 *
 * Frame embeddings are stored quantized to 3 decimals as plain number[512].
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface ClipFrame {
  /** Timeline-second timestamp the frame was sampled at. */
  t: number;
  /** Quantized 512-d CLIP image embedding. */
  embedding: number[];
}

export interface VisionResult {
  frames: ClipFrame[];
  tags: string[];
}

const FRAME_WIDTH = 320;
const TAG_SIM_FLOOR = 0.22;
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
        const rows = await clipEmbedTexts(prompts.slice(i, i + B));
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

/** Embed one frame image (path) → normalized 512-d Float array. */
async function embedFrame(imagePath: string): Promise<number[]> {
  const mod = await getTransformers();
  const image = await mod.RawImage.read(imagePath);
  return clipEmbedImage(image);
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

  const tags = Array.from(tagScores.entries())
    .filter(([, s]) => s >= TAG_SIM_FLOOR)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TAGS)
    .map(([tag]) => tag);

  return { frames, tags };
}

/** Embed an arbitrary query string in CLIP text space (for visual search). */
export async function embedClipText(query: string): Promise<number[]> {
  const [vec] = await clipEmbedTexts([query]);
  return vec ?? [];
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
