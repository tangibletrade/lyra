import { z } from "zod";
import {
  guard,
  jsonContent,
  resolveProjectId,
  type ToolResult,
} from "./helpers.js";
import { composeThumbnail } from "../services/thumbnail-compose.js";
import { THUMBNAIL_PRESETS, CANVAS_SIZES } from "../services/thumbnail-presets.js";

/**
 * Wave 8H thumbnail MCP tools, in their own module so Agent E's tool-registry
 * refactor of `tools.ts` can wire them in without merge conflicts — same shape
 * as `registerCheckpointTools`. `registerThumbnailTools(register, deps)` is
 * transport-agnostic: `register` receives (name, description, inputSchema,
 * handler) — the raw pieces a `ToolDef` carries.
 *
 * `createThumbnail` builds a doc from a thumbnail PRESET (optionally extracting
 * a frame + cutting out its subject via RMBG), renders it via renderDocStill,
 * saves it as a project image asset, and returns the rendered image so the agent
 * SEES the thumbnail it produced.
 *
 * WIRING (TODO for the tools.ts owner — this file intentionally does NOT edit
 * tools.ts). To expose these on the MCP + chat surface, append this block to
 * `loadOptionalToolModules()` in tools.ts, mirroring the trends/article blocks:
 *
 *   try {
 *     const mod = (await import("./tools-thumbnails.js")) as {
 *       registerThumbnailTools?: (register: RegisterCheckpointFn, deps?: ToolDeps) => void;
 *     };
 *     if (typeof mod.registerThumbnailTools === "function") {
 *       registerExtraTools((register, deps) => mod.registerThumbnailTools!(register, deps));
 *     }
 *   } catch {}
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ThumbnailToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterThumbnailTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: ThumbnailToolHandler,
) => void;

export interface ThumbnailToolDeps {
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

const PRESET_NAMES = THUMBNAIL_PRESETS.map((p) => p.name);
const SIZE_KEYS = CANVAS_SIZES.map((s) => s.key);

export function registerThumbnailTools(
  register: RegisterThumbnailTool,
  _deps: ThumbnailToolDeps = {},
): void {
  void _deps;

  register(
    "listThumbnailPresets",
    "List the influencer-grade thumbnail presets (Big Bold / Tech Clean / Vlog Pop / Before-After / Reaction / Minimal Luxe) and the canvas-size options (YouTube / Instagram / TikTok / LinkedIn) available to createThumbnail.",
    { ...projectIdParam },
    async () =>
      guard(async () =>
        jsonContent({
          presets: THUMBNAIL_PRESETS.map((p) => ({
            name: p.name,
            label: p.label,
            description: p.description,
            usesSubject: p.usesSubject,
          })),
          canvasSizes: CANVAS_SIZES,
        }),
      ),
  );

  register(
    "createThumbnail",
    "Create an influencer-grade thumbnail: builds a single-frame Lyra doc from a PRESET, optionally grabs a frame from a video/image asset at tSeconds and cuts out its subject (RMBG transparent PNG), bakes a background, renders it, SAVES it as a project image asset, and returns the rendered PNG so you can see it. Great for YouTube/Instagram/TikTok/LinkedIn covers.",
    {
      ...projectIdParam,
      title: z.string().describe("The big headline text on the thumbnail."),
      style: z
        .enum(PRESET_NAMES as [string, ...string[]])
        .describe(
          "Thumbnail preset: big-bold, tech-clean, vlog-pop, before-after, reaction, or minimal-luxe.",
        ),
      subtitle: z.string().optional().describe("Optional secondary/sub line."),
      emoji: z.string().optional().describe("Optional emoji sticker (e.g. 😱🔥)."),
      sizeKey: z
        .enum(SIZE_KEYS as [string, ...string[]])
        .optional()
        .describe("Canvas size: yt (1280×720), ig (1080×1350), tiktok (1080×1920), linkedin (1200×627). Default yt."),
      assetId: z
        .string()
        .optional()
        .describe("Video or image asset to grab the subject/frame from."),
      tSeconds: z
        .number()
        .nonnegative()
        .optional()
        .describe("Timestamp (seconds) to grab the frame at (video assets)."),
      cutout: z
        .boolean()
        .optional()
        .describe("Cut the subject out of the grabbed frame via RMBG (transparent PNG). Default true when an asset is provided and the preset uses a subject."),
      background: z
        .enum(["frame", "blurred-frame", "solid", "gradient"])
        .optional()
        .describe("Background mode. Defaults to blurred-frame when a frame exists, else gradient."),
      save: z
        .boolean()
        .optional()
        .describe("Also persist the thumbnail doc (editable later in the studio). Default false."),
    },
    async (args: {
      projectId?: string;
      title: string;
      style: string;
      subtitle?: string;
      emoji?: string;
      sizeKey?: string;
      assetId?: string;
      tSeconds?: number;
      cutout?: boolean;
      background?: "frame" | "blurred-frame" | "solid" | "gradient";
      save?: boolean;
    }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const cutout =
          args.cutout ?? (args.assetId ? true : false);
        const result = await composeThumbnail(
          {
            projectId: pid,
            presetName: args.style,
            title: args.title,
            subtitle: args.subtitle,
            emoji: args.emoji,
            sizeKey: args.sizeKey,
            assetId: args.assetId,
            tSeconds: args.tSeconds,
            cutout,
            background: args.background,
            saveName: args.save ? args.title : undefined,
          },
          true, // saveAsAsset — always save the PNG so it appears in project assets
        );
        return {
          content: [
            {
              type: "image" as const,
              data: result.png.toString("base64"),
              mimeType: "image/png",
            },
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  summary: `Created a "${args.style}" thumbnail (${result.width}×${result.height}), saved as asset ${result.savedAssetId}.`,
                  savedAssetId: result.savedAssetId,
                  thumbnailId: result.thumbnailId,
                  frameAssetId: result.frameAssetId,
                  subjectAssetId: result.subjectAssetId,
                },
                null,
                2,
              ),
            },
          ],
        };
      }),
  );
}
