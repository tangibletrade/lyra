import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  emptyProject,
  Project,
  getContext,
  findItem,
  EFFECT_REGISTRY,
  listEffects as listEffectDefs,
  CAPTION_TEMPLATES,
  resolveCaptionStyle,
  type ContextInclude,
} from "@lyra/timeline";
import { nanoid } from "nanoid";
import { readdir, readFile, mkdir } from "node:fs/promises";
import { resolve, relative, isAbsolute, basename } from "node:path";

import {
  createProject as dbCreateProject,
  listProjects as dbListProjects,
  listAssets as dbListAssets,
  getExport,
} from "../db/repo.js";
import { toAssetJson } from "../media/asset-json.js";
import { ingestAssetBytes } from "../media/assets.js";
import { applyOps } from "../services/apply-ops.js";
import { DATA_DIR } from "../paths.js";
import { AGENT_OVERVIEW } from "./overview.js";
import { MOTION_PRESETS, PRESET_NAMES, isKnownPreset } from "./presets.js";
import {
  timelineUtterances,
  timelineWords,
} from "../ai/transcript-map.js";
import { detectFillers as detectFillersImpl } from "../ai/fillers.js";
import { semanticSearch } from "../ai/search.js";
import { buildReferenceReport } from "../ai/reference.js";
import {
  jsonContent,
  errorContent,
  guard,
  contextLite,
  mutationResult,
  newItemIds,
  requireItem,
  resolveProjectId,
  setActiveProject,
  getActiveProject,
  loadProject,
} from "./helpers.js";

/**
 * All Lyra MCP tools, registered on a fresh `McpServer` via `registerTools`.
 * The HTTP (streamable) and stdio entry points both call this, so both speak
 * an identical tool surface. Every mutation goes through the shared `applyOps`
 * service — the same path REST uses — so WS broadcasts fire and the browser
 * updates live, and there is exactly one writer.
 */

const IMPORT_DIR = resolve(DATA_DIR, "import");

/* -------------------------------------------------------------------------- */
/* Reusable zod fragments                                                     */
/* -------------------------------------------------------------------------- */

const projectIdParam = {
  projectId: z
    .string()
    .optional()
    .describe(
      "Target project id. Optional — falls back to the openProject active project, or the sole project if only one exists.",
    ),
};

const transformShape = z
  .object({
    x: z.number().optional(),
    y: z.number().optional(),
    scale: z.number().positive().optional(),
    rotation: z.number().optional(),
    opacity: z.number().min(0).max(1).optional(),
  })
  .describe(
    "Item transform. x/y are a pixel offset from centered (origin top-left), scale is a multiplier, rotation in degrees, opacity 0..1.",
  );

const easingSchema = z.union([
  z.enum(["linear", "easeIn", "easeOut", "easeInOut"]),
  z.tuple([z.number(), z.number(), z.number(), z.number()]),
]);

/* -------------------------------------------------------------------------- */
/* Helper: apply ops and return a mutation result                              */
/* -------------------------------------------------------------------------- */

async function mutate(
  projectId: string,
  ops: { op: string; args?: unknown }[],
  summarize: (before: Project, after: Project) => {
    summary: string;
    affectedItemIds: string[];
  },
) {
  const before = await loadProject(projectId);
  const { project, version } = await applyOps(projectId, ops);
  const { summary, affectedItemIds } = summarize(before, project);
  return mutationResult(project, version, summary, affectedItemIds);
}

/* -------------------------------------------------------------------------- */
/* registerTools                                                              */
/* -------------------------------------------------------------------------- */

export interface ToolDeps {
  /**
   * Lazily import the render module (Wave 2b). Returns null if unavailable.
   * Injected so stdio/http share one place to resolve the optional renderer.
   */
  loadRenderer?: () => Promise<RenderModule | null>;
}

export interface RenderModule {
  renderStillFrame?: (
    projectId: string,
    tSeconds: number,
  ) => Promise<Buffer>;
  /** Wave 2b export queue: creates a job row and returns the jobId. */
  enqueueExport?: (
    projectId: string,
    opts?: Record<string, unknown>,
  ) => Promise<string>;
  getExportJob?: (jobId: string) => Promise<unknown>;
  [k: string]: unknown;
}

/** Default renderer loader: import ../render/index.js and check for the fn. */
async function defaultLoadRenderer(): Promise<RenderModule | null> {
  try {
    const mod = (await import("../render/index.js")) as RenderModule;
    if (typeof mod.renderStillFrame === "function") return mod;
    return null;
  } catch {
    return null;
  }
}

export function registerTools(server: McpServer, deps: ToolDeps = {}): void {
  const loadRenderer = deps.loadRenderer ?? defaultLoadRenderer;

  /* ======================= Orientation / read ======================= */

  server.registerTool(
    "getAgentOverview",
    {
      description:
        "READ THIS FIRST. Returns a markdown orientation for editing Lyra: the workflow, ID system, track layering (track 1 is topmost), canvas coordinates (top-left origin), effects/keyframe rules, batching, and recovery guidance. Call once at the start of a session before other tools.",
      inputSchema: {},
    },
    async () =>
      guard(async () => ({
        content: [{ type: "text" as const, text: AGENT_OVERVIEW }],
      })),
  );

  server.registerTool(
    "listProjects",
    {
      description:
        "List all Lyra projects with id, name, dimensions, fps, duration, and last-updated time. Use to discover which project to open when none is active.",
      inputSchema: {},
    },
    async () =>
      guard(async () => {
        const projects = await dbListProjects();
        return jsonContent({ projects, activeProject: getActiveProject() });
      }),
  );

  server.registerTool(
    "openProject",
    {
      description:
        "Set the server-side active project so later tool calls can omit projectId. Returns a lightweight context of the opened project.",
      inputSchema: {
        projectId: z.string().describe("The project id to make active."),
      },
    },
    async ({ projectId }) =>
      guard(async () => {
        const project = await loadProject(projectId);
        setActiveProject(projectId);
        return jsonContent({
          opened: projectId,
          contextLite: contextLite(project),
        });
      }),
  );

  server.registerTool(
    "createProject",
    {
      description:
        "Create a new empty Lyra project and make it active. Defaults 1920x1080 @ 30fps. Use width/height 1080x1920 for vertical/social video.",
      inputSchema: {
        name: z.string().optional().describe("Project name (default Untitled)."),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        fps: z.number().positive().optional(),
      },
    },
    async ({ name, width, height, fps }) =>
      guard(async () => {
        const id = `proj_${nanoid(10)}`;
        const base = emptyProject(id, name ?? "Untitled");
        const project = Project.parse({
          ...base,
          width: width ?? base.width,
          height: height ?? base.height,
          fps: fps ?? base.fps,
        });
        await dbCreateProject(project);
        setActiveProject(id);
        return jsonContent({
          project: {
            id: project.id,
            name: project.name,
            width: project.width,
            height: project.height,
            fps: project.fps,
            version: project.version,
          },
          contextLite: contextLite(project),
        });
      }),
  );

  server.registerTool(
    "context",
    {
      description:
        "The primary orientation tool. Returns a lightweight track/item overview by default. Pass include for detail: 'content' (full item fields), 'effects', 'keyframes', 'masks', or 'transcript'/'transcript_words' (per-asset speech — empty until Wave 3). Scope to a time window with startSeconds/endSeconds. Re-fetch whenever time has passed or the user may have edited.",
      inputSchema: {
        ...projectIdParam,
        include: z
          .array(
            z.enum([
              "content",
              "effects",
              "keyframes",
              "masks",
              "transcript",
              "transcript_words",
            ]),
          )
          .optional()
          .describe("Detail sections to include beyond the overview."),
        startSeconds: z.number().optional(),
        endSeconds: z.number().optional(),
        types: z
          .array(z.string())
          .optional()
          .describe("Optional item-type filter for detail sections."),
      },
    },
    async ({ projectId, include, startSeconds, endSeconds, types }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);

        const wants = new Set(include ?? []);
        const timelineIncludes = (include ?? []).filter(
          (i): i is ContextInclude =>
            i === "content" ||
            i === "effects" ||
            i === "keyframes" ||
            i === "masks",
        );

        const ctx = getContext(project, {
          include: timelineIncludes,
          startSeconds,
          endSeconds,
        });

        // Optional type filter on the content detail section.
        if (types && types.length && ctx.detail?.content) {
          const set = new Set(types);
          ctx.detail.content = (
            ctx.detail.content as { type: string }[]
          ).filter((c) => set.has(c.type));
        }

        // Transcript sections (Wave 3): map each media item's asset transcript
        // onto timeline time. `transcript` returns utterances; `transcript_words`
        // returns per-word timings (scoped by startSeconds/endSeconds).
        if (wants.has("transcript") || wants.has("transcript_words")) {
          const assets = await dbListAssets(id);
          const detail = (ctx.detail ?? {}) as Record<string, unknown>;
          const range = { start: startSeconds, end: endSeconds };
          if (wants.has("transcript")) {
            const utts = timelineUtterances(project, assets, range);
            detail.transcript = {
              available: utts.length > 0,
              utterances: utts.map((u) => ({
                itemId: u.itemId,
                assetId: u.assetId,
                start: u.start,
                end: u.end,
                text: u.text,
              })),
            };
          }
          if (wants.has("transcript_words")) {
            const w = timelineWords(project, assets, range);
            detail.transcript_words = {
              available: w.length > 0,
              words: w.map((x) => ({
                itemId: x.itemId,
                assetId: x.assetId,
                text: x.text,
                start: x.start,
                end: x.end,
              })),
            };
          }
          ctx.detail = detail;
        }

        return jsonContent(ctx);
      }),
  );

  server.registerTool(
    "viewProjectAssets",
    {
      description:
        "List the project's uploaded assets (footage/audio/images) with status, duration, dimensions, tags, and derived proxy/thumb/waveform URLs. These are the user's real media that go on the timeline.",
      inputSchema: { ...projectIdParam },
    },
    async ({ projectId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        await loadProject(id);
        const assets = (await dbListAssets(id)).map(toAssetJson);
        return jsonContent({ projectId: id, assets });
      }),
  );

  server.registerTool(
    "viewItemDetails",
    {
      description:
        "Return the full JSON of a single timeline item (all fields, effects, keyframes, mask). Pass include:'analysis' to also attach the backing asset's analysis (tags/transcript) when present.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        include: z.enum(["analysis"]).optional(),
      },
    },
    async ({ projectId, itemId, include }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        const found = findItem(project, itemId);
        if (!found) throw new Error(`ITEM_NOT_FOUND: Item not found: ${itemId}`);
        const out: Record<string, unknown> = {
          item: found.item,
          trackId: found.track.id,
        };
        if (include === "analysis" && "assetId" in found.item) {
          const assets = await dbListAssets(id);
          const asset = assets.find(
            (a) => a.id === (found.item as { assetId: string }).assetId,
          );
          if (asset) {
            out.assetAnalysis = {
              tags: asset.tags,
              sceneCuts: asset.sceneCuts,
              language: asset.language,
              analysis: asset.analysis,
              transcript: asset.transcript,
              duration: asset.duration,
            };
          }
        }
        return jsonContent(out);
      }),
  );

  server.registerTool(
    "listEffects",
    {
      description:
        "List all built-in effects with label, category, description, supported item types, and params (with ranges + which are animatable). Optionally filter by itemType to see only effects that apply to that kind of item.",
      inputSchema: {
        itemType: z
          .enum([
            "video",
            "audio",
            "image",
            "text",
            "shape",
            "caption",
            "motionGraphic",
          ])
          .optional(),
      },
    },
    async ({ itemType }) =>
      guard(async () => {
        let defs = listEffectDefs();
        if (itemType) {
          defs = defs.filter((d) => d.supportedTypes.includes(itemType));
        }
        return jsonContent({ effects: defs });
      }),
  );

  server.registerTool(
    "getEffectDetails",
    {
      description:
        "Return full definitions (params, ranges, defaults, animatable flags, supported types) for the named effects. Call before writeEffects/writeKeyframes to know valid params and which params can be keyframed.",
      inputSchema: {
        effectNames: z.array(z.string()).min(1),
      },
    },
    async ({ effectNames }) =>
      guard(async () => {
        const out: Record<string, unknown> = {};
        const unknown: string[] = [];
        for (const name of effectNames) {
          const def = EFFECT_REGISTRY[name];
          if (def) out[name] = def;
          else unknown.push(name);
        }
        return jsonContent({ effects: out, unknown });
      }),
  );

  server.registerTool(
    "captureFrame",
    {
      description:
        "Render real PNG frames of the composition at the given timestamps (seconds) so you can SEE the actual output. Defaults to [0]. Returns image content blocks. Requires the render module (Wave 2b); if unavailable, returns a clear error.",
      inputSchema: {
        ...projectIdParam,
        timestamps: z.array(z.number().nonnegative()).max(5).optional(),
        quality: z.enum(["standard", "high"]).optional(),
      },
    },
    async ({ projectId, timestamps }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        await loadProject(id);
        const renderer = await loadRenderer();
        if (!renderer || typeof renderer.renderStillFrame !== "function") {
          return errorContent(
            "RENDERER_NOT_AVAILABLE: The render module is not available yet (Wave 2b). captureFrame will work once renderStillFrame is implemented.",
          );
        }
        const ts = timestamps && timestamps.length ? timestamps : [0];
        const content: unknown[] = [];
        for (const t of ts) {
          const png = await renderer.renderStillFrame(id, t);
          content.push({
            type: "image" as const,
            data: png.toString("base64"),
            mimeType: "image/png",
          });
        }
        return { content };
      }),
  );

  /* ============================ Mutations =========================== */

  server.registerTool(
    "addMedia",
    {
      description:
        "Add one or more existing project assets to the timeline (batch). Each item needs an assetId; optional trackId (auto by kind), start (timeline seconds, default 0), trimStart/trimEnd (source in-seconds; trimEnd defaults to asset duration), and transform. Use viewProjectAssets to get assetIds. Prefer one batched call over many.",
      inputSchema: {
        ...projectIdParam,
        items: z
          .array(
            z.object({
              assetId: z.string(),
              trackId: z.string().optional(),
              start: z.number().nonnegative().optional(),
              trimStart: z.number().nonnegative().optional(),
              trimEnd: z.number().nonnegative().optional(),
              transform: transformShape.optional(),
            }),
          )
          .min(1),
      },
    },
    async ({ projectId, items }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const assets = await dbListAssets(id);
        const ops = items.map((it) => {
          const asset = assets.find((a) => a.id === it.assetId);
          if (!asset) throw new Error(`ASSET_NOT_FOUND: ${it.assetId}`);
          const start = it.start ?? 0;
          const trimStart = it.trimStart ?? 0;
          const dur = asset.duration ?? 5;
          const trimEnd = it.trimEnd ?? dur;
          const type =
            asset.kind === "audio"
              ? "audio"
              : asset.kind === "image"
                ? "image"
                : "video";
          const item: Record<string, unknown> = {
            type,
            assetId: it.assetId,
            start,
            end: start + (type === "image" ? trimEnd - trimStart || dur : trimEnd - trimStart),
          };
          if (type === "video" || type === "audio") {
            item.trimStart = trimStart;
            item.trimEnd = trimEnd;
          }
          if (it.transform && type !== "audio") item.transform = it.transform;
          return { op: "addItem", args: { item, trackId: it.trackId } };
        });
        return mutate(id, ops, (before, after) => ({
          summary: `Added ${ops.length} media item(s) to the timeline.`,
          affectedItemIds: newItemIds(before, after),
        }));
      }),
  );

  server.registerTool(
    "addText",
    {
      description:
        "Add a text overlay. Requires text, start, end (timeline seconds). Optional fontSize, fill (hex color), fontFamily, align (left/center/right), transform, and background {color,padding,radius}. Lands on an overlay track by default.",
      inputSchema: {
        ...projectIdParam,
        text: z.string(),
        start: z.number().nonnegative(),
        end: z.number().nonnegative(),
        trackId: z.string().optional(),
        fontSize: z.number().positive().optional(),
        fill: z.string().optional(),
        fontFamily: z.string().optional(),
        align: z.enum(["left", "center", "right"]).optional(),
        transform: transformShape.optional(),
        background: z
          .object({
            color: z.string(),
            padding: z.number().nonnegative().optional(),
            radius: z.number().nonnegative().optional(),
          })
          .optional(),
      },
    },
    async ({ projectId, trackId, ...rest }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const item: Record<string, unknown> = { type: "text", ...rest };
        return mutate(
          id,
          [{ op: "addItem", args: { item, trackId } }],
          (before, after) => ({
            summary: `Added text "${truncate(rest.text, 30)}" (${rest.start}s–${rest.end}s).`,
            affectedItemIds: newItemIds(before, after),
          }),
        );
      }),
  );

  server.registerTool(
    "addShape",
    {
      description:
        "Add a shape overlay: rect, ellipse, arrow, or line. Requires shape, start, end. Optional fill, stroke {color,width}, transform, and points (for line/arrow).",
      inputSchema: {
        ...projectIdParam,
        shape: z.enum(["rect", "ellipse", "arrow", "line"]),
        start: z.number().nonnegative(),
        end: z.number().nonnegative(),
        trackId: z.string().optional(),
        fill: z.string().optional(),
        stroke: z
          .object({ color: z.string(), width: z.number().nonnegative() })
          .optional(),
        transform: transformShape.optional(),
        points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
      },
    },
    async ({ projectId, trackId, ...rest }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const item: Record<string, unknown> = { type: "shape", ...rest };
        return mutate(
          id,
          [{ op: "addItem", args: { item, trackId } }],
          (before, after) => ({
            summary: `Added ${rest.shape} shape (${rest.start}s–${rest.end}s).`,
            affectedItemIds: newItemIds(before, after),
          }),
        );
      }),
  );

  server.registerTool(
    "addCaptions",
    {
      description:
        "Add caption items (one per chunk of up to 5 words) to an overlay track. Pass explicit utterances:[{words:[{text,start,end}]}], OR omit them to auto-build captions from the transcripts of video/audio items already on the timeline (word times are mapped to timeline time). style may be a template NAME (clean-bottom | karaoke-highlight | bold-center-word | subtle-lower — see listCaptionTemplates) or an inline style object. Optional trackId (defaults to an overlay track).",
      inputSchema: {
        ...projectIdParam,
        utterances: z
          .array(
            z.object({
              words: z
                .array(
                  z.object({
                    text: z.string(),
                    start: z.number().nonnegative(),
                    end: z.number().nonnegative(),
                  }),
                )
                .min(1),
            }),
          )
          .optional(),
        style: z
          .union([z.string(), z.record(z.unknown())])
          .optional()
          .describe("Template name or inline CaptionStyle object."),
        trackId: z.string().optional(),
        maxWordsPerCaption: z
          .number()
          .int()
          .positive()
          .max(12)
          .optional()
          .describe("Words per caption chunk (default 5)."),
      },
    },
    async ({ projectId, utterances, style, trackId, maxWordsPerCaption }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        const chunkSize = maxWordsPerCaption ?? 5;

        // Source utterances: explicit, or built from timeline transcripts.
        type W = { text: string; start: number; end: number };
        let wordGroups: W[][];
        if (utterances && utterances.length > 0) {
          wordGroups = utterances.map((u) => u.words);
        } else {
          const assets = await dbListAssets(id);
          const utts = timelineUtterances(project, assets);
          if (utts.length === 0) {
            throw new Error(
              "NO_UTTERANCES: No utterances provided and no timeline media has a transcript yet. Upload/place a video or audio clip and wait for analysis, or pass utterances explicitly.",
            );
          }
          wordGroups = utts.map((u) =>
            u.words.map((w) => ({ text: w.text.trim(), start: w.start, end: w.end })),
          );
        }

        // Resolve style (template name or inline object) once.
        const resolvedStyle = resolveCaptionStyle(
          style as string | Record<string, unknown> | undefined,
        );

        // Chunk each utterance into <=chunkSize-word captions.
        const ops: { op: string; args?: unknown }[] = [];
        let count = 0;
        for (const words of wordGroups) {
          for (let i = 0; i < words.length; i += chunkSize) {
            const chunk = words.slice(i, i + chunkSize);
            if (chunk.length === 0) continue;
            const start = Math.min(...chunk.map((w) => w.start));
            const end = Math.max(...chunk.map((w) => w.end));
            if (!(end > start)) continue; // skip degenerate
            const item: Record<string, unknown> = {
              type: "caption",
              start,
              end,
              words: chunk,
            };
            if (resolvedStyle) item.style = resolvedStyle;
            ops.push({ op: "addItem", args: { item, trackId } });
            count++;
          }
        }
        if (ops.length === 0) {
          throw new Error("NO_CAPTIONS: nothing to caption (empty word set).");
        }
        return mutate(id, ops, (before, after) => ({
          summary: `Added ${count} caption item(s)${utterances ? "" : " from timeline transcripts"}.`,
          affectedItemIds: newItemIds(before, after),
        }));
      }),
  );

  server.registerTool(
    "listCaptionTemplates",
    {
      description:
        "List the built-in caption style templates (name, label, description, and full style). Pass a template name to addCaptions' style param to use one.",
      inputSchema: {},
    },
    async () =>
      guard(async () =>
        jsonContent({
          templates: CAPTION_TEMPLATES.map((t) => ({
            name: t.name,
            label: t.label,
            description: t.description,
            style: t.style,
          })),
        }),
      ),
  );

  server.registerTool(
    "addMotionGraphic",
    {
      description:
        `Add a motion-graphic overlay from a built-in preset. preset is one of: ${PRESET_NAMES.join(", ")}. props are preset-specific (e.g. title/subtitle/accentColor, value/label). Requires start, end. Use listCaptionTemplates-style discovery via getAgentOverview for prop hints.`,
      inputSchema: {
        ...projectIdParam,
        preset: z.string().describe(`One of: ${PRESET_NAMES.join(", ")}`),
        props: z.record(z.unknown()).optional(),
        start: z.number().nonnegative(),
        end: z.number().nonnegative(),
        trackId: z.string().optional(),
      },
    },
    async ({ projectId, preset, props, start, end, trackId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        if (!isKnownPreset(preset)) {
          throw new Error(
            `UNKNOWN_PRESET: "${preset}". Known presets: ${PRESET_NAMES.join(", ")}`,
          );
        }
        const item: Record<string, unknown> = {
          type: "motionGraphic",
          start,
          end,
          code: "",
          props: { preset, ...(props ?? {}) },
        };
        return mutate(
          id,
          [{ op: "addItem", args: { item, trackId } }],
          (before, after) => ({
            summary: `Added ${preset} motion graphic (${start}s–${end}s).`,
            affectedItemIds: newItemIds(before, after),
          }),
        );
      }),
  );

  server.registerTool(
    "editMotionGraphic",
    {
      description:
        "Update a motion graphic's props (deep-merged). Use to change title/value/color etc. without rebuilding. Pass propsPatch.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        propsPatch: z.record(z.unknown()),
      },
    },
    async ({ projectId, itemId, propsPatch }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [
            {
              op: "editItemProperties",
              args: { itemId, patch: { props: propsPatch } },
            },
          ],
          () => ({
            summary: `Updated motion graphic ${itemId} props.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "editProperties",
    {
      description:
        "Deep-merge a patch of fields onto an item (text, fill, fontSize, volume, style, etc.). id/type/trackId cannot change here — use moveItem/changeTrack for those. Prefer this over delete+re-add.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        patch: z.record(z.unknown()),
      },
    },
    async ({ projectId, itemId, patch }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "editItemProperties", args: { itemId, patch } }],
          () => ({
            summary: `Edited properties of ${itemId}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "transformItem",
    {
      description:
        "Set an item's transform (x/y pixel offset, scale, rotation degrees, opacity 0..1). Partial — only the fields you pass change.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        transform: transformShape,
      },
    },
    async ({ projectId, itemId, transform }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "setTransform", args: { itemId, transform } }],
          () => ({
            summary: `Transformed ${itemId}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "moveItem",
    {
      description:
        "Move an item to a new timeline start (seconds, duration preserved) and/or a different track. At least one of start/trackId.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        start: z.number().nonnegative().optional(),
        trackId: z.string().optional(),
      },
    },
    async ({ projectId, itemId, start, trackId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "moveItem", args: { itemId, start, trackId } }],
          () => ({
            summary: `Moved ${itemId}${start != null ? ` to ${start}s` : ""}${trackId ? ` on ${trackId}` : ""}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "changeTrack",
    {
      description:
        "Move an item to a different track without changing its timeline start. Use to restack layers (remember: lower track index renders on top).",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        trackId: z.string(),
      },
    },
    async ({ projectId, itemId, trackId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "moveItem", args: { itemId, trackId } }],
          () => ({
            summary: `Moved ${itemId} to ${trackId}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "splitItem",
    {
      description:
        "Split an item into two at a timeline time (seconds, strictly inside the item). The left half keeps the original id; the right half gets a new id (returned). Media trims are adjusted automatically.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        atSeconds: z.number().nonnegative(),
      },
    },
    async ({ projectId, itemId, atSeconds }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "splitItem", args: { itemId, time: atSeconds } }],
          (before, after) => ({
            summary: `Split ${itemId} at ${atSeconds}s.`,
            affectedItemIds: [itemId, ...newItemIds(before, after)],
          }),
        );
      }),
  );

  server.registerTool(
    "slipItem",
    {
      description:
        "Slip a media item's source window by offsetSeconds without moving it on the timeline (both trimStart and trimEnd shift together). Video/audio only.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        offsetSeconds: z.number(),
      },
    },
    async ({ projectId, itemId, offsetSeconds }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "slipItem", args: { itemId, delta: offsetSeconds } }],
          () => ({
            summary: `Slipped ${itemId} by ${offsetSeconds}s.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "trimItem",
    {
      description:
        "Trim an item's head (start) and/or tail (end) on the timeline. For media, source trims adjust so the visible frames stay aligned.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        start: z.number().nonnegative().optional(),
        end: z.number().nonnegative().optional(),
      },
    },
    async ({ projectId, itemId, start, end }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "trimItem", args: { itemId, start, end } }],
          () => ({
            summary: `Trimmed ${itemId}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "deleteItems",
    {
      description:
        "Delete one or more items by id. Locked items cannot be deleted.",
      inputSchema: {
        ...projectIdParam,
        itemIds: z.array(z.string()).min(1),
      },
    },
    async ({ projectId, itemIds }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "deleteItems", args: { itemIds } }],
          () => ({
            summary: `Deleted ${itemIds.length} item(s).`,
            affectedItemIds: itemIds,
          }),
        );
      }),
  );

  server.registerTool(
    "cloneItem",
    {
      description:
        "Duplicate an item (new id, returned). Defaults to placing the copy right after the original on the same track; pass start/trackId to override.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        start: z.number().nonnegative().optional(),
        trackId: z.string().optional(),
      },
    },
    async ({ projectId, itemId, start, trackId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "cloneItem", args: { itemId, start, trackId } }],
          (before, after) => ({
            summary: `Cloned ${itemId}.`,
            affectedItemIds: newItemIds(before, after),
          }),
        );
      }),
  );

  server.registerTool(
    "writeKeyframes",
    {
      description:
        "Add/replace keyframes for a single property on an item. property is a path: transform.x, transform.scale, transform.opacity, opacity, volume, or effect:<name>.<param> (only animatable params). keyframes:[{time,value,easing?}] where TIME IS ITEM-LOCAL: 0 = item start, max = item duration. merge (default true) keeps other properties' keyframes; false clears all first. Example fade-in on a 3s clip: property 'transform.opacity', [{time:0,value:0},{time:0.5,value:1}].",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        property: z.string(),
        keyframes: z
          .array(
            z.object({
              time: z.number().nonnegative(),
              value: z.number(),
              easing: easingSchema.optional(),
            }),
          )
          .min(1),
        merge: z.boolean().optional(),
      },
    },
    async ({ projectId, itemId, property, keyframes, merge }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const kfs = keyframes.map((k) => ({ property, ...k }));
        return mutate(
          id,
          [
            {
              op: "writeKeyframes",
              args: {
                itemId,
                keyframes: kfs,
                mode: merge === false ? "replace" : "merge",
              },
            },
          ],
          () => ({
            summary: `Wrote ${keyframes.length} keyframe(s) on ${itemId}.${property}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "writeEffects",
    {
      description:
        "Add, update, remove, or replace effects on an item. mode:'add' appends effects:[{name,params?}]; 'update' patches by effect id (params via {name:id, params}); 'remove' drops effect ids; 'replace' clears then adds. Check getEffectDetails for valid params and supportedTypes first.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        mode: z.enum(["add", "update", "remove", "replace"]),
        effects: z
          .array(
            z.object({
              name: z.string().describe("Effect registry name, OR effect id for update/remove."),
              params: z.record(z.union([z.number(), z.string(), z.boolean()])).optional(),
              enabled: z.boolean().optional(),
            }),
          )
          .optional(),
      },
    },
    async ({ projectId, itemId, mode, effects }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const args: Record<string, unknown> = { itemId };
        const list = effects ?? [];
        if (mode === "add") {
          args.add = list.map((e) => ({ name: e.name, params: e.params, enabled: e.enabled }));
        } else if (mode === "replace") {
          // Clear all then add: two-pass via remove of existing + add.
          const project = await loadProject(id);
          const item = requireItem(project, itemId);
          args.remove = item.effects.map((e) => e.id);
          args.add = list.map((e) => ({ name: e.name, params: e.params, enabled: e.enabled }));
        } else if (mode === "update") {
          args.update = list.map((e) => ({ id: e.name, params: e.params, enabled: e.enabled }));
        } else if (mode === "remove") {
          args.remove = list.map((e) => e.name);
        }
        return mutate(
          id,
          [{ op: "writeEffects", args }],
          (before, after) => {
            const item = findItem(after, itemId)?.item;
            return {
              summary: `writeEffects(${mode}) on ${itemId}; item now has ${item?.effects.length ?? 0} effect(s).`,
              affectedItemIds: [itemId],
            };
          },
        );
      }),
  );

  server.registerTool(
    "createMask",
    {
      description:
        "Add a mask to an item. shape: rect | ellipse | path. Pass points (required for path; optional bounds for rect/ellipse), feather (px), inverted.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        shape: z.enum(["rect", "ellipse", "path"]),
        points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
        feather: z.number().nonnegative().optional(),
        inverted: z.boolean().optional(),
      },
    },
    async ({ projectId, itemId, shape, points, feather, inverted }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const mask: Record<string, unknown> = { shape };
        if (points) mask.points = points;
        if (feather != null) mask.feather = feather;
        if (inverted != null) mask.inverted = inverted;
        return mutate(
          id,
          [{ op: "setMask", args: { itemId, mask } }],
          () => ({
            summary: `Added ${shape} mask to ${itemId}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "editMaskProperties",
    {
      description:
        "Update an existing mask's properties (feather, inverted, points, shape) by re-setting the whole mask merged with a patch.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        patch: z.object({
          shape: z.enum(["rect", "ellipse", "path"]).optional(),
          points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
          feather: z.number().nonnegative().optional(),
          inverted: z.boolean().optional(),
        }),
      },
    },
    async ({ projectId, itemId, patch }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        const item = requireItem(project, itemId);
        if (!item.mask) throw new Error(`MASK_NOT_FOUND: ${itemId} has no mask`);
        const mask = { ...item.mask, ...patch };
        return mutate(
          id,
          [{ op: "setMask", args: { itemId, mask } }],
          () => ({
            summary: `Edited mask on ${itemId}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "removeMask",
    {
      description: "Remove an item's mask.",
      inputSchema: { ...projectIdParam, itemId: z.string() },
    },
    async ({ projectId, itemId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "removeMask", args: { itemId } }],
          () => ({
            summary: `Removed mask from ${itemId}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "setTimeRemap",
    {
      description:
        "Set playback speed for a video/audio item. speed>1 fast, <1 slow-mo. Pass reverse to play backward. maintainPitch is accepted but audio pitch handling arrives with export (Wave 2b).",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        speed: z.number().positive(),
        reverse: z.boolean().optional(),
        maintainPitch: z.boolean().optional(),
      },
    },
    async ({ projectId, itemId, speed, reverse }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const timeRemap: Record<string, unknown> = { speed };
        if (reverse != null) timeRemap.reverse = reverse;
        return mutate(
          id,
          [{ op: "setTimeRemap", args: { itemId, timeRemap } }],
          () => ({
            summary: `Set ${itemId} speed to ${speed}x${reverse ? " reversed" : ""}.`,
            affectedItemIds: [itemId],
          }),
        );
      }),
  );

  server.registerTool(
    "setVolume",
    {
      description:
        "Set a video/audio item's volume (0=mute, 1=unity, up to 2). fadeIn/fadeOut (seconds) apply to audio items.",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        volume: z.number().min(0).max(2),
        fadeIn: z.number().nonnegative().optional(),
        fadeOut: z.number().nonnegative().optional(),
      },
    },
    async ({ projectId, itemId, volume, fadeIn, fadeOut }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const ops: { op: string; args?: unknown }[] = [
          { op: "setVolume", args: { itemId, volume } },
        ];
        if (fadeIn != null || fadeOut != null) {
          const patch: Record<string, unknown> = {};
          if (fadeIn != null) patch.fadeIn = fadeIn;
          if (fadeOut != null) patch.fadeOut = fadeOut;
          ops.push({ op: "editItemProperties", args: { itemId, patch } });
        }
        return mutate(id, ops, () => ({
          summary: `Set ${itemId} volume to ${volume}.`,
          affectedItemIds: [itemId],
        }));
      }),
  );

  server.registerTool(
    "consolidateTracks",
    {
      description:
        "Remove empty tracks and reindex the remaining tracks 1..n in order. Tidies the timeline.",
      inputSchema: { ...projectIdParam },
    },
    async ({ projectId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "consolidateTracks", args: {} }],
          () => ({ summary: "Consolidated tracks.", affectedItemIds: [] }),
        );
      }),
  );

  server.registerTool(
    "resizeCanvas",
    {
      description:
        "Change the output canvas dimensions (and optionally fps). E.g. 1080x1920 for vertical. Does not move items.",
      inputSchema: {
        ...projectIdParam,
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        fps: z.number().positive().optional(),
      },
    },
    async ({ projectId, width, height, fps }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "resizeCanvas", args: { width, height, fps } }],
          () => ({
            summary: `Resized canvas to ${width}x${height}${fps ? ` @ ${fps}fps` : ""}.`,
            affectedItemIds: [],
          }),
        );
      }),
  );

  /* ============================ Export =========================== */

  server.registerTool(
    "exportProject",
    {
      description:
        "Queue a server-side MP4 export of the project. Returns {jobId}; poll getExportStatus for progress and the output URL. Requires the render module (Wave 2b); until then returns a not-ready error.",
      inputSchema: {
        ...projectIdParam,
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        crf: z.number().int().min(0).max(51).optional(),
      },
    },
    async ({ projectId, width, height, crf }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        await loadProject(id);
        const renderer = await loadRenderer();
        const enqueue = renderer?.enqueueExport as
          | ((projectId: string, opts?: Record<string, unknown>) => Promise<string>)
          | undefined;
        if (typeof enqueue !== "function") {
          return errorContent(
            "EXPORT_NOT_AVAILABLE: The render/export module is not available yet (Wave 2b). Export will work once the render queue is implemented.",
          );
        }
        // Wave 2b's enqueueExport creates its own exports row and returns the id.
        const jobId = await enqueue(id, { width, height, crf });
        return jsonContent({ jobId });
      }),
  );

  server.registerTool(
    "getExportStatus",
    {
      description:
        "Get the status of an export job: queued | rendering | done | error, progress 0..1, and outputUrl when done.",
      inputSchema: { jobId: z.string() },
    },
    async ({ jobId }) =>
      guard(async () => {
        // Prefer the render module's job view (has the canonical outputUrl);
        // fall back to the exports table directly if the renderer is absent.
        const renderer = await loadRenderer();
        const getJob = renderer?.getExportJob as
          | ((jobId: string) => Promise<{
              jobId: string;
              status: string;
              progress: number;
              outputUrl?: string;
              error?: string;
            } | null>)
          | undefined;
        if (typeof getJob === "function") {
          const job = await getJob(jobId);
          if (!job) throw new Error(`NOT_FOUND: export job ${jobId}`);
          return jsonContent(job);
        }
        const row = await getExport(jobId);
        if (!row) throw new Error(`NOT_FOUND: export job ${jobId}`);
        return jsonContent({
          jobId: row.jobId,
          status: row.status,
          progress: row.progress,
          outputUrl: row.outputPath
            ? `/media/renders/${basename(row.outputPath)}`
            : undefined,
          error: row.error,
        });
      }),
  );

  /* ============================ Search / import =========================== */

  server.registerTool(
    "searchProjectAssets",
    {
      description:
        "Semantic search over the project's assets. Ranks results by CLIP visual similarity (query vs stored frame embeddings) AND MiniLM transcript similarity (query vs spoken utterances), merged. Returns {assetId, matchType:'visual'|'transcript'|'substring', score, timestamp?, snippet?, thumbUrl?}. Falls back to substring match over filename/tags/transcript when embeddings are unavailable (analysis not finished).",
      inputSchema: {
        ...projectIdParam,
        query: z.string(),
        limit: z.number().int().positive().max(50).optional(),
      },
    },
    async ({ projectId, query, limit }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        await loadProject(id);
        const assets = await dbListAssets(id);
        const { results, mode } = await semanticSearch(
          query,
          assets,
          limit ?? 12,
        );
        return jsonContent({
          query,
          mode,
          results,
          count: results.length,
        });
      }),
  );

  server.registerTool(
    "detectFillers",
    {
      description:
        "Scan the transcripts of timeline video/audio items for filler words (um, uh, like, you know, so, actually…) and dead-air silences (>1.5s gaps between words). Returns {itemId, kind:'filler'|'silence', text?, start, end} ranges in TIMELINE seconds, plus guidance. Pass the ranges to removeRanges (then close gaps with moveItem) to tighten the edit.",
      inputSchema: {
        ...projectIdParam,
        startSeconds: z.number().optional(),
        endSeconds: z.number().optional(),
      },
    },
    async ({ projectId, startSeconds, endSeconds }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        const assets = await dbListAssets(id);
        const hits = detectFillersImpl(project, assets, {
          start: startSeconds,
          end: endSeconds,
        });
        const fillers = hits.filter((h) => h.kind === "filler").length;
        const silences = hits.filter((h) => h.kind === "silence").length;
        return jsonContent({
          count: hits.length,
          fillers,
          silences,
          hits,
          guidance:
            hits.length === 0
              ? "No fillers or long silences found (or no timeline transcript available yet)."
              : "To cut these out: group ranges by itemId and call removeRanges({itemId, ranges}) for each item (this splits around and deletes the ranges, leaving gaps in place). Then close the gaps with moveItem, or consolidateTracks. Review before deleting — filler detection is heuristic.",
        });
      }),
  );

  server.registerTool(
    "removeRanges",
    {
      description:
        "Cut one or more TIMELINE-second ranges out of a single item: the item is split around each range and the in-range segments are deleted. NOTHING else shifts — gaps remain where segments were (close them with moveItem). Ranges must lie within the item's bounds and not overlap. Ideal follow-up to detectFillers. The leftmost surviving segment keeps the item's id; later segments get new ids (returned).",
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        ranges: z
          .array(
            z.object({
              start: z.number().nonnegative(),
              end: z.number().nonnegative(),
            }),
          )
          .min(1),
      },
    },
    async ({ projectId, itemId, ranges }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "removeRanges", args: { itemId, ranges } }],
          (before, after) => ({
            summary: `Removed ${ranges.length} range(s) from ${itemId}.`,
            affectedItemIds: [
              ...(findItem(after, itemId) ? [itemId] : []),
              ...newItemIds(before, after),
            ],
          }),
        );
      }),
  );

  server.registerTool(
    "setReferenceVideo",
    {
      description:
        "Designate a project asset as the style REFERENCE video (or pass assetId:null to clear it). A reference is inspiration for pacing/framing/tone — it is NOT placed on the timeline. Inspect it with viewReferenceVideo.",
      inputSchema: {
        ...projectIdParam,
        assetId: z
          .string()
          .nullable()
          .describe("Asset id to set as reference, or null to clear."),
      },
    },
    async ({ projectId, assetId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        if (assetId !== null) {
          const assets = await dbListAssets(id);
          if (!assets.some((a) => a.id === assetId)) {
            throw new Error(`ASSET_NOT_FOUND: ${assetId}`);
          }
        }
        return mutate(
          id,
          [{ op: "setReferenceVideo", args: { assetId } }],
          () => ({
            summary:
              assetId === null
                ? "Cleared the project reference video."
                : `Set reference video to ${assetId}.`,
            affectedItemIds: [],
          }),
        );
      }),
  );

  server.registerTool(
    "viewReferenceVideo",
    {
      description:
        "Return a style report for the project's reference video (set via setReferenceVideo): shot rhythm (avg shot length + pace from scene cuts), a tag summary, and a transcript gist. Use it for STYLE guidance only — the reference is not timeline footage. Optionally pass assetId to report on a specific asset instead.",
      inputSchema: {
        ...projectIdParam,
        assetId: z.string().optional(),
      },
    },
    async ({ projectId, assetId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        const targetId =
          assetId ??
          (project as { referenceAssetId?: string }).referenceAssetId;
        if (!targetId) {
          throw new Error(
            "NO_REFERENCE: No reference video is set. Call setReferenceVideo({assetId}) first, or pass assetId.",
          );
        }
        const assets = await dbListAssets(id);
        const asset = assets.find((a) => a.id === targetId);
        if (!asset) throw new Error(`ASSET_NOT_FOUND: ${targetId}`);
        const report = buildReferenceReport(asset);
        return {
          content: [{ type: "text" as const, text: report.report }],
        };
      }),
  );

  server.registerTool(
    "importFromDir",
    {
      description:
        "Import media files from the local data/import/ folder into the project as assets (reuses the upload processing pipeline). path is relative to data/import/ — a single file or a subfolder; omit to import everything in data/import/. Paths outside data/import/ are rejected.",
      inputSchema: {
        ...projectIdParam,
        path: z
          .string()
          .optional()
          .describe(
            "Relative path under data/import/ (file or subfolder). Omit to import the whole import dir.",
          ),
      },
    },
    async ({ projectId, path }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        await loadProject(id);
        await mkdir(IMPORT_DIR, { recursive: true });

        // Resolve + sandbox: the target must live inside IMPORT_DIR.
        const target = path ? resolve(IMPORT_DIR, path) : IMPORT_DIR;
        const rel = relative(IMPORT_DIR, target);
        if (rel.startsWith("..") || isAbsolute(rel)) {
          throw new Error(
            "PATH_OUTSIDE_IMPORT_DIR: path must be inside data/import/.",
          );
        }

        const files = await collectImportFiles(target);
        if (files.length === 0) {
          throw new Error(
            "NO_FILES: No importable media files found under data/import/" +
              (path ? `${path}` : "") +
              ". Drop files there first.",
          );
        }

        const imported: unknown[] = [];
        const skipped: string[] = [];
        for (const file of files) {
          try {
            const buf = await readFile(file);
            const asset = await ingestAssetBytes(id, basename(file), buf);
            imported.push(toAssetJson(asset));
          } catch {
            skipped.push(basename(file));
          }
        }
        return jsonContent({
          projectId: id,
          imported,
          importedCount: imported.length,
          skipped,
        });
      }),
  );
}

/* -------------------------------------------------------------------------- */
/* Local utilities                                                            */
/* -------------------------------------------------------------------------- */

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** Recursively collect files under a path (or the single file itself). */
async function collectImportFiles(target: string): Promise<string[]> {
  const entries = await readdir(target, { withFileTypes: true }).catch(
    () => null,
  );
  if (entries === null) {
    // Not a directory — treat as a single file.
    return [target];
  }
  const out: string[] = [];
  for (const e of entries) {
    const full = resolve(target, e.name);
    if (e.isDirectory()) out.push(...(await collectImportFiles(full)));
    else if (e.isFile()) out.push(full);
  }
  return out;
}
