import { z } from "zod";
import {
  guard,
  jsonContent,
  errorContent,
  resolveProjectId,
  loadProject,
  contextLite,
  newItemIds,
  type ToolResult,
} from "./helpers.js";
import { applyOps, type OpSpec } from "../services/apply-ops.js";
import { currentMutationSourceKind } from "./mutation-context.js";
import { listAssets } from "../db/repo.js";
import { getPersona } from "../personas/store.js";
import { listSfx, prepareAddSfx } from "../meme/sfx.js";
import {
  crashZoom,
  freezeScratch,
  impactCaption,
  shake,
  planEmphasisZooms,
} from "../meme/moves.js";
import { referenceMoves } from "../ai/reference-moves.js";

/**
 * Wave 17 meme toolkit MCP tools (optional module, same flat-register pattern):
 *   listSfx        — list the data/sfx/ meme library with durations
 *   addSfx         — drop an SFX audio item at a time
 *   crashZoom      — scale pop 1→1.18→1 (+ optional boom)
 *   freezeScratch  — freeze the frame + record scratch
 *   impactCaption  — bold-center title-card pop-in
 *   shake          — deterministic x/y jitter
 *   emphasisZooms  — auto crash-zooms at the loudest transcript words
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MemeToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterMemeTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: MemeToolHandler,
) => void;

export interface MemeToolDeps {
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

const source = (label: string) => ({
  source: { kind: currentMutationSourceKind(), label },
});

export function registerMemeTools(
  register: RegisterMemeTool,
  _deps: MemeToolDeps = {},
): void {
  void _deps;

  /* -------------------------------- SFX ---------------------------------- */

  register(
    "listSfx",
    "List the meme SFX library (data/sfx/) — name, duration (seconds), and URL. Use a name with addSfx. Run scripts/fetch-sfx.mjs to populate the folder if empty.",
    {},
    async () =>
      guard(async () => {
        const sfx = await listSfx();
        return jsonContent({ sfx, count: sfx.length });
      }),
  );

  register(
    "addSfx",
    "Drop a meme sound effect from the library onto an audio track at a timeline time. Params: name (see listSfx), atSeconds, optional volume (0..2, default 1). Ingests the SFX as an audio asset and places it.",
    {
      ...projectIdParam,
      name: z.string().describe("SFX name (see listSfx), e.g. 'boom', 'whoosh', 'ding'."),
      atSeconds: z.number().nonnegative().describe("Timeline time (seconds) to place the SFX."),
      volume: z.number().min(0).max(2).optional().describe("Volume 0..2 (default 1)."),
    },
    async (args: { projectId?: string; name: string; atSeconds: number; volume?: number }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const prepared = await prepareAddSfx(id, args.name, args.atSeconds, args.volume ?? 1);
        const before = await loadProject(id);
        const { project, version } = await applyOps(id, [prepared.op as OpSpec], source(`addSfx:${args.name}`));
        return jsonContent({
          version,
          summary: `Added "${args.name}" SFX at ${prepared.atSeconds.toFixed(2)}s (${prepared.entry.duration}s).`,
          affectedItemIds: newItemIds(before, project),
          assetId: prepared.assetId,
          contextLite: contextLite(project),
        });
      }),
  );

  /* ----------------------------- meme moves ------------------------------ */

  register(
    "crashZoom",
    "Punch the scale up and back on an item, centered at a time (a viral crash-zoom). Params: itemId, atSeconds, optional intensity 1-3 (default 2; higher = bigger pop + a boom SFX). Writes transform.scale keyframes 1→peak→1 over ~200ms.",
    {
      ...projectIdParam,
      itemId: z.string(),
      atSeconds: z.number().nonnegative(),
      intensity: z.number().int().min(1).max(3).optional(),
      boom: z.boolean().optional().describe("Force/skip the boom SFX (defaults to on for intensity >= 2)."),
    },
    async (args: { projectId?: string; itemId: string; atSeconds: number; intensity?: number; boom?: boolean }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const project = await loadProject(id);
        const r = await crashZoom(project, args, { projectId: id });
        const { project: after, version } = await applyOps(id, r.ops as OpSpec[], source("crashZoom"));
        return jsonContent({
          version,
          summary: r.summary,
          affectedItemIds: [args.itemId, ...newItemIds(project, after)],
          detail: r.detail,
          contextLite: contextLite(after),
        });
      }),
  );

  register(
    "freezeScratch",
    "Freeze-frame reaction: grab the frame of a video item at atSeconds as a held image and drop a record-scratch SFX. Params: itemId (video), atSeconds, optional holdSeconds (default 0.6).",
    {
      ...projectIdParam,
      itemId: z.string(),
      atSeconds: z.number().nonnegative(),
      holdSeconds: z.number().positive().optional(),
    },
    async (args: { projectId?: string; itemId: string; atSeconds: number; holdSeconds?: number }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const project = await loadProject(id);
        const r = await freezeScratch(project, args, { projectId: id });
        const { project: after, version } = await applyOps(id, r.ops as OpSpec[], source("freezeScratch"));
        return jsonContent({
          version,
          summary: r.summary,
          affectedItemIds: newItemIds(project, after),
          detail: r.detail,
          contextLite: contextLite(after),
        });
      }),
  );

  register(
    "impactCaption",
    "Slam a bold, center-screen title card onto the canvas with a ~700ms pop-in (built on the boldStatement impact preset). Params: text, atSeconds, optional durationSeconds (default 1.2), accentColor.",
    {
      ...projectIdParam,
      text: z.string(),
      atSeconds: z.number().nonnegative(),
      durationSeconds: z.number().positive().optional(),
      accentColor: z.string().optional(),
    },
    async (args: { projectId?: string; text: string; atSeconds: number; durationSeconds?: number; accentColor?: string }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const project = await loadProject(id);
        const r = impactCaption(project, args);
        const { project: after, version } = await applyOps(id, r.ops as OpSpec[], source("impactCaption"));
        return jsonContent({
          version,
          summary: r.summary,
          affectedItemIds: newItemIds(project, after),
          detail: r.detail,
          contextLite: contextLite(after),
        });
      }),
  );

  register(
    "shake",
    "Deterministic camera-shake: x/y jitter keyframes over a short window centered at a time. Params: itemId, atSeconds, optional duration (default 0.4s), amplitude px (default 18).",
    {
      ...projectIdParam,
      itemId: z.string(),
      atSeconds: z.number().nonnegative(),
      duration: z.number().positive().optional(),
      amplitude: z.number().positive().optional(),
    },
    async (args: { projectId?: string; itemId: string; atSeconds: number; duration?: number; amplitude?: number }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const project = await loadProject(id);
        const r = shake(project, args);
        const { project: after, version } = await applyOps(id, r.ops as OpSpec[], source("shake"));
        return jsonContent({
          version,
          summary: r.summary,
          affectedItemIds: [args.itemId],
          detail: r.detail,
          contextLite: contextLite(after),
        });
      }),
  );

  register(
    "emphasisZooms",
    "Automatically place crash-zooms at the loudest spoken words on a video item (PCM RMS at transcript word times), capped by the project persona's meme intensity (or a memeIntensity arg 0-3). Params: itemId (video), optional maxZooms, memeIntensity.",
    {
      ...projectIdParam,
      itemId: z.string(),
      maxZooms: z.number().int().positive().optional(),
      memeIntensity: z.number().int().min(0).max(3).optional(),
    },
    async (args: { projectId?: string; itemId: string; maxZooms?: number; memeIntensity?: number }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const project = await loadProject(id);
        const assets = await listAssets(id);
        // Default meme intensity from the project persona when unset.
        let memeIntensity = args.memeIntensity;
        const personaId = (project as { personaId?: string }).personaId;
        if (memeIntensity === undefined && personaId) {
          const persona = await getPersona(personaId);
          if (persona) memeIntensity = persona.memeIntensity;
        }
        const r = await planEmphasisZooms(project, assets, {
          itemId: args.itemId,
          maxZooms: args.maxZooms,
          memeIntensity,
        });
        if (r.ops.length === 0) {
          return jsonContent({ applied: false, summary: r.summary, words: r.words });
        }
        const { project: after, version } = await applyOps(id, r.ops as OpSpec[], source("emphasisZooms"));
        return jsonContent({
          version,
          applied: true,
          summary: r.summary,
          affectedItemIds: [args.itemId],
          words: r.words,
          contextLite: contextLite(after),
        });
      }),
  );

  /* --------------------------- reference moves ---------------------------- */

  register(
    "referenceMoves",
    "Read the tricks off a reference edit: jump-cut cadence, beat-synced cuts, freeze frames, and the punch-in settings that match it.",
    {
      ...projectIdParam,
      assetId: z
        .string()
        .optional()
        .describe("Reference asset id. Optional — falls back to the project's marked reference."),
    },
    async (args: { projectId?: string; assetId?: string }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const project = await loadProject(id);
        const targetId = args.assetId ?? (project as { referenceAssetId?: string }).referenceAssetId;
        if (!targetId) {
          return errorContent("NO_REFERENCE: No reference set for this project.");
        }
        const assets = await listAssets(id);
        const asset = assets.find((a) => a.id === targetId);
        if (!asset) {
          return errorContent(`NOT_FOUND: Asset not found: ${targetId}`);
        }
        const profile = await referenceMoves(asset);
        return jsonContent({ assetId: asset.id, profile });
      }),
  );
}
