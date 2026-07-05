import { MODELS_DIR } from "../paths.js";

/**
 * Lazy singletons for the transformers.js pipelines. Everything is CPU-only and
 * cached under `data/models/` (set via `env.cacheDir`). Each model is loaded on
 * first use and reused thereafter. Failures are surfaced to the caller so the
 * job can mark analysis "skipped"/"failed" without blocking the asset.
 *
 * Models (per AI-SPEC):
 *   - Whisper: `onnx-community/whisper-base`  (automatic-speech-recognition)
 *   - CLIP:    `Xenova/clip-vit-base-patch32` (image + text embeddings, zero-shot)
 *   - MiniLM:  `Xenova/all-MiniLM-L6-v2`      (sentence embeddings)
 */

// The transformers types are heavy; we keep loose types at this boundary and
// treat the pipeline objects as callables. Imported dynamically so the (large)
// module only loads when AI actually runs.
/* eslint-disable @typescript-eslint/no-explicit-any */

let configured = false;
async function loadTransformers(): Promise<any> {
  const mod: any = await import("@huggingface/transformers");
  if (!configured) {
    // Cache models locally; allow remote download on first run.
    mod.env.cacheDir = MODELS_DIR;
    mod.env.allowLocalModels = true;
    mod.env.allowRemoteModels = true;
    // ONNX runtime: keep the thread count modest on shared CPU boxes.
    if (mod.env.backends?.onnx?.wasm) {
      // wasm backend only used in-browser; node uses onnxruntime-node. Harmless.
      mod.env.backends.onnx.wasm.numThreads = 1;
    }
    configured = true;
  }
  return mod;
}

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[lyra-ai] ${msg}`);
}

/** progress_callback that logs download progress compactly. */
function progressLogger(label: string) {
  const seen = new Set<string>();
  return (p: any) => {
    if (p?.status === "progress" && p?.file) {
      const pct = typeof p.progress === "number" ? Math.round(p.progress) : 0;
      const key = `${p.file}:${Math.floor(pct / 25)}`;
      if (!seen.has(key)) {
        seen.add(key);
        log(`${label}: downloading ${p.file} ${pct}%`);
      }
    } else if (p?.status === "done" && p?.file) {
      log(`${label}: ${p.file} ready`);
    } else if (p?.status === "ready") {
      log(`${label}: model ready`);
    }
  };
}

/* --------------------------------- Whisper -------------------------------- */

let whisperPromise: Promise<any> | null = null;

export function getWhisper(): Promise<any> {
  if (!whisperPromise) {
    whisperPromise = (async () => {
      const t0 = Date.now();
      // The `_timestamped` export includes cross-attentions, required for
      // word-level `return_timestamps: "word"`. The plain whisper-base export
      // errors ("model was not exported with output_attentions=True").
      log("loading Whisper (onnx-community/whisper-base_timestamped)…");
      const mod = await loadTransformers();
      const pipe = await mod.pipeline(
        "automatic-speech-recognition",
        "onnx-community/whisper-base_timestamped",
        { dtype: "q8", progress_callback: progressLogger("whisper") },
      );
      log(`Whisper loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return pipe;
    })().catch((err) => {
      whisperPromise = null; // allow retry on a later job
      throw err;
    });
  }
  return whisperPromise;
}

/* ----------------------------------- CLIP --------------------------------- */

/**
 * CLIP image + text embeddings share one 512-d space. We use the projection
 * model classes directly (NOT the generic feature-extraction pipeline, which on
 * CLIP expects a full image+text input pair). Text: AutoTokenizer +
 * CLIPTextModelWithProjection. Image: AutoProcessor + CLIPVisionModelWithProjection.
 */

const CLIP_MODEL = "Xenova/clip-vit-base-patch32";

export interface ClipTextEncoder {
  tokenizer: any;
  model: any;
}
export interface ClipImageEncoder {
  processor: any;
  model: any;
}

let clipTextPromise: Promise<ClipTextEncoder> | null = null;
let clipImagePromise: Promise<ClipImageEncoder> | null = null;

export function getClipText(): Promise<ClipTextEncoder> {
  if (!clipTextPromise) {
    clipTextPromise = (async () => {
      const t0 = Date.now();
      log("loading CLIP text encoder (Xenova/clip-vit-base-patch32)…");
      const mod = await loadTransformers();
      const tokenizer = await mod.AutoTokenizer.from_pretrained(CLIP_MODEL, {
        progress_callback: progressLogger("clip-text"),
      });
      const model = await mod.CLIPTextModelWithProjection.from_pretrained(
        CLIP_MODEL,
        { dtype: "fp32", progress_callback: progressLogger("clip-text") },
      );
      log(`CLIP text encoder loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return { tokenizer, model };
    })().catch((err) => {
      clipTextPromise = null;
      throw err;
    });
  }
  return clipTextPromise;
}

export function getClipImage(): Promise<ClipImageEncoder> {
  if (!clipImagePromise) {
    clipImagePromise = (async () => {
      const t0 = Date.now();
      log("loading CLIP image encoder (Xenova/clip-vit-base-patch32)…");
      const mod = await loadTransformers();
      const processor = await mod.AutoProcessor.from_pretrained(CLIP_MODEL, {
        progress_callback: progressLogger("clip-image"),
      });
      const model = await mod.CLIPVisionModelWithProjection.from_pretrained(
        CLIP_MODEL,
        { dtype: "fp32", progress_callback: progressLogger("clip-image") },
      );
      log(`CLIP image encoder loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return { processor, model };
    })().catch((err) => {
      clipImagePromise = null;
      throw err;
    });
  }
  return clipImagePromise;
}

/** L2-normalize a vector in place-copy. */
export function l2normalize(vec: number[]): number[] {
  let n = 0;
  for (const v of vec) n += v * v;
  n = Math.sqrt(n);
  if (n === 0) return vec;
  return vec.map((v) => v / n);
}

/** Embed a batch of texts in CLIP space → normalized number[][]. */
export async function clipEmbedTexts(texts: string[]): Promise<number[][]> {
  const { tokenizer, model } = await getClipText();
  const inputs = tokenizer(texts, { padding: true, truncation: true });
  const { text_embeds } = await model(inputs);
  const rows: number[][] = text_embeds.tolist();
  return rows.map((r) => l2normalize(r));
}

/** Embed one image (RawImage) in CLIP space → normalized number[]. */
export async function clipEmbedImage(image: any): Promise<number[]> {
  const { processor, model } = await getClipImage();
  const inputs = await processor(image);
  const { image_embeds } = await model(inputs);
  const row: number[] = image_embeds.tolist()[0];
  return l2normalize(row);
}

/* ---------------------------- Speaker embedding --------------------------- */

/**
 * Wave 14D speaker-verification encoder. WavLMForXVector produces a speaker
 * "x-vector" embedding from 16kHz mono audio; cosine distance between two
 * utterance embeddings separates speakers. We try a small set of ONNX-exported
 * models in order and use whichever loads (transformers.js CPU / onnxruntime).
 *
 * Returns { processor, model, id } or throws if none load (caller marks the
 * diarization stage "skipped" and the rest of analysis is unaffected).
 */
export interface SpeakerEncoder {
  processor: any;
  model: any;
  id: string;
}

/** Candidate speaker-verification models, tried in order. */
const SPEAKER_MODELS = [
  "Xenova/wavlm-base-plus-sv",
  "onnx-community/wavlm-base-plus-sv-ONNX",
];

let speakerPromise: Promise<SpeakerEncoder> | null = null;

export function getSpeakerEncoder(): Promise<SpeakerEncoder> {
  if (!speakerPromise) {
    speakerPromise = (async () => {
      const mod = await loadTransformers();
      let lastErr: unknown;
      for (const id of SPEAKER_MODELS) {
        try {
          const t0 = Date.now();
          log(`loading speaker encoder (${id})…`);
          const processor = await mod.AutoProcessor.from_pretrained(id, {
            progress_callback: progressLogger("speaker"),
          });
          // WavLMForXVector is the x-vector head; fall back to AutoModel if the
          // class name is unavailable in this transformers build.
          const Cls = mod.WavLMForXVector ?? mod.AutoModel;
          const model = await Cls.from_pretrained(id, {
            dtype: "fp32",
            progress_callback: progressLogger("speaker"),
          });
          log(`speaker encoder loaded (${id}) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
          return { processor, model, id };
        } catch (err) {
          lastErr = err;
          log(`speaker encoder ${id} failed to load: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      throw lastErr instanceof Error
        ? lastErr
        : new Error("no speaker-verification model could be loaded");
    })().catch((err) => {
      speakerPromise = null; // allow retry on a later job
      throw err;
    });
  }
  return speakerPromise;
}

/* ---------------------------------- MiniLM -------------------------------- */

let miniLmPromise: Promise<any> | null = null;

/** Sentence embeddings (text → 384-d, mean-pooled + normalized). */
export function getMiniLm(): Promise<any> {
  if (!miniLmPromise) {
    miniLmPromise = (async () => {
      const t0 = Date.now();
      log("loading MiniLM (Xenova/all-MiniLM-L6-v2)…");
      const mod = await loadTransformers();
      const pipe = await mod.pipeline(
        "feature-extraction",
        "Xenova/all-MiniLM-L6-v2",
        { dtype: "fp32", progress_callback: progressLogger("minilm") },
      );
      log(`MiniLM loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return pipe;
    })().catch((err) => {
      miniLmPromise = null;
      throw err;
    });
  }
  return miniLmPromise;
}

/** Access the raw transformers module (for RawImage, tensor helpers). */
export function getTransformers(): Promise<any> {
  return loadTransformers();
}

/* --------------------------------- utils ---------------------------------- */

/** Quantize an embedding to 3 decimals as a plain number[] to keep JSON small. */
export function quantize(vec: ArrayLike<number>, dp = 3): number[] {
  const f = 10 ** dp;
  const out: number[] = new Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.round((vec[i] as number) * f) / f;
  }
  return out;
}

/** Cosine similarity between two equal-length vectors. */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
