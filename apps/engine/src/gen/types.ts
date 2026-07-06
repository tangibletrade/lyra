/**
 * G1 (Wave 19) — Generative timeline: shared types.
 *
 * A generated asset carries its RECIPE (`meta.generation`) — "every clip
 * remembers how it was made". The recipe is enough to regenerate, spin
 * variations, or edit-the-prompt-and-rerun. This module holds the provider
 * interface + the recipe shape; providers live in `providers/`.
 */

export type GenKind = "image" | "video";

/**
 * The RECIPE stamped onto every generated asset (`meta.generation`) and stored
 * on the GenJob. Additive — no existing asset carries it. `seed` is the reroll
 * axis: regenerate keeps everything and rolls a fresh seed (unless fixed);
 * variations issue N rerolls with distinct seeds.
 */
export interface GenerationRecipe {
  /** Provider id, e.g. "pollinations" | "openai-image" | "replicate". */
  provider: string;
  /** Model/slug within the provider (provider-specific). */
  model?: string;
  /** The core prompt. */
  prompt: string;
  negativePrompt?: string;
  /** Deterministic seed. Absent = provider default / random. */
  seed?: number;
  /** Image-input anchors (provenance + img2img/frame conditioning). */
  firstFrameAssetId?: string;
  lastFrameAssetId?: string;
  refImageAssetIds?: string[];
  /** Output dims + any provider-specific params (width/height/steps/etc.). */
  params?: Record<string, unknown>;
  /** The generated media kind. */
  kind: GenKind;
  createdAt: number;
}

/** The bytes a provider returns for one generation. */
export interface GenOutput {
  bytes: Buffer;
  /** File extension without the dot (png, jpg, mp4, webp). */
  ext: string;
  /** MIME type for ingest classification. */
  mime: string;
}

/**
 * Context handed to a provider at generate-time. `resolveAssetPath` maps an
 * input asset id (first/last-frame or ref) to a readable local file path so
 * providers that accept image inputs (Replicate video models, img2img) can
 * upload/inline them. Owner-scoped by the caller.
 */
export interface GenContext {
  projectId: string;
  /** Resolve an input asset id to a local file path (null if not found). */
  resolveAssetPath?: (assetId: string) => Promise<string | null>;
  /** Injected fetch (tests mock this; defaults to global fetch). */
  fetch: typeof fetch;
  /** Provider API key/token, resolved from per-user settings (BYOK). */
  apiKey?: string;
}

/** A generation provider. Stateless; keyed by `id`. */
export interface GenProvider {
  id: string;
  /** Which kinds this provider can produce. */
  kinds: GenKind[];
  /** True when the provider needs a key/token that isn't configured. */
  requiresKey: boolean;
  /** Human label for UI. */
  label: string;
  /** One-line note (default status / what it needs). */
  note: string;
  /** Produce media for the recipe. Throws NotConfiguredError without a key. */
  generate(recipe: GenerationRecipe, ctx: GenContext): Promise<GenOutput>;
}

/** Thrown when a BYOK provider is invoked without its key/token. */
export class GenNotConfiguredError extends Error {
  code = "NOT_CONFIGURED";
  constructor(provider: string, hint?: string) {
    super(
      `NOT_CONFIGURED: ${provider} needs an API key/token. ${
        hint ?? "Add one in Chat settings → Integrations."
      }`,
    );
    this.name = "GenNotConfiguredError";
  }
}

/** Thrown when a provider's upstream call fails (network / bad response). */
export class GenProviderError extends Error {
  code = "GEN_PROVIDER_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "GenProviderError";
  }
}
