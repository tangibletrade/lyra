import React from "react";
import type { MotionGraphicItem } from "@lyra/timeline";
import { MOTION_PRESETS } from "./motion-presets.js";

/**
 * Renders a motion graphic. v1 resolves `props.preset` against a registry of
 * built-in preset components. If the preset is unknown (or absent) but a `code`
 * field is present, we render a labeled placeholder box — dynamic code eval
 * arrives in a later wave.
 */
export const MotionGraphicItemView: React.FC<{ item: MotionGraphicItem }> = ({
  item,
}) => {
  const props = (item.props ?? {}) as Record<string, unknown>;
  const preset = typeof props.preset === "string" ? props.preset : undefined;
  const Comp = preset ? MOTION_PRESETS[preset] : undefined;

  if (Comp) {
    return (
      <div style={{ position: "absolute", inset: 0 }}>
        <Comp props={props} />
      </div>
    );
  }

  // Unknown / code-only: labeled placeholder.
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <div
        style={{
          padding: "24px 32px",
          border: "2px dashed #8b5cf6",
          borderRadius: 12,
          background: "rgba(20,20,26,0.85)",
          color: "#c9c9d4",
          fontFamily: "monospace",
          fontSize: 22,
          textAlign: "center",
          maxWidth: "60%",
        }}
      >
        <div style={{ color: "#8b5cf6", fontWeight: 800, marginBottom: 8 }}>
          Motion Graphic
        </div>
        {preset
          ? `unknown preset: "${preset}"`
          : item.code
            ? "custom code (eval coming soon)"
            : "no preset set"}
      </div>
    </div>
  );
};
