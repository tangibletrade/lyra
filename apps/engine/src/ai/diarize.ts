import { decodeAudioF32 } from "./whisper.js";
import { getSpeakerEncoder } from "./pipelines.js";
import { cosine } from "./pipelines.js";
import type { Transcript, TranscriptUtterance, TranscriptWord } from "./whisper.js";

/**
 * Wave 14D — Speaker diarization.
 *
 * Given a transcript (utterances with word timings) and the media file, assign a
 * speaker label ("SPEAKER_1".."SPEAKER_N") to every utterance and word:
 *
 *   1. Decode the file to 16kHz mono PCM (same path Whisper uses).
 *   2. For each utterance, embed a window of its audio via a WavLM x-vector
 *      speaker-verification model. Utterances longer than WINDOW_MAX_S are
 *      mean-pooled over several sub-windows; utterances shorter than
 *      MIN_UTT_S are skipped (they inherit a neighbour's label after clustering).
 *   3. Agglomerative (single-cluster-merge) clustering on cosine distance with a
 *      distance threshold; clusters below the threshold merge. Each final
 *      cluster becomes a speaker, numbered by first appearance in time.
 *   4. Write `speaker` onto each utterance and each of its words.
 *
 * The whole thing is best-effort: if the model fails to load (offline / not
 * exported), `diarize` returns { status: "skipped" } and the transcript is left
 * unchanged. Single-utterance transcripts are skipped (nothing to separate).
 */

const SAMPLE_RATE = 16000;

/** Utterances shorter than this (seconds) are too short to embed reliably. */
export const MIN_UTT_S = 0.4;
/** Beyond this length we mean-pool several sub-windows instead of one. */
export const WINDOW_MAX_S = 6;
/** Sub-window length (seconds) used when mean-pooling long utterances. */
const SUB_WINDOW_S = 4;
/** Cosine-DISTANCE merge threshold (1 - cosSim). Tuned on the 2-voice test. */
export const CLUSTER_THRESHOLD = 0.45;

export interface DiarizeResult {
  status: "done" | "skipped";
  reason?: string;
  /** Number of distinct speakers found (0 when skipped). */
  speakers: number;
  /** Per-utterance labels, index-aligned to transcript.utterances. */
  labels: string[];
  /** Model id that produced the embeddings (for reporting). */
  model?: string;
  /** Total wall time embedding utterances (ms). */
  embedMs?: number;
}

/* -------------------------------------------------------------------------- */
/* Embedding                                                                  */
/* -------------------------------------------------------------------------- */

/** Slice a [start,end) window of the 16k PCM buffer (clamped to bounds). */
function slice(audio: Float32Array, start: number, end: number): Float32Array {
  const a = Math.max(0, Math.floor(start * SAMPLE_RATE));
  const b = Math.min(audio.length, Math.ceil(end * SAMPLE_RATE));
  if (b <= a) return new Float32Array(0);
  return audio.subarray(a, b);
}

/** L2-normalize a vector (returns a copy). */
function normalize(v: number[]): number[] {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  if (n === 0) return v.slice();
  return v.map((x) => x / n);
}

/** Extract the x-vector embedding from a single PCM window. */
async function embedWindow(
  enc: { processor: any; model: any },
  pcm: Float32Array,
): Promise<number[]> {
  // AutoProcessor for WavLM expects the raw waveform + sampling rate.
  const inputs = await enc.processor(pcm, { sampling_rate: SAMPLE_RATE });
  const out = await enc.model(inputs);
  // WavLMForXVector returns { embeddings } (the x-vector); some builds expose it
  // as `logits`. Take whichever tensor is present and read row 0.
  const tensor = out.embeddings ?? out.logits ?? out.last_hidden_state;
  if (!tensor) throw new Error("speaker model returned no embedding tensor");
  const arr = tensor.tolist();
  const row: number[] = Array.isArray(arr[0]) ? arr[0] : arr;
  return normalize(row);
}

/**
 * Embed one utterance: a single window, or the mean of several sub-windows for
 * long utterances (>WINDOW_MAX_S). Returns null for windows too short to embed.
 */
async function embedUtterance(
  enc: { processor: any; model: any },
  audio: Float32Array,
  u: TranscriptUtterance,
): Promise<number[] | null> {
  const dur = u.end - u.start;
  if (dur < MIN_UTT_S) return null;
  if (dur <= WINDOW_MAX_S) {
    const pcm = slice(audio, u.start, u.end);
    if (pcm.length < SAMPLE_RATE * MIN_UTT_S) return null;
    return embedWindow(enc, pcm);
  }
  // Mean-pool several evenly spaced sub-windows across the utterance.
  const n = Math.min(4, Math.max(2, Math.round(dur / SUB_WINDOW_S)));
  const step = (dur - SUB_WINDOW_S) / (n - 1);
  const vecs: number[][] = [];
  for (let i = 0; i < n; i++) {
    const s = u.start + step * i;
    const pcm = slice(audio, s, s + SUB_WINDOW_S);
    if (pcm.length < SAMPLE_RATE * MIN_UTT_S) continue;
    try {
      vecs.push(await embedWindow(enc, pcm));
    } catch {
      /* skip a bad sub-window */
    }
  }
  if (vecs.length === 0) return null;
  const dim = vecs[0]!.length;
  const mean = new Array(dim).fill(0);
  for (const v of vecs) for (let i = 0; i < dim; i++) mean[i] += v[i]!;
  for (let i = 0; i < dim; i++) mean[i] /= vecs.length;
  return normalize(mean);
}

/* -------------------------------------------------------------------------- */
/* Clustering                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Agglomerative clustering with average-linkage on cosine DISTANCE. Repeatedly
 * merges the two closest clusters while their linkage distance is below
 * `threshold`. Returns a cluster-id per input embedding (dense 0..k-1).
 */
export function agglomerativeCluster(
  embeddings: number[][],
  threshold = CLUSTER_THRESHOLD,
): number[] {
  const n = embeddings.length;
  if (n === 0) return [];
  if (n === 1) return [0];

  // Pairwise cosine distance matrix (distance = 1 - cosineSimilarity).
  const dist: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = 1 - cosine(embeddings[i]!, embeddings[j]!);
      dist[i]![j] = d;
      dist[j]![i] = d;
    }
  }

  // Each cluster = a set of member indices. Start with singletons.
  const clusters: number[][] = embeddings.map((_, i) => [i]);

  const avgLinkage = (a: number[], b: number[]): number => {
    let s = 0;
    for (const x of a) for (const y of b) s += dist[x]![y]!;
    return s / (a.length * b.length);
  };

  while (clusters.length > 1) {
    // Find the closest pair of clusters.
    let bi = -1;
    let bj = -1;
    let best = Infinity;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const d = avgLinkage(clusters[i]!, clusters[j]!);
        if (d < best) {
          best = d;
          bi = i;
          bj = j;
        }
      }
    }
    if (best > threshold) break; // nothing close enough to merge
    // Merge bj into bi, drop bj.
    clusters[bi] = clusters[bi]!.concat(clusters[bj]!);
    clusters.splice(bj, 1);
  }

  // Assign a dense cluster id per embedding.
  const labels = new Array(n).fill(-1);
  clusters.forEach((members, cid) => {
    for (const m of members) labels[m] = cid;
  });
  return labels;
}

/* -------------------------------------------------------------------------- */
/* Orchestration                                                              */
/* -------------------------------------------------------------------------- */

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[lyra-ai] ${msg}`);
}

/**
 * Diarize a transcript in place: sets `speaker` on utterances + words. Mutates
 * the passed transcript (caller persists it). Never throws — model-load or
 * decode failure yields { status: "skipped" }.
 */
export async function diarizeTranscript(
  inputPath: string,
  transcript: Transcript,
): Promise<DiarizeResult> {
  const utts = transcript.utterances;
  if (!utts || utts.length < 2) {
    return { status: "skipped", reason: "fewer than 2 utterances", speakers: 0, labels: [] };
  }

  // Load the model FIRST so a load failure is a clean, cheap skip.
  let enc: { processor: any; model: any; id: string };
  try {
    enc = await getSpeakerEncoder();
  } catch (err) {
    return {
      status: "skipped",
      reason: `speaker model unavailable: ${err instanceof Error ? err.message : String(err)}`,
      speakers: 0,
      labels: [],
    };
  }

  let audio: Float32Array;
  try {
    audio = await decodeAudioF32(inputPath);
  } catch (err) {
    return {
      status: "skipped",
      reason: `audio decode failed: ${err instanceof Error ? err.message : String(err)}`,
      speakers: 0,
      labels: [],
    };
  }

  const t0 = Date.now();
  // Embed each utterance (null for too-short ones).
  const embeds: Array<number[] | null> = [];
  for (const u of utts) {
    try {
      embeds.push(await embedUtterance(enc, audio, u));
    } catch (err) {
      log(`utterance embed failed: ${err instanceof Error ? err.message : String(err)}`);
      embeds.push(null);
    }
  }
  const embedMs = Date.now() - t0;

  // Indices that actually produced an embedding.
  const idx = embeds.map((e, i) => (e ? i : -1)).filter((i) => i >= 0);
  if (idx.length === 0) {
    return {
      status: "skipped",
      reason: "no utterance produced an embedding",
      speakers: 0,
      labels: [],
      model: enc.id,
      embedMs,
    };
  }

  const vectors = idx.map((i) => embeds[i]!);
  const rawClusters = agglomerativeCluster(vectors, CLUSTER_THRESHOLD);

  // Map each embedded utterance to its cluster id.
  const clusterByUtt = new Array(utts.length).fill(-1);
  idx.forEach((uttIndex, k) => {
    clusterByUtt[uttIndex] = rawClusters[k];
  });

  // Too-short utterances inherit a neighbour's cluster (prefer the previous
  // labelled one, else the next).
  for (let i = 0; i < utts.length; i++) {
    if (clusterByUtt[i] >= 0) continue;
    let inherited = -1;
    for (let j = i - 1; j >= 0; j--) {
      if (clusterByUtt[j] >= 0) {
        inherited = clusterByUtt[j];
        break;
      }
    }
    if (inherited < 0) {
      for (let j = i + 1; j < utts.length; j++) {
        if (clusterByUtt[j] >= 0) {
          inherited = clusterByUtt[j];
          break;
        }
      }
    }
    clusterByUtt[i] = inherited < 0 ? 0 : inherited;
  }

  // Number speakers SPEAKER_1..N by FIRST appearance in time (utterances are in
  // time order).
  const order = new Map<number, number>();
  let next = 1;
  const labels: string[] = [];
  for (let i = 0; i < utts.length; i++) {
    const cid = clusterByUtt[i];
    if (!order.has(cid)) order.set(cid, next++);
    labels.push(`SPEAKER_${order.get(cid)}`);
  }

  // Write speaker onto utterances + their words.
  utts.forEach((u, i) => {
    const label = labels[i]!;
    (u as TranscriptUtterance & { speaker?: string }).speaker = label;
    for (const w of u.words) {
      (w as TranscriptWord & { speaker?: string }).speaker = label;
    }
  });

  // Also stamp the flat `transcript.words` array so consumers that read it (the
  // web transcript panel, caption builder) see per-word speakers. Match by
  // asset time to the owning utterance word.
  stampFlatWords(transcript);

  const speakers = order.size;
  return { status: "done", speakers, labels, model: enc.id, embedMs };
}

/**
 * Copy per-word speaker labels from the utterance words onto the flat
 * `transcript.words` list (which the timeline math uses). Words are matched by
 * (start,end) equality — the same objects are usually shared, but we match by
 * value to be safe.
 */
function stampFlatWords(transcript: Transcript): void {
  const flat = transcript.words;
  if (!Array.isArray(flat) || flat.length === 0) return;
  // Build an index of utterance words by rounded start time.
  const byStart = new Map<number, string>();
  for (const u of transcript.utterances) {
    const sp = (u as TranscriptUtterance & { speaker?: string }).speaker;
    if (!sp) continue;
    for (const w of u.words) byStart.set(round(w.start), sp);
  }
  for (const w of flat) {
    const sp = byStart.get(round(w.start));
    if (sp) (w as TranscriptWord & { speaker?: string }).speaker = sp;
  }
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
