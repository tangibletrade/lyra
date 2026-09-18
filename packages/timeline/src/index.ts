/**
 * @lyra/timeline — the core timeline document model, pure mutation ops,
 * query/serialization, keyframe animation math, and the effect registry.
 *
 * Zero runtime deps beyond `zod` and `nanoid`. Consumed by the engine
 * (in-process op execution) and the Remotion compositions (rendering).
 */

export * from "./schema.js";
export * from "./layout.js";
export * from "./ops.js";
export * from "./diagnose.js";
export * from "./render-cache.js";
export * from "./anchors.js";
export * from "./camera-moves.js";
export * from "./query.js";
export * from "./rects.js";
export * from "./animation.js";
export * from "./effects-registry.js";
export * from "./caption-templates.js";
export * from "./caption-emphasis.js";
export * from "./style-presets.js";
export * from "./template-presets.js";
