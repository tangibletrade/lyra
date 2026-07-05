import { z } from "zod";
import {
  guard,
  jsonContent,
  errorContent,
  resolveProjectId,
  loadProject,
  type ToolResult,
} from "./helpers.js";
import { toAssetJson } from "../media/asset-json.js";
import {
  searchStock,
  importStock,
  stockStatus,
  NotConfiguredError,
  type StockProvider,
  type StockMediaType,
} from "../media/stock.js";
import {
  enqueueExportMatrix,
  type ExportAspect,
} from "../render/export-matrix.js";

/**
 * Wave 15-P2 MCP module: stock media + export matrix. Loaded by `tools.ts` via
 * `loadOptionalToolModules` (same flat-register pattern as the reframe/beats/
 * thumbnail modules). Absent module → no-op.
 *
 *   searchStockMedia  — Pexels (video/photo) or Freesound (audio) search.
 *   importStockMedia  — download a result → new project asset (with attribution).
 *   exportMatrix      — queue one export per aspect [16:9, 9:16, 1:1]; the
 *                       vertical/square jobs auto-reframe an in-memory copy of
 *                       the doc (the stored project is never mutated).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type StockToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterStockTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: StockToolHandler,
) => void;

export interface StockToolDeps {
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

export function registerStockTools(
  register: RegisterStockTool,
  _deps: StockToolDeps = {},
): void {
  void _deps;

  register(
    "searchStockMedia",
    "Search stock media providers for footage, photos, or sound effects to add to the project. provider 'pexels' returns video (default) or photo (pass type:'photo'); provider 'freesound' returns audio/SFX. Returns results with previews and a downloadUrl — pass a chosen result's fields to importStockMedia to bring it into the project. If the provider's API key isn't configured, returns a clean NOT_CONFIGURED message (the user adds keys in Chat settings → Integrations).",
    {
      provider: z.enum(["pexels", "freesound"]).describe("pexels = video/photo, freesound = audio/SFX."),
      query: z.string().describe("Search text, e.g. 'city timelapse' or 'whoosh'."),
      type: z
        .enum(["video", "photo", "audio"])
        .optional()
        .describe("For pexels: 'video' (default) or 'photo'. Ignored for freesound (always audio)."),
      perPage: z.number().int().positive().max(40).optional(),
    },
    async (args: {
      provider: StockProvider;
      query: string;
      type?: StockMediaType;
      perPage?: number;
    }) =>
      guard(async () => {
        try {
          const res = await searchStock({
            provider: args.provider,
            query: args.query,
            type: args.type,
            perPage: args.perPage,
          });
          return jsonContent({
            provider: res.provider,
            query: res.query,
            count: res.results.length,
            results: res.results,
          });
        } catch (err) {
          if (err instanceof NotConfiguredError) {
            const status = await stockStatus();
            return errorContent(
              `${err.message} (configured: pexels=${status.pexels}, freesound=${status.freesound})`,
            );
          }
          throw err;
        }
      }),
  );

  register(
    "importStockMedia",
    "Import a stock search result into the project as a new asset. Pass the fields from a searchStockMedia result: provider, id, type, downloadUrl, filename, and attribution (plus optional sourceUrl/author). The file is downloaded, ingested, and analysed like any upload; the attribution string is stored on the asset's meta. Returns the created asset (still processing — placement/analysis complete asynchronously).",
    {
      ...projectIdParam,
      provider: z.enum(["pexels", "freesound"]),
      id: z.string(),
      type: z.enum(["video", "photo", "audio"]),
      downloadUrl: z.string().url(),
      filename: z.string(),
      attribution: z.string().optional(),
      sourceUrl: z.string().optional(),
      author: z.string().optional(),
    },
    async (args: {
      projectId?: string;
      provider: StockProvider;
      id: string;
      type: StockMediaType;
      downloadUrl: string;
      filename: string;
      attribution?: string;
      sourceUrl?: string;
      author?: string;
    }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const asset = await importStock(pid, {
          provider: args.provider,
          id: args.id,
          type: args.type,
          downloadUrl: args.downloadUrl,
          filename: args.filename,
          attribution: args.attribution ?? "",
          sourceUrl: args.sourceUrl,
          author: args.author,
        });
        return jsonContent({
          summary: `Imported ${args.provider} ${args.type} as ${asset.id} (${asset.filename}).`,
          asset: toAssetJson(asset),
        });
      }),
  );

  register(
    "exportMatrix",
    "Queue a social export matrix: one export job per aspect. aspects is any subset of ['16:9','9:16','1:1'] (default all three). 16:9 exports the project as-is; 9:16 and 1:1 AUTO-REFRAME an in-memory copy of the project (canvas resized + subject-following crop keyframes) — the real project is NEVER mutated. Returns the queued job ids per aspect; poll each via getExportStatus. Use this to produce landscape + vertical + square cuts of the same edit in one call.",
    {
      ...projectIdParam,
      aspects: z
        .array(z.enum(["16:9", "9:16", "1:1"]))
        .optional()
        .describe("Aspects to export. Default: all three."),
      crf: z.number().int().min(1).max(51).optional().describe("H.264 quality (lower = better, default 20)."),
    },
    async (args: { projectId?: string; aspects?: ExportAspect[]; crf?: number }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        await loadProject(pid); // 404s cleanly if missing
        const aspects: ExportAspect[] =
          args.aspects && args.aspects.length ? args.aspects : ["16:9", "9:16", "1:1"];
        const result = await enqueueExportMatrix(pid, aspects, { crf: args.crf });
        return jsonContent({
          summary: `Queued ${result.jobs.length} export job(s): ${result.jobs
            .map((j) => `${j.aspect} (${j.width}x${j.height}${j.reframed ? ", reframed" : ""})`)
            .join(", ")}. Poll each jobId via getExportStatus.`,
          jobs: result.jobs,
        });
      }),
  );
}
