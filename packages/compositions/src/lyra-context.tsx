import React from "react";
import type { AssetRef } from "./types.js";

/**
 * Shared runtime context threaded from <TimelineComposition> down to every item
 * view. Carries the asset map and the project's optional style so that:
 *   - dynamic motion graphics get a `Lyra` scope object ({assets, project, style,
 *     AssetVideo, AssetImg}),
 *   - text / caption / preset views can fall back to project.style fonts/colors.
 *
 * TODO(wave5): once Agent A exports `ProjectStyle` / `Project.style` from
 * @lyra/timeline, replace the local structural `LyraProjectStyle` type below
 * with the timeline export. The shapes are identical (see WAVE5-SPEC.md shared
 * schema block).
 */

/** Structural mirror of the timeline `ProjectStyle` (see WAVE5-SPEC.md). */
export interface LyraProjectStyle {
  name: string;
  headingFont: string;
  bodyFont: string;
  colors: {
    background: string;
    text: string;
    accent: string;
    captionHighlight: string;
  };
  captionTemplate?: string;
}

/** Minimal project shape the runtime needs (avoids a hard timeline dep here). */
export interface LyraProjectInfo {
  id: string;
  name: string;
  fps: number;
  width: number;
  height: number;
  style?: LyraProjectStyle;
}

export interface LyraRuntime {
  assets: Record<string, AssetRef>;
  project: LyraProjectInfo;
  style?: LyraProjectStyle;
}

const LyraCtx = React.createContext<LyraRuntime | null>(null);

export const LyraProvider: React.FC<{
  value: LyraRuntime;
  children: React.ReactNode;
}> = ({ value, children }) => (
  <LyraCtx.Provider value={value}>{children}</LyraCtx.Provider>
);

/** Read the runtime context. Returns null outside a provider (defensive). */
export function useLyra(): LyraRuntime | null {
  return React.useContext(LyraCtx);
}

/** Read only the active project style, if any. */
export function useProjectStyle(): LyraProjectStyle | undefined {
  return React.useContext(LyraCtx)?.style;
}
