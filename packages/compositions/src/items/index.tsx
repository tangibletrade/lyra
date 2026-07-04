import React from "react";
import type { Item } from "@lyra/timeline";
import type { AssetRef } from "../types.js";
import { VideoItemView } from "./VideoItemView.js";
import { AudioItemView } from "./AudioItemView.js";
import { ImageItemView } from "./ImageItemView.js";
import { TextItemView } from "./TextItemView.js";
import { ShapeItemView } from "./ShapeItemView.js";
import { CaptionItemView } from "./CaptionItemView.js";
import { MotionGraphicItemView } from "./MotionGraphicItemView.js";

/** Dispatch an item to its concrete view. */
export const ItemContent: React.FC<{
  item: Item;
  assets: Record<string, AssetRef>;
}> = ({ item, assets }) => {
  switch (item.type) {
    case "video":
      return <VideoItemView item={item} asset={assets[item.assetId]} />;
    case "audio":
      return <AudioItemView item={item} asset={assets[item.assetId]} />;
    case "image":
      return <ImageItemView item={item} asset={assets[item.assetId]} />;
    case "text":
      return <TextItemView item={item} />;
    case "shape":
      return <ShapeItemView item={item} />;
    case "caption":
      return <CaptionItemView item={item} />;
    case "motionGraphic":
      return <MotionGraphicItemView item={item} />;
    default:
      return null;
  }
};

export {
  VideoItemView,
  AudioItemView,
  ImageItemView,
  TextItemView,
  ShapeItemView,
  CaptionItemView,
  MotionGraphicItemView,
};
