import React from "react";
import type { MotionGraphicItem } from "@lyra/timeline";
import { MOTION_PRESETS } from "./motion-presets.js";
import { MotionGraphicRuntime } from "./dynamic-mg.js";
import { useLyra, type LyraProjectInfo } from "../lyra-context.js";

/**
 * Renders a motion graphic. Priority (per WAVE5-SPEC.md):
 *   1. `item.code`      -> dynamic runtime (sucrase TSX eval, error-boundaried).
 *   2. `props.preset`   -> one of the 6 built-in preset components.
 *   3. neither          -> a labeled placeholder box.
 *
 * The dynamic runtime needs the asset map + project style, which are threaded in
 * via <LyraProvider> from TimelineComposition. If the context is somehow absent
 * (e.g. a preset-only unit render) we degrade to empty assets.
 */
const FALLBACK_PROJECT: LyraProjectInfo = {
  id: "preview",
  name: "Preview",
  fps: 30,
  width: 1920,
  height: 1080,
};

export const MotionGraphicItemView: React.FC<{ item: MotionGraphicItem }> = ({
  item,
}) => {
  const lyra = useLyra();
  const props = (item.props ?? {}) as Record<string, unknown>;

  // 1. Dynamic code takes priority.
  if (typeof item.code === "string" && item.code.trim().length > 0) {
    return (
      <MotionGraphicRuntime
        itemId={item.id}
        code={item.code}
        props={props}
        assets={lyra?.assets ?? {}}
        project={lyra?.project ?? FALLBACK_PROJECT}
        style={lyra?.style}
      />
    );
  }

  // 2. Named preset.
  const preset = typeof props.preset === "string" ? props.preset : undefined;
  const Comp = preset ? MOTION_PRESETS[preset] : undefined;
  if (Comp) {
    return (
      <div style={{ position: "absolute", inset: 0 }}>
        <Comp props={props} />
      </div>
    );
  }

  // 3. Placeholder (unknown preset or nothing set).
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
        {preset ? `unknown preset: "${preset}"` : "no preset or code set"}
      </div>
    </div>
  );
};
