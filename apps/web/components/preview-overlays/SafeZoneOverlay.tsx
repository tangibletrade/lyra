"use client";
import * as React from "react";
import type { PlatformDef } from "./platforms";

/**
 * Translucent red occlusion masks + green title-safe rect, drawn over the video
 * rect. Fractions come from the platform def, so this scales with the preview.
 */
export function SafeZoneOverlay({
  def,
  w,
  h,
}: {
  def: PlatformDef;
  w: number;
  h: number;
}): React.ReactElement {
  return (
    <div className="pointer-events-none absolute inset-0">
      {/* red occlusion regions */}
      {def.occlusions.map((o, i) => (
        <div
          key={i}
          className="absolute"
          style={{
            left: o.x * w,
            top: o.y * h,
            width: o.w * w,
            height: o.h * h,
            background: "rgba(239,68,68,0.28)",
            border: "1px solid rgba(239,68,68,0.7)",
          }}
        >
          <span
            className="absolute left-1 top-1 rounded-control bg-danger/85 px-1 py-0.5 font-medium text-ink-0"
            style={{ fontSize: Math.max(8, Math.min(w, h) * 0.022) }}
          >
            {o.label}
          </span>
        </div>
      ))}
      {/* green title-safe rect */}
      <div
        className="absolute"
        style={{
          left: def.titleSafe.x * w,
          top: def.titleSafe.y * h,
          width: def.titleSafe.w * w,
          height: def.titleSafe.h * h,
          border: "2px dashed rgba(34,197,94,0.85)",
          boxShadow: "0 0 0 9999px rgba(0,0,0,0)",
        }}
      >
        <span
          className="absolute left-1 top-1 rounded-control bg-accent-dim px-1 py-0.5 font-medium text-ink-0"
          style={{ fontSize: Math.max(8, Math.min(w, h) * 0.022) }}
        >
          title-safe
        </span>
      </div>
    </div>
  );
}
