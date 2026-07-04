import React from "react";
import { useVideoConfig } from "remotion";
import type { ShapeItem } from "@lyra/timeline";

/**
 * SVG shape renderer for rect / ellipse / arrow / line. The SVG viewBox spans
 * the full canvas so shape coordinates read in project pixels; a default shape
 * is drawn centered when explicit points are absent.
 */
export const ShapeItemView: React.FC<{ item: ShapeItem }> = ({ item }) => {
  const { width, height } = useVideoConfig();
  const strokeColor = item.stroke?.color ?? "none";
  const strokeWidth = item.stroke?.width ?? 0;

  // Default box: centered, 40% of canvas.
  const bw = width * 0.4;
  const bh = height * 0.4;
  const cx = width / 2;
  const cy = height / 2;

  let shapeEl: React.ReactNode = null;
  if (item.shape === "rect") {
    shapeEl = (
      <rect
        x={cx - bw / 2}
        y={cy - bh / 2}
        width={bw}
        height={bh}
        fill={item.fill}
        stroke={strokeColor}
        strokeWidth={strokeWidth}
      />
    );
  } else if (item.shape === "ellipse") {
    shapeEl = (
      <ellipse
        cx={cx}
        cy={cy}
        rx={bw / 2}
        ry={bh / 2}
        fill={item.fill}
        stroke={strokeColor}
        strokeWidth={strokeWidth}
      />
    );
  } else if (item.shape === "line" || item.shape === "arrow") {
    const pts = item.points;
    const x1 = pts?.[0]?.x ?? cx - bw / 2;
    const y1 = pts?.[0]?.y ?? cy;
    const x2 = pts?.[1]?.x ?? cx + bw / 2;
    const y2 = pts?.[1]?.y ?? cy;
    const lw = strokeWidth || 6;
    shapeEl = (
      <>
        <line
          x1={x1}
          y1={y1}
          x2={x2}
          y2={y2}
          stroke={item.stroke?.color ?? item.fill}
          strokeWidth={lw}
          markerEnd={item.shape === "arrow" ? "url(#lyra-arrowhead)" : undefined}
        />
      </>
    );
  }

  return (
    <svg
      width="100%"
      height="100%"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      style={{ overflow: "visible" }}
    >
      <defs>
        <marker
          id="lyra-arrowhead"
          markerWidth="10"
          markerHeight="10"
          refX="7"
          refY="3.5"
          orient="auto"
        >
          <polygon
            points="0 0, 10 3.5, 0 7"
            fill={item.stroke?.color ?? item.fill}
          />
        </marker>
      </defs>
      {shapeEl}
    </svg>
  );
};
