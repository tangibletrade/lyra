/**
 * Shared Chromium options for @remotion/renderer (selectComposition /
 * renderMedia / renderStill).
 *
 * On this Windows host the hardware/ANGLE GL backend crashes the GPU process
 * ("Exiting GPU process due to errors during initialization" -> "Target
 * closed"), which aborts the whole render. Forcing the `swiftshader` software
 * GL backend keeps Chromium alive and renders deterministically. This is also
 * Remotion's recommended backend for headless/CI/server rendering.
 */
export const CHROMIUM_OPTIONS = {
  gl: "swiftshader",
} as const;
