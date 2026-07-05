import type { AssetRef } from "@lyra/compositions";
import type { EngineAsset } from "./engine-client";
import { absoluteUrl } from "./config";

/** Build the AssetRef map the composition needs (prefers proxy, absolute URLs). */
export function buildAssetMap(
  assets: EngineAsset[],
): Record<string, AssetRef> {
  const map: Record<string, AssetRef> = {};
  for (const a of assets) {
    const src = absoluteUrl(a.proxyUrl ?? a.originalUrl);
    if (!src) continue;
    map[a.id] = {
      src,
      width: a.width,
      height: a.height,
      duration: a.duration,
      kind: a.kind,
      // Wave 15-P1: cleaned-up variant so preview honors item.useFixedAudio too.
      audioFixedSrc: a.audioFixedUrl
        ? absoluteUrl(a.audioFixedUrl) ?? undefined
        : undefined,
    };
  }
  return map;
}

export function findAsset(
  assets: EngineAsset[],
  id: string,
): EngineAsset | undefined {
  return assets.find((a) => a.id === id);
}
