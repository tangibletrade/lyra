import * as timeline from "@lyra/timeline";
import { OpError, Project } from "@lyra/timeline";

/**
 * Whitelist of timeline mutation ops exposed via `/api/projects/:id/ops`.
 * Each maps a public op name to the exported pure function `(project, args) =>
 * project`. `consolidateTracks` takes only `(project)`; it ignores args.
 *
 * Names mirror CONTRACT.md exactly.
 */

type OpFn = (project: Project, args: unknown) => Project;

const WHITELIST = [
  "addItem",
  "moveItem",
  "splitItem",
  "trimItem",
  "slipItem",
  "deleteItems",
  "rippleDeleteItems",
  "rippleInsertGap",
  "cloneItem",
  "editItemProperties",
  "setTransform",
  "setLayout",
  "writeKeyframes",
  "writeEffects",
  "setMask",
  "removeMask",
  "setTimeRemap",
  "setVolume",
  "consolidateTracks",
  "resizeCanvas",
  "setCaptionItems",
  "addTrack",
  "setTrackProps",
  "removeRanges",
  "setReferenceVideo",
  "setProjectStyle",
  "setBlendMode",
  "setTransition",
  "setProjectPersona",
  "setProjectBrandKit",
  "addMarker",
  "renameMarker",
  "moveMarker",
  "deleteMarker",
] as const;

export type OpName = (typeof WHITELIST)[number];

const registry: Record<string, OpFn> = {};
for (const name of WHITELIST) {
  const fn = (timeline as Record<string, unknown>)[name];
  if (typeof fn === "function") {
    registry[name] = fn as OpFn;
  }
}

export function isKnownOp(name: string): name is OpName {
  return name in registry;
}

/** Apply one op to a project. Throws OpError for op-level failures. */
export function applyOp(project: Project, op: string, args: unknown): Project {
  const fn = registry[op];
  if (!fn) {
    // Should be guarded by isKnownOp before calling, but be safe.
    throw new OpError("INVALID_ARGS", `Unknown op: ${op}`);
  }
  // consolidateTracks takes (project) only; passing extra arg is harmless.
  return fn(project, args ?? {});
}

export { OpError };
