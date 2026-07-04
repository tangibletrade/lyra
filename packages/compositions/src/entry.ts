import { registerRoot } from "remotion";
import { RemotionRoot } from "./Root.js";

/**
 * Remotion entry point for the Wave 2b renderer (bundle target). Calling
 * registerRoot here lets @remotion/bundler pick up the "Timeline" composition.
 */
registerRoot(RemotionRoot);
