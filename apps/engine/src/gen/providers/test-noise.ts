import type { GenProvider, GenContext, GenerationRecipe, GenOutput } from "../types.js";
import { encodePng, mulberry32, hashString } from "./png.js";

/**
 * `test-noise` — an OFFLINE, deterministic image provider. Given the same
 * prompt+seed it emits the same PNG (a prompt-derived gradient with seeded
 * grain), so the generative FRAMEWORK — recipe stamping, regenerate (new seed →
 * different image), variations (N distinct seeds → N distinct images) — is
 * fully verifiable with no network and no ffmpeg. Zero deps (pure zlib).
 *
 * It is also the automatic fallback the queue uses when the default free
 * provider (pollinations) is unreachable from the host, so a sandboxed box
 * still produces a real, valid, on-prompt-ish image on disk.
 */

export const testNoiseProvider: GenProvider = {
  id: "test-noise",
  kinds: ["image"],
  requiresKey: false,
  label: "Offline test image",
  note: "Deterministic prompt→gradient PNG. No network. For offline verification / fallback.",

  async generate(recipe: GenerationRecipe, _ctx: GenContext): Promise<GenOutput> {
    void _ctx;
    const params = recipe.params ?? {};
    const width = clampDim(params.width, 512);
    const height = clampDim(params.height, 512);
    const seed = (recipe.seed ?? 0) >>> 0;

    // Derive a palette from the prompt so the image is deterministically tied to
    // WHAT was asked, and a grain field from the seed so reseeds visibly differ.
    const ph = hashString(recipe.prompt.toLowerCase().trim());
    const c1 = paletteColor(ph);
    const c2 = paletteColor(ph ^ 0x9e3779b9);
    const rng = mulberry32((seed ^ ph) >>> 0);

    const rgb = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      const ty = y / (height - 1);
      for (let x = 0; x < width; x++) {
        const tx = x / (width - 1);
        // Diagonal gradient between the two prompt colors + seeded grain.
        const t = (tx + ty) / 2;
        const grain = (rng() - 0.5) * 40;
        const i = (y * width + x) * 3;
        rgb[i] = clampByte(lerp(c1[0], c2[0], t) + grain);
        rgb[i + 1] = clampByte(lerp(c1[1], c2[1], t) + grain);
        rgb[i + 2] = clampByte(lerp(c1[2], c2[2], t) + grain);
      }
    }
    const bytes = encodePng(width, height, rgb);
    return { bytes, ext: "png", mime: "image/png" };
  },
};

function clampDim(v: unknown, dflt: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(2048, Math.max(16, Math.round(n)));
}
function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function paletteColor(h: number): [number, number, number] {
  return [(h >>> 0) & 0xff, (h >>> 8) & 0xff, (h >>> 16) & 0xff];
}
