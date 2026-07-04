import { getMiniLm, quantize } from "./pipelines.js";

/**
 * Text embeddings (Wave 3b) via MiniLM (all-MiniLM-L6-v2). Used to embed each
 * transcript utterance so `searchProjectAssets` can match a natural-language
 * query against what was *said*, not just what was seen. Embeddings are stored
 * quantized to 3 decimals as number[384].
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface TextEmbedding {
  /** Utterance start time (asset-seconds) — lets search return a timestamp. */
  start: number;
  end: number;
  text: string;
  /** Quantized 384-d MiniLM embedding. */
  embedding: number[];
}

/** Embed a batch of texts → quantized number[][] (mean-pooled + normalized). */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const pipe = await getMiniLm();
  const out = await pipe(texts, { pooling: "mean", normalize: true });
  const list: number[][] = out.tolist();
  return list.map((v) => quantize(v));
}

/** Embed a single query string → normalized number[] (unquantized, for cosine). */
export async function embedQuery(query: string): Promise<number[]> {
  const pipe = await getMiniLm();
  const out = await pipe(query, { pooling: "mean", normalize: true });
  return Array.from(out.data as Float32Array);
}
