import { loadFont as loadAnton } from "@remotion/google-fonts/Anton";
import { loadFont as loadBaloo2 } from "@remotion/google-fonts/Baloo2";
import { loadFont as loadNunito } from "@remotion/google-fonts/Nunito";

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

/** Families available to `fontFamily` on captions and text items. */
export const VIDEO_FONTS = [
  anton.fontFamily,
  baloo2.fontFamily,
  nunito.fontFamily,
] as const;
