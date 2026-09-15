import { MODELS_DIR } from "../paths.js";

/**
 * Lazy singletons for the transformers.js pipelines. Everything is CPU-only and
 * cached under `data/models/` (set via `env.cacheDir`). Each model is loaded on
 * first use and reused thereafter. Failures are surfaced to the caller so the
 * job can mark analysis "skipped"/"failed" without blocking the asset.
 *
 * Models (per AI-SPEC):
 *   - Whisper: `onnx-community/whisper-base`  (automatic-speech-recognition)
 *   - Vision:  SigLIP2 base/16-224, falling back to CLIP ViT-B/32
 *              (image + text embeddings, zero-shot) — see VISION_MODELS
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
    // Set LYRA_MODELS_OFFLINE=1 once `scripts/fetch-models.ps1` has populated
    // `data/models`. On networks that reset the huggingface.co TLS handshake
    // (common enough to matter), a missing file otherwise turns into minutes of
    // stalled fetch/retry per job — transcription looks "slow" when it is
    // actually offline. Offline mode makes that a fast, obvious failure.
    mod.env.allowRemoteModels = process.env.LYRA_MODELS_OFFLINE !== "1";
    log(
      `model cache: ${MODELS_DIR} (remote downloads ${mod.env.allowRemoteModels ? "enabled" : "disabled"})`,
    );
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

/* ------------------------- vision-language encoder ------------------------ */

/**
 * The image↔text embedding space behind zero-shot tagging, semantic visual
 * search, b-roll matching, and reframe saliency. Pluggable because the model
 * choice IS the retrieval quality — CLIP ViT-B/32 (the original wave-3 pick) is
 * a 2021 checkpoint and SigLIP2 retrieves markedly better on the same inputs.
 *
 * Two families are supported, tried in `LYRA_VISION_MODEL` order:
 *   - siglip2 (default): `SiglipTextModel` / `SiglipVisionModel`, 768-d. SigLIP
 *     has no projection heads — `pooler_output` IS the embedding. Its tokenizer
 *     must pad to `max_length` (64); padding to the longest item in the batch
 *     shifts the embeddings and quietly degrades retrieval.
 *   - clip (fallback): `CLIPTextModelWithProjection` /
 *     `CLIPVisionModelWithProjection`, 512-d, via the projection classes (NOT
 *     the feature-extraction pipeline, which on CLIP wants an image+text pair).
 *
 * Similarity thresholds are per-model: SigLIP's sigmoid-trained space has a
 * different cosine distribution than CLIP's softmax-trained one, so a floor
 * tuned for one is meaningless for the other.
 */

export interface VisionModelSpec {
  /** Stable id stamped onto stored embeddings. Never reuse across weights. */
  id: string;
  repo: string;
  /** Embedding dimensionality — stored for diagnostics and mismatch checks. */
  dim: number;
  family: "siglip" | "clip";
  /** Zero-shot tag floor (vision.ts) — cosine below this is not a tag. */
  tagFloor: number;
  /** Visual-search relevance floor (search.ts). */
  visualFloor: number;
  /** Extra tokenizer options; SigLIP requires fixed-length padding. */
  tokenizerOptions: Record<string, unknown>;
}

/**
 * Candidates in preference order. The first that loads wins, so a box that has
 * only the old CLIP files cached still works — it just logs the downgrade.
 */
export const VISION_MODELS: readonly VisionModelSpec[] = [
  {
    id: "siglip2-base-p16-224",
    repo: "onnx-community/siglip2-base-patch16-224-ONNX",
    dim: 768,
    family: "siglip",
    // Measured, not guessed. Over 490 real image↔vocab pairs the SigLIP2
    // image↔text cosine distribution is min -0.03 / p50 0.035 / p90 0.068 /
    // p97 0.087 / max 0.134 — an order of magnitude tighter and lower than
    // CLIP's, so CLIP's 0.22/0.18 floors would reject every tag here. 0.08 sits
    // at ~p96 (keeps the 3-6 tags per frame that are actually right); 0.07 at
    // ~p91 for search, which only needs to exclude "nothing matched".
    // Re-measure if the vocabulary or checkpoint changes.
    tagFloor: 0.08,
    visualFloor: 0.07,
    // `max_length` must be given explicitly: with padding:"max_length" and no
    // length, transformers.js tries to allocate an array of undefined length
    // and throws "Invalid array length". 64 is SigLIP's training context.
    tokenizerOptions: { padding: "max_length", truncation: true, max_length: 64 },
  },
  {
    id: "clip-vit-b32",
    repo: "Xenova/clip-vit-base-patch32",
    dim: 512,
    family: "clip",
    tagFloor: 0.22,
    visualFloor: 0.18,
    tokenizerOptions: { padding: true, truncation: true },
  },
];

/** Default id assumed for embeddings stored before models were stamped. */
export const LEGACY_VISION_MODEL_ID = "clip-vit-b32";

/** Preference order, honouring `LYRA_VISION_MODEL` (id or repo, or "clip"). */
function visionCandidates(): VisionModelSpec[] {
  const want = (process.env.LYRA_VISION_MODEL ?? "").trim();
  if (!want) return [...VISION_MODELS];
  const pick = VISION_MODELS.filter(
    (m) => m.id === want || m.repo === want || m.family === want,
  );
  // An explicit choice goes first but the others remain as fallbacks.
  return [...pick, ...VISION_MODELS.filter((m) => !pick.includes(m))];
}

export interface VisionEncoder {
  spec: VisionModelSpec;
  tokenizer: any;
  textModel: any;
  processor: any;
  visionModel: any;
}

let visionPromise: Promise<VisionEncoder> | null = null;

/**
 * Load the active vision encoder (text + image halves together, so the two can
 * never end up on different models — a mismatch there is silent nonsense
 * rather than an error).
 */
export function getVisionEncoder(): Promise<VisionEncoder> {
  if (!visionPromise) {
    visionPromise = (async () => {
      const mod = await loadTransformers();
      let lastErr: unknown;
      for (const spec of visionCandidates()) {
        try {
          const t0 = Date.now();
          log(`loading vision encoder (${spec.repo})…`);
          const TextCls =
            spec.family === "siglip"
              ? (mod.SiglipTextModel ?? mod.AutoModel)
              : (mod.CLIPTextModelWithProjection ?? mod.AutoModel);
          const VisionCls =
            spec.family === "siglip"
              ? (mod.SiglipVisionModel ?? mod.AutoModel)
              : (mod.CLIPVisionModelWithProjection ?? mod.AutoModel);
          // SEQUENTIAL, not Promise.all. All four of these resolve files out of
          // the SAME repo directory in `env.cacheDir`, and transformers.js has
          // no cross-request lock on that cache: run them concurrently on a cold
          // cache and two of them race the same download, so one reads a
          // half-written .onnx and the load dies with "Unable to get model file
          // path or buffer" — which then marks vision analysis failed for every
          // asset even though the model is perfectly fine. Once the cache is
          // warm the four are near-instant anyway, so serialising costs nothing
          // on the path that actually repeats.
          const tokenizer = await mod.AutoTokenizer.from_pretrained(spec.repo, {
            progress_callback: progressLogger("vision-text"),
          });
          const textModel = await TextCls.from_pretrained(spec.repo, {
            dtype: "fp32",
            progress_callback: progressLogger("vision-text"),
          });
          const processor = await mod.AutoProcessor.from_pretrained(spec.repo, {
            progress_callback: progressLogger("vision-image"),
          });
          const visionModel = await VisionCls.from_pretrained(spec.repo, {
            dtype: "fp32",
            progress_callback: progressLogger("vision-image"),
          });
          log(
            `vision encoder ready: ${spec.id} (${spec.dim}-d) in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
          );
          return { spec, tokenizer, textModel, processor, visionModel };
        } catch (err) {
          lastErr = err;
          log(
            `vision encoder ${spec.id} failed to load: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      throw lastErr instanceof Error
        ? lastErr
        : new Error("no vision-language model could be loaded");
    })().catch((err) => {
      visionPromise = null; // allow retry on a later job
      throw err;
    });
  }
  return visionPromise;
}

/**
 * The active model's id WITHOUT loading it — used to compare against stored
 * embeddings cheaply. Returns the loaded model's id once one is resolved, else
 * the first candidate (what we would load).
 */
let resolvedVisionId: string | null = null;
export function activeVisionModelId(): string {
  return resolvedVisionId ?? visionCandidates()[0]!.id;
}

/** Thresholds for the active model, with env overrides. */
export function visionThresholds(): { tagFloor: number; visualFloor: number } {
  const spec =
    VISION_MODELS.find((m) => m.id === activeVisionModelId()) ??
    VISION_MODELS[0]!;
  const num = (v: string | undefined, d: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    tagFloor: num(process.env.LYRA_VISION_TAG_FLOOR, spec.tagFloor),
    visualFloor: num(process.env.LYRA_VISION_VISUAL_FLOOR, spec.visualFloor),
  };
}

/** L2-normalize a vector in place-copy. */
export function l2normalize(vec: number[]): number[] {
  let n = 0;
  for (const v of vec) n += v * v;
  n = Math.sqrt(n);
  if (n === 0) return vec;
  return vec.map((v) => v / n);
}

/** Pull the embedding tensor out of a model output across both families. */
function embedTensor(out: any, kind: "text" | "image"): any {
  return (
    out.pooler_output ??
    (kind === "text" ? out.text_embeds : out.image_embeds) ??
    out.last_hidden_state
  );
}

/** Embed a batch of texts in the active vision space → normalized number[][]. */
export async function visionEmbedTexts(texts: string[]): Promise<number[][]> {
  const enc = await getVisionEncoder();
  resolvedVisionId = enc.spec.id;
  const inputs = enc.tokenizer(texts, enc.spec.tokenizerOptions);
  const out = await enc.textModel(inputs);
  const rows: number[][] = embedTensor(out, "text").tolist();
  return rows.map((r) => l2normalize(r));
}

/** Embed one image (RawImage) in the active vision space → normalized number[]. */
export async function visionEmbedImage(image: any): Promise<number[]> {
  const enc = await getVisionEncoder();
  resolvedVisionId = enc.spec.id;
  const inputs = await enc.processor(image);
  const out = await enc.visionModel(inputs);
  const row: number[] = embedTensor(out, "image").tolist()[0];
  return l2normalize(row);
}

/** @deprecated Name kept for older call sites; dispatches to the active model. */
export const clipEmbedTexts = visionEmbedTexts;
/** @deprecated Name kept for older call sites; dispatches to the active model. */
export const clipEmbedImage = visionEmbedImage;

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

/**
 * Cosine similarity between two equal-length vectors.
 *
 * Mismatched lengths return 0 rather than comparing a truncated prefix: after
 * a vision-model change the store holds both 512-d and 768-d embeddings, and
 * silently scoring the overlap produces plausible-looking garbage instead of a
 * miss. Callers filter by model id first; this is the backstop.
 */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = a.length;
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
