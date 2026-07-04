import React from "react";
import type { MotionGraphicItem } from "@lyra/timeline";
import { renderPreset } from "./preset-registry.js";
import { MotionGraphicRuntime } from "./dynamic-mg.js";
import { useLyra, type LyraProjectInfo } from "../lyra-context.js";

/**
 * Renders a motion graphic. Priority (per WAVE5-SPEC.md, extended in Wave 6):
 *   1. `item.code`      -> dynamic runtime (sucrase TSX eval, error-boundaried).
 *   2. `props.preset`   -> a designed preset from PRESET_REGISTRY (renderPreset).
 *   3. neither/unknown  -> a labeled placeholder box.
 *
 * Both the dynamic runtime and the presets read the asset map + project style,
 * which are threaded in via <LyraProvider> from TimelineComposition. On the
 * timeline the ambient provider supplies the style, so renderPreset is called
 * without an explicit ctx (the ambient style wins). If the context is somehow
 * absent (e.g. a preset-only unit render) we degrade to empty assets.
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

  // 2. Named preset (from PRESET_REGISTRY). renderPreset returns null for an
  //    unknown name so we fall through to the placeholder. No ctx passed: the
  //    ambient <LyraProvider> style is what should apply on the timeline.
  const preset = typeof props.preset === "string" ? props.preset : undefined;
  if (preset) {
    const rendered = renderPreset(preset, props);
    if (rendered) return <>{rendered}</>;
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
