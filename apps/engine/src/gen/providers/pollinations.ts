import type { GenProvider, GenContext, GenerationRecipe, GenOutput } from "../types.js";
import { GenProviderError } from "../types.js";

/**
 * Pollinations — FREE, keyless text→image. The default provider so generation
 * works out-of-box with zero setup.
 *
 *   GET https://image.pollinations.ai/prompt/<url-encoded prompt>
 *       ?width=&height=&seed=&model=&nologo=true  →  PNG/JPEG bytes
 *
 * Needs outbound internet. If the host can't reach it, the queue falls back to
 * the offline `test-noise` provider (framework stays verifiable).
 */

const BASE = "https://image.pollinations.ai/prompt/";

export const pollinationsProvider: GenProvider = {
  id: "pollinations",
  kinds: ["image"],
  requiresKey: false,
  label: "Pollinations (free image)",
  note: "Free text→image, no key. Needs outbound internet.",

  async generate(recipe: GenerationRecipe, ctx: GenContext): Promise<GenOutput> {
    const params = recipe.params ?? {};
    const width = numParam(params.width, 1024);
    const height = numParam(params.height, 1024);
    const qs = new URLSearchParams();
    qs.set("width", String(width));
    qs.set("height", String(height));
    qs.set("nologo", "true");
    if (typeof recipe.seed === "number") qs.set("seed", String(recipe.seed));
    if (recipe.model) qs.set("model", recipe.model);
    const url = `${BASE}${encodeURIComponent(recipe.prompt)}?${qs.toString()}`;

    let res: Response;
    try {
      res = await ctx.fetch(url, { headers: { accept: "image/*" } });
    } catch (err) {
      throw new GenProviderError(
        `pollinations unreachable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      throw new GenProviderError(
        `pollinations HTTP ${res.status} ${res.statusText}`,
      );
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length < 100) {
      throw new GenProviderError("pollinations returned an empty/tiny image");
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const { ext, mime } = classify(ct, bytes);
    return { bytes, ext, mime };
  },
};

function numParam(v: unknown, dflt: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : dflt;
}

/** Determine ext/mime from content-type, falling back to magic bytes. */
function classify(ct: string, bytes: Buffer): { ext: string; mime: string } {
  if (ct.includes("jpeg") || ct.includes("jpg")) return { ext: "jpg", mime: "image/jpeg" };
  if (ct.includes("webp")) return { ext: "webp", mime: "image/webp" };
  if (ct.includes("png")) return { ext: "png", mime: "image/png" };
  // Magic bytes.
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { ext: "jpg", mime: "image/jpeg" };
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return { ext: "png", mime: "image/png" };
  return { ext: "png", mime: "image/png" };
}
