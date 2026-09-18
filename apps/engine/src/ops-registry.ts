import * as timeline from "@lyra/timeline";
import { OpError, Project } from "@lyra/timeline";
import { OP_ARG_KEYS } from "./op-arg-keys.js";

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
  "rippleGap",
  "detachAudio",
  "applyCameraMove",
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

/**
 * Fail loudly on an argument the op does not read.
 *
 * Ops take `unknown` and destructure what they recognise, so a misnamed key is
 * a SUCCESSFUL no-op: the call returns 200, the document version increments,
 * and nothing changes. That is far worse than an error — it looks like the edit
 * worked. Seen twice in one session: `writeEffects` sent an `effects` array
 * (it takes add/update/remove) wrote nothing, and an import sent `dir`
 * instead of `path` and pulled in the whole tree.
 *
 * Ops with no entry in the table are skipped rather than guessed at.
 */
function rejectUnknownArgs(op: string, args: unknown): void {
  const allowed = OP_ARG_KEYS[op];
  if (!allowed || !args || typeof args !== "object" || Array.isArray(args)) return;
  const unknown = Object.keys(args as Record<string, unknown>).filter((k) => !allowed.includes(k));
  if (unknown.length === 0) return;
  throw new OpError(
    "INVALID_ARGS",
    `${op}: unknown argument${unknown.length > 1 ? "s" : ""} ${unknown.map((k) => `"${k}"`).join(", ")}. ` +
      `Accepted: ${allowed.join(", ")}.`,
  );
}

/** Apply one op to a project. Throws OpError for op-level failures. */
export function applyOp(project: Project, op: string, args: unknown): Project {
  const fn = registry[op];
  if (!fn) {
    // Should be guarded by isKnownOp before calling, but be safe.
    throw new OpError("INVALID_ARGS", `Unknown op: ${op}`);
  }
  rejectUnknownArgs(op, args);
  // consolidateTracks takes (project) only; passing extra arg is harmless.
  return fn(project, args ?? {});
}

export { OpError };
