/**
 * Backwards-compatibility shim.
 *
 * The built-in preset library moved to `preset-library` (components) +
 * `preset-registry` (metadata + dispatch) in Wave 6. This module preserves the
 * historical `MOTION_PRESETS` / `PRESET_NAMES` exports so existing imports keep
 * working, now sourced from the registry so they can never drift.
 */

import { PRESET_COMPONENTS, type PresetComponent } from "./preset-library.js";
import { PRESET_NAMES } from "./preset-registry.js";

/** Every preset component keyed by name (registry-backed). */
export const MOTION_PRESETS: Record<string, PresetComponent> = PRESET_COMPONENTS;

export { PRESET_NAMES };
