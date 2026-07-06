import type { GenProvider, GenKind } from "../types.js";
import { pollinationsProvider } from "./pollinations.js";
import { openaiImageProvider } from "./openai-image.js";
import { replicateProvider } from "./replicate.js";
import { testNoiseProvider } from "./test-noise.js";

/**
 * The provider registry. Order matters: `pollinations` is FIRST so it is the
 * default (free, keyless). `test-noise` is the offline fallback the queue swaps
 * in when pollinations is unreachable (kept last / hidden from the default
 * picker unless explicitly requested).
 */

export const GEN_PROVIDERS: GenProvider[] = [
  pollinationsProvider,
  openaiImageProvider,
  replicateProvider,
  testNoiseProvider,
];

/** The default provider id (free, keyless). */
export const DEFAULT_PROVIDER_ID = pollinationsProvider.id;

/** The offline fallback used when the default provider can't reach the net. */
export const FALLBACK_PROVIDER_ID = testNoiseProvider.id;

export function getProvider(id: string): GenProvider | undefined {
  return GEN_PROVIDERS.find((p) => p.id === id);
}

/** Pick the default provider that can produce `kind`. */
export function defaultProviderFor(kind: GenKind): GenProvider {
  const dflt = getProvider(DEFAULT_PROVIDER_ID);
  if (dflt && dflt.kinds.includes(kind)) return dflt;
  const any = GEN_PROVIDERS.find((p) => !p.requiresKey && p.kinds.includes(kind));
  return any ?? testNoiseProvider;
}

export {
  pollinationsProvider,
  openaiImageProvider,
  replicateProvider,
  testNoiseProvider,
};
