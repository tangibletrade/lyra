import { z } from "zod";
import {
  guard,
  jsonContent,
  resolveProjectId,
  contextLite,
  type ToolResult,
} from "./helpers.js";
import {
  listCheckpoints as listCheckpointsSvc,
  createCheckpoint,
  restoreCheckpoint as restoreCheckpointSvc,
} from "../services/checkpoints.js";

/**
 * Wave 7F checkpoint MCP tools, in their own module so Agent E's tool-registry
 * refactor of `tools.ts` can wire them in without merge conflicts.
 *
 * `registerCheckpointTools(register, deps)` is transport-agnostic: `register`
 * receives (name, description, inputSchema, handler) — the same raw pieces a
 * `ToolDef` carries — so the caller can push a ToolDef, call
 * `server.registerTool(name, {description, inputSchema}, handler)`, or feed a
 * chat-loop registry. Handlers go through the shared checkpoint service, so an
 * MCP restore is byte-identical to a REST restore (same WS broadcast).
 */

/** Matches ToolDef.handler in tools.ts (permissive MCP content union). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type CheckpointToolHandler = (args: any) => Promise<ToolResult>;

/** The registration callback shape (raw ToolDef fields, uncoupled from MCP). */
export type RegisterCheckpointTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: CheckpointToolHandler,
) => void;

/** Reserved for future injection (kept for signature stability with tools.ts). */
export interface CheckpointToolDeps {
  [k: string]: unknown;
}

const projectIdParam = {
  projectId: z
    .string()
    .optional()
    .describe(
      "Target project id. Optional — falls back to the openProject active project, or the sole project if only one exists.",
    ),
};

export function registerCheckpointTools(
  register: RegisterCheckpointTool,
  _deps: CheckpointToolDeps = {},
): void {
  void _deps;

  register(
    "saveCheckpoint",
    "Save a MANUAL checkpoint (a durable named snapshot of the whole project doc). Checkpoints survive engine restarts — they are the durable history layer on top of in-memory undo. Use before risky multi-step edits so you can restoreCheckpoint back.",
    {
      ...projectIdParam,
      name: z
        .string()
        .optional()
        .describe('Checkpoint label, e.g. "Before rough cut". Defaults to "Manual save".'),
    },
    async (args: { projectId?: string; name?: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const checkpoint = await createCheckpoint(pid, args.name);
        if (!checkpoint) throw new Error(`NOT_FOUND: Project not found: ${pid}`);
        return jsonContent({
          checkpoint,
          summary: `Saved checkpoint "${checkpoint.name}" (${checkpoint.id}) at version ${checkpoint.version}`,
        });
      }),
  );

  register(
    "listCheckpoints",
    "List a project's checkpoints (id, name, version, auto flag, createdAt), newest first. Manual saves have auto=false; the engine also auto-checkpoints every ~20 ops (auto=true, pruned to the newest 50). Use the ids with restoreCheckpoint.",
    { ...projectIdParam },
    async (args: { projectId?: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const checkpoints = await listCheckpointsSvc(pid);
        return jsonContent({ projectId: pid, checkpoints, count: checkpoints.length });
      }),
  );

  register(
    "restoreCheckpoint",
    "Restore the project to a checkpoint. The CURRENT state is auto-checkpointed first (\"Before restore\"), so a restore is always reversible. Replaces the doc, bumps the version, and updates any open editor live.",
    {
      ...projectIdParam,
      checkpointId: z
        .string()
        .describe("Checkpoint id (chk_...) from listCheckpoints or saveCheckpoint."),
    },
    async (args: { projectId?: string; checkpointId: string }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const res = await restoreCheckpointSvc(pid, args.checkpointId, {
          kind: "mcp",
          label: "restoreCheckpoint",
        });
        return jsonContent({
          version: res.version,
          summary: `Restored checkpoint ${args.checkpointId}; pre-restore state saved as ${res.preRestoreCheckpoint.id}`,
          preRestoreCheckpoint: res.preRestoreCheckpoint,
          contextLite: contextLite(res.project),
        });
      }),
  );
}
