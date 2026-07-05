import { z } from "zod";
import { guard, jsonContent, resolveProjectId, type ToolResult } from "./helpers.js";
import { listAssets } from "../db/repo.js";
import { startRun } from "../farm/orchestrator.js";
import { getRun, listRuns, listClips } from "../farm/runs.js";

/**
 * Wave 18 — Clip Farm MCP tools (optional module, flat-register pattern):
 *   runClipFarm   — mine footage + assemble finished clips per persona
 *   getFarmStatus — a run's status + per-clip progress
 *   listFarmClips — the clips of a run (or the latest run)
 *
 * So you can just tell Claude "farm this footage for got2eat".
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FarmToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterFarmTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: FarmToolHandler,
) => void;

export interface FarmToolDeps {
  [k: string]: unknown;
}

const projectIdParam = {
  projectId: z
    .string()
    .optional()
    .describe(
      "Source project id whose footage to farm. Optional — falls back to the active project.",
    ),
};

export function registerFarmTools(
  register: RegisterFarmTool,
  _deps: FarmToolDeps = {},
): void {
  void _deps;

  register(
    "runClipFarm",
    "Farm raw footage into finished short-form clips. Mines viral moments from the project's transcripts/scenes, then deterministically assembles one clip per moment×persona (trimmed segment → auto-reframe vertical → persona captions → hook title card → meme pass → duck → export). Params: personas (ids, see listPersonas), clipsPerPersona (default 1), optional assetIds (defaults to all video/audio), optional projectId. Requires an Anthropic key (clean NOT_CONFIGURED otherwise, unless the farm stub is active). Returns the run id — follow progress with getFarmStatus.",
    {
      ...projectIdParam,
      personas: z.array(z.string()).min(1).describe("Persona ids (see listPersonas), e.g. ['got2eat','ig-unhinged']."),
      clipsPerPersona: z.number().int().min(1).max(10).optional().describe("Clips to produce per persona (default 1)."),
      assetIds: z.array(z.string()).optional().describe("Source asset ids (default: all video/audio on the project)."),
    },
    async (args: { projectId?: string; personas: string[]; clipsPerPersona?: number; assetIds?: string[] }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        let assetIds = args.assetIds ?? [];
        if (assetIds.length === 0) {
          const assets = await listAssets(id);
          assetIds = assets.filter((a) => a.kind === "video" || a.kind === "audio").map((a) => a.id);
        }
        const run = await startRun({
          sourceProjectId: id,
          sourceAssetIds: assetIds,
          personas: args.personas,
          clipsPerPersona: args.clipsPerPersona ?? 1,
        });
        return jsonContent({
          runId: run.id,
          status: run.status,
          personas: run.personas,
          clipsPerPersona: run.params.clipsPerPersona,
          summary: `Started clip farm run ${run.id} for ${run.personas.length} persona(s). Follow with getFarmStatus.`,
        });
      }),
  );

  register(
    "getFarmStatus",
    "Get a clip-farm run's status and per-clip progress. Params: runId (optional — defaults to the most recent run).",
    {
      runId: z.string().optional().describe("Run id (default: latest run)."),
    },
    async (args: { runId?: string }) =>
      guard(async () => {
        let run = args.runId ? await getRun(args.runId) : null;
        if (!run) {
          const runs = await listRuns();
          run = runs[0] ?? null;
        }
        if (!run) return jsonContent({ status: "none", summary: "No farm runs yet." });
        const clips = await listClips(run.id);
        return jsonContent({
          runId: run.id,
          status: run.status,
          note: run.note,
          error: run.error,
          clips: clips.map((c) => ({
            id: c.id,
            projectId: c.projectId,
            persona: c.personaName,
            hook: c.hook,
            score: c.score,
            status: c.status,
            approved: c.approved,
          })),
        });
      }),
  );

  register(
    "listFarmClips",
    "List the finished clips of a farm run (real projects you can open/export). Params: runId (optional — defaults to latest).",
    {
      runId: z.string().optional().describe("Run id (default: latest run)."),
    },
    async (args: { runId?: string }) =>
      guard(async () => {
        let runId = args.runId;
        if (!runId) {
          const runs = await listRuns();
          runId = runs[0]?.id;
        }
        if (!runId) return jsonContent({ clips: [], summary: "No farm runs yet." });
        const clips = await listClips(runId);
        return jsonContent({
          runId,
          count: clips.length,
          clips: clips.map((c) => ({
            id: c.id,
            projectId: c.projectId,
            persona: c.personaName,
            hook: c.hook,
            caption: c.caption,
            score: c.score,
            durationSec: Math.round(c.durationSec * 10) / 10,
            status: c.status,
            approved: c.approved,
            exports: c.exports,
          })),
        });
      }),
  );
}
