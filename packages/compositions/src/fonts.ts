import { loadFont as loadAnton } from "@remotion/google-fonts/Anton";
import { loadFont as loadBaloo2 } from "@remotion/google-fonts/Baloo2";
import { loadFont as loadNunito } from "@remotion/google-fonts/Nunito";
import { loadFont as loadPoppins } from "@remotion/google-fonts/Poppins";
import { loadFont as loadPlayfair } from "@remotion/google-fonts/PlayfairDisplay";

/**
 * Video fonts.
 *
 * `next/font` in the web app only styles the editor chrome — it does nothing
 * for text *inside* the video. So a caption asking for "Anton" silently fell
 * back to a default sans, which is why the house caption styles looked generic.
 *
 * These have to load on BOTH render paths or the export won't match what you
 * previewed: the browser renders <TimelineComposition> directly, while the
 * renderer bundles Root.tsx through @remotion/bundler. Importing this module
 * for its side effect from TimelineComposition covers both, since every path
 * goes through that component.
 *
 * @remotion/google-fonts also tells Remotion to WAIT for the font before
 * capturing a frame (delayRender under the hood). A plain CSS @import would
 * not, so the first frames of a render could rasterise in the fallback face.
 */

// Display face for captions/titles. The plan names Baloo 2 / Nunito Black, but
// every shipped brief and thumbnail uses Anton as the nearest available, so it
// is the de-facto locked face — keep it first.
export const anton = loadAnton();
export const baloo2 = loadBaloo2();
export const nunito = loadNunito();
// Geometric grotesque — the face kinetic-caption reels actually use. Anton is
// condensed and Nunito is rounded-humanist, so neither could stand in for a
// geometric reference style: asking for one silently resolved to Nunito and
// the captions came out visibly softer than the reference they were matching.
export const poppins = loadPoppins();
// A high-contrast serif, carried for its ITALIC: set against a condensed
// grotesque it is the cheapest way to change register mid-video without
// introducing a second layout system.
export const playfair = loadPlayfair();

/** Families available to `fontFamily` on captions and text items. */
export const VIDEO_FONTS = [
  anton.fontFamily,
  baloo2.fontFamily,
  nunito.fontFamily,
  poppins.fontFamily,
  playfair.fontFamily,
] as const;

/* -------------------------------------------------------------------------- */
/* Fallback resolution                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Only Anton, Baloo 2 and Nunito are actually LOADED (above). Everything else
 * a font stack names — Impact, Arial Black, Georgia, Courier New — is a system
 * font that may or may not exist on the machine doing the rendering.
 *
 * That asymmetry is the bug this guards. `ProjectStyle.headingFont` is a CSS
 * stack by contract (style-presets.ts), and `CaptionStyle.fontFamily` accepts
 * any string at all (schema.ts defaults it to "Inter", which is not loaded).
 * On the Windows box someone previews on, `Impact, 'Arial Black', …` resolves
 * to Impact and looks correctly condensed. On a headless Linux render host it
 * resolves to none of them and Chromium substitutes a generic — so the export
 * comes back in a WIDE face and nothing anywhere reports a problem. That is
 * exactly the "captions in a wide fallback instead of the condensed font"
 * failure the render-safety check looks for.
 *
 * The fix is deliberately conservative: APPEND a loaded family to the end of
 * the stack rather than replace what the author asked for. A machine that has
 * Impact still uses Impact; a machine that doesn't now lands on Anton, which
 * has the same condensed character, instead of on whatever the OS picks.
 *
 * Serif, script and monospace stacks are left alone — we have no loaded face in
 * those genres, and their generic keywords (`serif`, `cursive`, `monospace`)
 * always resolve to *something* of the right character, which is the best
 * available answer. Substituting Anton there would be worse than the fallback.
 */

/** Families we have actually loaded, lowercased for matching. */
const LOADED = new Set(VIDEO_FONTS.map((f) => f.toLowerCase()));

/** Faces whose whole point is being narrow — a wide fallback destroys them. */
const CONDENSED_HINTS = [
  "impact",
  "anton",
  "haettenschweiler",
  "arial narrow",
  "oswald",
  "bebas",
  "condensed",
  "compressed",
];

/** Genres we have no loaded face for; their generic keyword is the best answer. */
const LEAVE_ALONE_HINTS = ["serif", "cursive", "script", "mono", "courier", "consolas", "georgia", "times"];

function stackMentions(stack: string, hints: string[]): boolean {
  const lower = stack.toLowerCase();
  return hints.some((h) => lower.includes(h));
}

/**
 * Ensure a font stack ends at a family that is guaranteed to render, picked to
 * match the stack's own character. Idempotent: a stack that already contains a
 * loaded family is returned unchanged.
 */
export function resolveLoadedFamily(stack: string): string {
  const trimmed = (stack ?? "").trim();
  if (!trimmed) return anton.fontFamily;

  // Already guaranteed — either it names a loaded face, or it is one.
  const families = trimmed.split(",").map((f) => f.trim().replace(/^['"]|['"]$/g, "").toLowerCase());
  if (families.some((f) => LOADED.has(f))) return trimmed;

  // `serif` on its own is a genre keyword; `sans-serif` is not, so check the
  // genre hints before the generic-sans case below.
  if (stackMentions(trimmed, LEAVE_ALONE_HINTS) && !trimmed.toLowerCase().includes("sans-serif")) {
    return trimmed;
  }
  if (stackMentions(trimmed, ["serif", "cursive", "mono"]) && !trimmed.toLowerCase().includes("sans-serif")) {
    return trimmed;
  }

  const fallback = stackMentions(trimmed, CONDENSED_HINTS) ? anton.fontFamily : nunito.fontFamily;
  return `${trimmed}, ${fallback}`;
}
