import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

/**
 * Central path constants. `data/` lives at the repo root
 * (../../../data relative to apps/engine/src).
 */
const __dirname = dirname(fileURLToPath(import.meta.url));

export const DATA_DIR = resolve(__dirname, "../../../data");
export const MEDIA_DIR = resolve(DATA_DIR, "media");
export const MODELS_DIR = resolve(DATA_DIR, "models");
export const RENDERS_DIR = resolve(DATA_DIR, "renders");
/** Wave 17: first-class meme SFX library, served via /media/sfx/*. */
export const SFX_DIR = resolve(DATA_DIR, "sfx");

export const PORT = Number(process.env.PORT ?? 3333);
