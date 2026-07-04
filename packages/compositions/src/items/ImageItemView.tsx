import React from "react";
import { Img } from "remotion";
import type { ImageItem } from "@lyra/timeline";
import type { AssetRef } from "../types.js";
import { MissingAsset } from "./VideoItemView.js";

export const ImageItemView: React.FC<{
  item: ImageItem;
  asset: AssetRef | undefined;
}> = ({ item, asset }) => {
  if (!asset) return <MissingAsset id={item.assetId} />;
  return (
    <Img
      src={asset.src}
      style={{ width: "100%", height: "100%", objectFit: "contain" }}
    />
  );
};
