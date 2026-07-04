/**
 * @lyra/compositions — Remotion composition that interprets timeline JSON.
 *
 * Placeholder for Wave 1+. The real work (TimelineComposition.tsx, per-item
 * components, effect filters) lands with the editor + export phases. For now
 * we re-export timeline types so downstream imports resolve, and expose the
 * intended Remotion composition id/dimensions contract.
 */

import type { Project } from "@lyra/timeline";
import { projectDuration } from "@lyra/timeline";

export const TIMELINE_COMPOSITION_ID = "Timeline";

export interface TimelineCompositionProps {
  project: Project;
}

/** Duration in frames Remotion should render for a given project. */
export function durationInFrames(project: Project): number {
  return Math.max(1, Math.ceil(projectDuration(project) * project.fps));
}

export type { Project };
