import { bundle } from "@remotion/bundler";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readdirSync, statSync, existsSync } from "node:fs";
import { RENDERS_DIR } from "../paths.js";

/**
 * Bundles the @lyra/compositions Remotion entry ONCE (lazily) and caches the
 * resulting serveUrl in module state + on disk under data/renders/bundle/.
 *
 * The compositions package imports `@lyra/timeline` (raw TS via workspace
 * symlink) and uses ESM `.js` specifiers that actually resolve to `.ts`/`.tsx`
 * sources (Next resolves these via extensionAlias). @remotion/bundler uses
 * webpack under the hood, so we add a webpackOverride setting
 * `resolve.extensionAlias = {".js": [".ts", ".tsx", ".js"]}` so those specifiers
 * resolve during the bundle.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));

// apps/engine/src/render -> ../../../../packages/compositions/src/entry.ts
const ENTRY_POINT = resolve(
  __dirname,
  "../../../../packages/compositions/src/entry.ts",
);

const COMPOSITIONS_SRC = resolve(
  __dirname,
  "../../../../packages/compositions/src",
);

const BUNDLE_OUT_DIR = resolve(RENDERS_DIR, "bundle");

interface BundleCache {
  serveUrl: string;
  builtAt: number;
}

let cache: BundleCache | null = null;
let inFlight: Promise<string> | null = null;

/** Recursively find the newest mtime under a directory. */
function newestMtime(dir: string): number {
  let newest = 0;
  const walk = (d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = resolve(d, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else newest = Math.max(newest, st.mtimeMs);
    }
  };
  walk(dir);
  return newest;
}

/** Drop the in-memory (and effectively on-disk) bundle so the next call rebuilds. */
export function invalidateBundle(): void {
  cache = null;
}

/**
 * Return the serveUrl for the bundled Remotion project, bundling if needed.
 * Re-bundles when compositions sources are newer than the cached bundle.
 * Concurrent callers share a single in-flight bundle.
 */
export async function getServeUrl(): Promise<string> {
  const srcMtime = newestMtime(COMPOSITIONS_SRC);

  if (cache && cache.builtAt >= srcMtime && existsSync(BUNDLE_OUT_DIR)) {
    return cache.serveUrl;
  }

  if (inFlight) return inFlight;

  inFlight = (async () => {
    const startedAt = Date.now();
    const serveUrl = await bundle({
      entryPoint: ENTRY_POINT,
      outDir: BUNDLE_OUT_DIR,
      // eslint-disable-next-line no-console
      onProgress: (p) => {
        if (p === 100 || p % 25 === 0) {
          // eslint-disable-next-line no-console
          console.log(`[lyra-render] bundling ${p}%`);
        }
      },
      webpackOverride: (config) => ({
        ...config,
        resolve: {
          ...config.resolve,
          extensionAlias: {
            ...(config.resolve?.extensionAlias ?? {}),
            ".js": [".ts", ".tsx", ".js"],
            ".jsx": [".tsx", ".jsx"],
          },
        },
      }),
    });
    cache = { serveUrl, builtAt: startedAt };
    // eslint-disable-next-line no-console
    console.log(
      `[lyra-render] bundle ready in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
    );
    return serveUrl;
  })();

  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}
