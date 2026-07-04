import React from "react";
import { Composition } from "remotion";
import { projectDuration, emptyProject } from "@lyra/timeline";
import type { Project } from "@lyra/timeline";
import { TimelineComposition } from "./TimelineComposition.js";
import type { AssetRef } from "./types.js";

/**
 * Remotion root. `calculateMetadata` derives dimensions/fps/duration from the
 * incoming project so the same registered composition serves any project. Used
 * by the Wave 2b renderer (which selects composition id "Timeline" and passes
 * inputProps). The browser Player does not use this root — it renders
 * <TimelineComposition> directly.
 */

const DEFAULT_PROJECT: Project = emptyProject("preview", "Preview");

export interface RootInputProps {
  project: Project;
  assets: Record<string, AssetRef>;
}

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="Timeline"
      component={TimelineComposition as React.FC<Record<string, unknown>>}
      // Fallbacks; overridden by calculateMetadata from inputProps.
      durationInFrames={30}
      fps={30}
      width={1920}
      height={1080}
      defaultProps={
        {
          project: DEFAULT_PROJECT,
          assets: {},
        } as unknown as Record<string, unknown>
      }
      calculateMetadata={({ props }) => {
        const p = (props as unknown as RootInputProps).project;
        const fps = p?.fps ?? 30;
        const durationSec = p ? projectDuration(p) : 0;
        return {
          durationInFrames: Math.max(1, Math.round(Math.max(1, durationSec) * fps)),
          fps,
          width: p?.width ?? 1920,
          height: p?.height ?? 1080,
        };
      }}
    />
  );
};
