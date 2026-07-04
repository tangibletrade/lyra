import type { EngineAsset } from "./engine-client";

/**
 * Build the `item` payload for the `addItem` op from an asset. The engine
 * auto-assigns id/trackId (per ops.ts addItem), so we only supply the shape.
 * Duration defaults to the asset duration (or 5s for images/unknown).
 */
export function itemFromAsset(
  asset: EngineAsset,
  atStart: number,
): { item: Record<string, unknown> } {
  const dur = asset.duration && asset.duration > 0 ? asset.duration : 5;
  const start = Math.max(0, atStart);

  if (asset.kind === "video") {
    return {
      item: {
        type: "video",
        assetId: asset.id,
        start,
        end: start + dur,
        trimStart: 0,
        trimEnd: dur,
      },
    };
  }
  if (asset.kind === "audio") {
    return {
      item: {
        type: "audio",
        assetId: asset.id,
        start,
        end: start + dur,
        trimStart: 0,
        trimEnd: dur,
      },
    };
  }
  // image
  return {
    item: {
      type: "image",
      assetId: asset.id,
      start,
      end: start + 5,
    },
  };
}

/** A default text item at the playhead. */
export function newTextItem(atStart: number): { item: Record<string, unknown> } {
  const start = Math.max(0, atStart);
  return {
    item: {
      type: "text",
      text: "New text",
      start,
      end: start + 3,
    },
  };
}
