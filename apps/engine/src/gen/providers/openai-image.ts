import type { GenProvider, GenContext, GenerationRecipe, GenOutput } from "../types.js";
import { GenNotConfiguredError, GenProviderError } from "../types.js";

/**
 * OpenAI images (gpt-image-1 / DALL·E) via the user's OpenAI key. BYOK — the
 * key comes from the same chat-settings slot the in-app chat already uses
 * (`chat.openaiApiKey`), resolved per-user in cloud mode. Clean NOT_CONFIGURED
 * without a key so `verify` never needs a paid key.
 *
 *   POST https://api.openai.com/v1/images/generations
 *        { model, prompt, size, n:1, response_format:"b64_json" }
 */

const ENDPOINT = "https://api.openai.com/v1/images/generations";
const DEFAULT_MODEL = "gpt-image-1";

export const openaiImageProvider: GenProvider = {
  id: "openai-image",
  kinds: ["image"],
  requiresKey: true,
  label: "OpenAI image (gpt-image/DALL·E)",
  note: "BYOK — uses your OpenAI key (Chat settings). Paid.",

  async generate(recipe: GenerationRecipe, ctx: GenContext): Promise<GenOutput> {
    if (!ctx.apiKey) {
      throw new GenNotConfiguredError(
        "openai-image",
        "Add an OpenAI key in Chat settings → Integrations.",
      );
    }
    const params = recipe.params ?? {};
    const size = pickSize(params.width, params.height);
    const body: Record<string, unknown> = {
      model: recipe.model || DEFAULT_MODEL,
      prompt: recipe.prompt,
      n: 1,
      size,
    };
    // gpt-image-1 returns b64 by default; DALL·E needs the explicit format.
    if ((recipe.model || DEFAULT_MODEL).startsWith("dall-e")) {
      body.response_format = "b64_json";
    }

    let res: Response;
    try {
      res = await ctx.fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ctx.apiKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new GenProviderError(
        `openai-image unreachable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const j = (await res.json()) as { error?: { message?: string } };
        if (j?.error?.message) detail = j.error.message;
      } catch {
        /* ignore */
      }
      throw new GenProviderError(`openai-image failed: ${detail}`);
    }
    const json = (await res.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const first = json.data?.[0];
    if (first?.b64_json) {
      return { bytes: Buffer.from(first.b64_json, "base64"), ext: "png", mime: "image/png" };
    }
    if (first?.url) {
      const img = await ctx.fetch(first.url);
      if (!img.ok) throw new GenProviderError("openai-image url fetch failed");
      return { bytes: Buffer.from(await img.arrayBuffer()), ext: "png", mime: "image/png" };
    }
    throw new GenProviderError("openai-image returned no image");
  },
};

/** OpenAI supports a fixed size set; snap the requested dims to the nearest. */
function pickSize(w: unknown, h: unknown): string {
  const width = Number(w) || 1024;
  const height = Number(h) || 1024;
  if (width > height * 1.2) return "1536x1024";
  if (height > width * 1.2) return "1024x1536";
  return "1024x1024";
}
