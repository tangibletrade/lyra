import React from "react";
import type { TextItem } from "@lyra/timeline";
import { useProjectStyle } from "../lyra-context.js";
import { resolveTextStyle } from "../style-apply.js";

/**
 * Styled text block. The item is centered in the canvas by RenderItem; here we
 * render the text box with font, fill, stroke, alignment, and optional
 * background chip. When the item's font/fill are at their schema defaults and a
 * project style is active, we fall back to the style's fonts/colors (heading
 * font for titles, fontSize >= 64).
 */
export const TextItemView: React.FC<{ item: TextItem }> = ({ item }) => {
  const stroke = item.stroke;
  const bg = item.background;
  const projectStyle = useProjectStyle();
  const { fontFamily, fill } = resolveTextStyle(item, projectStyle);

  const textStyle: React.CSSProperties = {
    fontFamily,
    fontSize: item.fontSize,
    color: fill,
    textAlign: item.align,
    lineHeight: 1.15,
    whiteSpace: "pre-wrap",
    margin: 0,
    padding: bg ? bg.padding : 0,
    borderRadius: bg ? bg.radius : 0,
    background: bg ? bg.color : undefined,
    // Text stroke via -webkit-text-stroke (works in Chromium / Remotion).
    WebkitTextStrokeWidth: stroke ? stroke.width : undefined,
    WebkitTextStrokeColor: stroke ? stroke.color : undefined,
    // Paint fill over the stroke.
    paintOrder: "stroke fill" as unknown as React.CSSProperties["paintOrder"],
  };

  const justify =
    item.align === "left"
      ? "flex-start"
      : item.align === "right"
        ? "flex-end"
        : "center";

  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: justify,
      }}
    >
      <div style={textStyle}>{item.text}</div>
    </div>
  );
};
