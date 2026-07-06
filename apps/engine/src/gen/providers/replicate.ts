import { readFile } from "node:fs/promises";
import type { GenProvider, GenContext, GenerationRecipe, GenOutput } from "../types.js";
import { GenNotConfiguredError, GenProviderError } from "../types.js";

/**
 * Replicate — a GENERIC runner for any Replicate model (image OR video). BYOK
 * token; the user sets a model slug (`owner/name` or a version hash) in the
 * recipe's `model`, so video models (Kling / Luma / Seedance / etc.) are
 * reachable WITHOUT hardcoding each. First/last-frame + ref images are passed
 * as data-URI image inputs where the model expects them.
 *
 * Clean NOT_CONFIGURED without a token — `verify` exercises the interface + the
 * unconfigured path and never needs a paid key.
 *
 *   POST https://api.replicate.com/v1/predictions  (Prefer: wait) →
 *     { output: <url | url[]> }  → we fetch the output bytes.
 */

const ENDPOINT = "https://api.replicate.com/v1/predictions";

export const replicateProvider: GenProvider = {
  id: "replicate",
  kinds: ["image", "video"],
  requiresKey: true,
  label: "Replicate (any model — image + video)",
  note: "BYOK token + a model slug (owner/name or version hash). Reaches Kling/Luma/Flux/etc.",

  async generate(recipe: GenerationRecipe, ctx: GenContext): Promise<GenOutput> {
    if (!ctx.apiKey) {
      throw new GenNotConfiguredError(
        "replicate",
        "Add a Replicate API token in Chat settings → Integrations, and set a model slug.",
      );
    }
    if (!recipe.model) {
      throw new GenProviderError(
        "replicate needs a model slug — set `model` to e.g. 'black-forest-labs/flux-schnell' or a version hash.",
      );
    }

    // Build the input map. Common conventions across Replicate models:
    // prompt / negative_prompt / seed / width / height, and image conditioning
    // via image / first_frame_image / last_frame_image.
    const input: Record<string, unknown> = { prompt: recipe.prompt };
    if (recipe.negativePrompt) input.negative_prompt = recipe.negativePrompt;
    if (typeof recipe.seed === "number") input.seed = recipe.seed;
    const params = recipe.params ?? {};
    for (const [k, v] of Object.entries(params)) input[k] = v;

    // Image inputs → data URIs (Replicate accepts them for file inputs).
    if (recipe.firstFrameAssetId && ctx.resolveAssetPath) {
      const uri = await toDataUri(recipe.firstFrameAssetId, ctx);
      if (uri) {
        input.first_frame_image = uri;
        input.image = input.image ?? uri; // img2img fallback key
      }
    }
    if (recipe.lastFrameAssetId && ctx.resolveAssetPath) {
      const uri = await toDataUri(recipe.lastFrameAssetId, ctx);
      if (uri) input.last_frame_image = uri;
    }
    if (recipe.refImageAssetIds?.length && ctx.resolveAssetPath) {
      const uris: string[] = [];
      for (const id of recipe.refImageAssetIds) {
        const uri = await toDataUri(id, ctx);
        if (uri) uris.push(uri);
      }
      if (uris.length) input.reference_images = uris;
    }

    const isVersionHash = /^[0-9a-f]{40,}$/i.test(recipe.model) && !recipe.model.includes("/");
    const body = isVersionHash
      ? { version: recipe.model, input }
      : { model: recipe.model, input };

    let res: Response;
    try {
      res = await ctx.fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ctx.apiKey}`,
          // Ask Replicate to block until the prediction resolves (best-effort).
          Prefer: "wait",
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new GenProviderError(
        `replicate unreachable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const j = (await res.json()) as { detail?: string; title?: string };
        if (j?.detail) detail = j.detail;
        else if (j?.title) detail = j.title;
      } catch {
        /* ignore */
      }
      throw new GenProviderError(`replicate failed: ${detail}`);
    }

    let pred = (await res.json()) as ReplicatePrediction;
    // If it didn't resolve synchronously, poll the prediction URL a few times.
    pred = await awaitPrediction(pred, ctx);
    if (pred.status !== "succeeded") {
      throw new GenProviderError(
        `replicate prediction ${pred.status}${pred.error ? `: ${pred.error}` : ""}`,
      );
    }
    const outUrl = firstOutputUrl(pred.output);
    if (!outUrl) throw new GenProviderError("replicate returned no output url");

    const media = await ctx.fetch(outUrl);
    if (!media.ok) throw new GenProviderError("replicate output fetch failed");
    const bytes = Buffer.from(await media.arrayBuffer());
    const { ext, mime } = classifyByUrlAndKind(outUrl, recipe.kind, media);
    return { bytes, ext, mime };
  },
};

interface ReplicatePrediction {
  status: "starting" | "processing" | "succeeded" | "failed" | "canceled";
  output?: unknown;
  error?: string;
  urls?: { get?: string };
}

/** Poll `urls.get` until the prediction leaves a running state (bounded). */
async function awaitPrediction(
  pred: ReplicatePrediction,
  ctx: GenContext,
): Promise<ReplicatePrediction> {
  const getUrl = pred.urls?.get;
  let current = pred;
  let tries = 0;
  while (
    (current.status === "starting" || current.status === "processing") &&
    getUrl &&
    tries < 60
  ) {
    await sleep(2000);
    tries++;
    const r = await ctx.fetch(getUrl, {
      headers: { authorization: `Bearer ${ctx.apiKey}` },
    });
    if (!r.ok) break;
    current = (await r.json()) as ReplicatePrediction;
  }
  return current;
}

function firstOutputUrl(output: unknown): string | null {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    for (const o of output) if (typeof o === "string") return o;
  }
  return null;
}

async function toDataUri(assetId: string, ctx: GenContext): Promise<string | null> {
  const path = await ctx.resolveAssetPath?.(assetId);
  if (!path) return null;
  try {
    const buf = await readFile(path);
    const mime = path.endsWith(".png")
      ? "image/png"
      : path.endsWith(".webp")
        ? "image/webp"
        : "image/jpeg";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

function classifyByUrlAndKind(
  url: string,
  kind: string,
  res: Response,
): { ext: string; mime: string } {
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct.startsWith("video/") || /\.(mp4|webm|mov)(\?|$)/i.test(url)) {
    return { ext: url.match(/\.webm/i) ? "webm" : "mp4", mime: "video/mp4" };
  }
  if (ct.includes("jpeg") || /\.jpe?g(\?|$)/i.test(url)) return { ext: "jpg", mime: "image/jpeg" };
  if (ct.includes("webp") || /\.webp(\?|$)/i.test(url)) return { ext: "webp", mime: "image/webp" };
  if (kind === "video") return { ext: "mp4", mime: "video/mp4" };
  return { ext: "png", mime: "image/png" };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
