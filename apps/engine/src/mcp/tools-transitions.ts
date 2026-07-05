import { z } from "zod";
import {
  guard,
  resolveProjectId,
  loadProject,
  mutationResult,
  type ToolResult,
} from "./helpers.js";
import { applyOps } from "../services/apply-ops.js";
import { currentMutationSourceKind } from "./mutation-context.js";

/**
 * Wave 16-Q1 transitions MCP tool, in its own optional module (loaded by
 * `tools.ts` via `loadOptionalToolModules`, same flat-register pattern as the
 * reframe/beats/stock modules).
 *
 *   setTransition — set (or clear) a first-class boundary transition on a
 *                   visual item's IN (head) or OUT (tail) edge. Goes through the
 *                   shared `applyOps` service (same path REST + chat use) so the
 *                   WS broadcast fires and the editor updates live. The
 *                   compositions layer renders each kind (crossfade blends with
 *                   the neighbouring clip; the rest animate against the canvas).
 */

const TRANSITION_KINDS = [
  "crossfade",
  "fade-black",
  "wipe-left",
  "wipe-right",
  "push-up",
  "blur",
] as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TransitionToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterTransitionTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: TransitionToolHandler,
) => void;

export interface TransitionToolDeps {
  [k: string]: unknown;
}

const projectIdParam = {
  projectId: z
    .string()
    .optional()
    .describe(
      "Target project id. Optional — falls back to the active project, or the sole project if only one exists.",
    ),
};

export function registerTransitionTools(
  register: RegisterTransitionTool,
  _deps: TransitionToolDeps = {},
): void {
  void _deps;

  register(
    "setTransition",
    `Set or clear a boundary TRANSITION on a visual item's edge. edge:"in" animates the item head (its start), "out" the item tail (its end). kind is one of ${TRANSITION_KINDS.join(", ")}; duration is seconds (default 0.5). Pass kind:null to CLEAR that edge. A "crossfade" OUT cross-dissolves with the next abutting clip (the outgoing clip lingers over the incoming one); fade-black/wipe-left/wipe-right/push-up/blur animate against the canvas within the item's own window. Additive — only the targeted edge changes. Video/image/text/shape/caption/motionGraphic only (not audio). Tip: for a smooth cut between two clips, set transitionOut:crossfade on the earlier clip and (optionally) transitionIn:crossfade on the later one.`,
    {
      ...projectIdParam,
      itemId: z.string(),
      edge: z.enum(["in", "out"]),
      kind: z
        .union([z.enum(TRANSITION_KINDS), z.null()])
        .describe("Transition kind, or null to clear the edge."),
      duration: z
        .number()
        .positive()
        .optional()
        .describe("Transition length in seconds (default 0.5)."),
    },
    async (args: {
      projectId?: string;
      itemId: string;
      edge: "in" | "out";
      kind: (typeof TRANSITION_KINDS)[number] | null;
      duration?: number;
    }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const transition =
          args.kind === null
            ? null
            : { kind: args.kind, duration: args.duration ?? 0.5 };
        const { project, version } = await applyOps(
          pid,
          [
            {
              op: "setTransition",
              args: { itemId: args.itemId, edge: args.edge, transition },
            },
          ],
          {
            source: { kind: currentMutationSourceKind(), label: "setTransition" },
          },
        );
        const summary =
          args.kind === null
            ? `Cleared ${args.edge} transition on ${args.itemId}.`
            : `Set ${args.kind} (${args.duration ?? 0.5}s) on ${args.itemId} ${args.edge} edge.`;
        return mutationResult(project, version, summary, [args.itemId]);
      }),
  );
}
