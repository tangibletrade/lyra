/**
 * @lyra/compositions — the Remotion composition that interprets a Project JSON
 * document. Isomorphic: powers the in-browser @remotion/player preview and the
 * server-side @remotion/renderer export identically.
 */

import type { Project } from "@lyra/timeline";
import { projectDuration } from "@lyra/timeline";

export { TimelineComposition } from "./TimelineComposition.js";
export { VIDEO_FONTS } from "./fonts.js";
export { RenderItem } from "./render-item.js";
export { RemotionRoot } from "./Root.js";
export { MOTION_PRESETS } from "./items/motion-presets.js";
export {
  PRESET_REGISTRY,
  PRESET_NAMES,
  renderPreset,
  getPresetDef,
  presetsByCategory,
} from "./items/preset-registry.js";
export type {
  PresetDef,
  PresetCategory,
  PresetRenderCtx,
} from "./items/preset-registry.js";
export { PRESET_COMPONENTS } from "./items/preset-library.js";
export { applyEffects } from "./effects/apply.js";
export {
  transitionStyleAt,
  itemTransition,
  outExtendSeconds,
} from "./transitions.js";
export * from "./items/index.js";
export type { AssetRef, TimelineCompositionProps } from "./types.js";

// Dynamic motion-graphic runtime (Wave 5).
export {
  compileMotionGraphic,
  MotionGraphicRuntime,
  MotionGraphicErrorBoundary,
  ErrorPlaceholder,
} from "./items/dynamic-mg.js";
export type {
  CompileResult,
  MotionGraphicFactory,
  LyraScope,
  UserMotionComponent,
} from "./items/dynamic-mg.js";
export {
  LyraProvider,
  useLyra,
  useProjectStyle,
} from "./lyra-context.js";
export type {
  LyraRuntime,
  LyraProjectInfo,
  LyraProjectStyle,
} from "./lyra-context.js";

export const TIMELINE_COMPOSITION_ID = "Timeline";

/** Duration in frames Remotion should render for a given project (min 1s). */
export function durationInFrames(project: Project): number {
  return Math.max(
    Math.round(project.fps),
    Math.round(projectDuration(project) * project.fps),
  );
}

export type { Project };
