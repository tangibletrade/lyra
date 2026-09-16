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
  STYLE_PRESETS,
  TEMPLATE_PRESETS,
  getStylePreset,
  getTemplatePreset,
  resolveLayout,
  LAYOUT_ZONE_NAMES,
  type ContextInclude,
  type LayoutAnchor,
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
import { ingestAssetFromPath, ingestAssetBytes } from "../media/assets.js";
import { applyOps } from "../services/apply-ops.js";
import { DATA_DIR } from "../paths.js";
import { AGENT_OVERVIEW } from "./overview.js";
import { personaBlockForProject } from "../personas/inject.js";
import { getPersona } from "../personas/store.js";
import { brandBlockForProject, brandKitForProject, brandCaptionStyle } from "../brand/apply.js";
import {
  MOTION_PRESETS,
  PRESET_NAMES,
  isKnownPreset,
  presetsByCategory,
} from "./presets.js";
import {
  timelineUtterances,
  timelineWords,
} from "../ai/transcript-map.js";
import { buildCaptionOps, CaptionBuildError } from "../ai/caption-ops.js";
import { detectFillers as detectFillersImpl } from "../ai/fillers.js";
import {
  getUserTemplate,
  projectFromSkeleton,
} from "../services/templates.js";
import { semanticSearch } from "../ai/search.js";
import { buildReferenceReport } from "../ai/reference.js";
import { planPacing, PacingError } from "../ai/pacing-ops.js";
import { buildReferenceDraft, DraftBuildRequestError } from "../routes/draft.js";
import { enqueueRemoveBackground } from "../ai/remove-bg.js";
import { readUiState } from "../services/ui-state.js";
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
import { currentMutationSourceKind } from "./mutation-context.js";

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

/**
 * M2 Layout DSL — an optional `anchor` param on the add tools. A bare zone name
 * or an object {zone, inset?, offset?, platform?}. Resolves server-side to a
 * transform x/y against the project canvas at add-time (raw transform.x/y still
 * works and takes precedence if both are given).
 */
const layoutZoneEnum = z.enum(
  LAYOUT_ZONE_NAMES as unknown as [string, ...string[]],
);
const anchorShape = z
  .union([
    layoutZoneEnum,
    z.object({
      zone: layoutZoneEnum,
      inset: z
        .union([z.number(), z.object({ x: z.number(), y: z.number() })])
        .optional(),
      offset: z.object({ x: z.number(), y: z.number() }).optional(),
      platform: z.enum(["tiktok", "reels", "shorts"]).optional(),
    }),
  ])
  .describe(
    `Named layout anchor (Layout DSL) — resolves to a transform x/y against the project canvas at add-time, so you don't compute pixels. Zones: ${LAYOUT_ZONE_NAMES.join(", ")}. For vertical/social, prefer 'safe-zone-centered' (clears the TikTok/Reels action rail + caption band) or 'title-safe'/'lower-third'. Object form adds {inset, offset, platform}. Ignored if an explicit transform.x/y is also given.`,
  );

/**
 * Resolve an optional `anchor` into an item transform x/y against a project's
 * canvas, merging onto any explicit transform (explicit x/y win). Returns the
 * transform to attach to the item (or the original transform when no anchor).
 */
function applyAnchor(
  anchor: unknown,
  project: Project,
  transform: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (anchor == null) return transform;
  const { x, y } = resolveLayout(
    anchor as LayoutAnchor | LayoutAnchor["zone"],
    { width: project.width, height: project.height },
  );
  // Explicit x/y on the passed transform take precedence over the anchor.
  return {
    x,
    y,
    ...(transform ?? {}),
  };
}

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
  const { project, version } = await applyOps(projectId, ops, {
    source: {
      // "mcp" by default; the in-app chat loop runs handlers inside
      // withMutationSourceKind("chat", …) so its edits light up the editor's
      // "Follow Claude" presence with source kind "chat".
      kind: currentMutationSourceKind(),
      label: ops.length === 1 ? ops[0]?.op : `${ops.length} ops`,
    },
  });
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

/* -------------------------------------------------------------------------- */
/* Data-driven tool registry                                                  */
/* -------------------------------------------------------------------------- */

/** The raw shape passed to `server.registerTool` as `inputSchema`. */
export type ToolInputSchema = Record<string, z.ZodTypeAny>;

/**
 * A single tool definition, decoupled from the MCP server. The MCP transports
 * register these on an `McpServer`; the in-app chat loop converts each schema
 * to JSON schema for the Anthropic tools param and invokes `handler` directly.
 * Both consume the exact same array, so a chat edit is byte-identical to an MCP
 * edit (same handler, same `applyOps` path, same WS broadcast).
 */
export interface ToolDef {
  name: string;
  config: { description: string; inputSchema: ToolInputSchema };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any) => Promise<{ content: any[]; isError?: boolean }>;
}

/**
 * The flat `register` shape Agent F's `registerCheckpointTools` expects:
 * (name, description, inputSchema, handler). We adapt it to push `ToolDef`s so
 * checkpoint tools land on BOTH the MCP surface and the chat loop.
 */
export type RegisterCheckpointFn = (
  name: string,
  description: string,
  inputSchema: ToolInputSchema,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any) => Promise<{ content: any[]; isError?: boolean }>,
) => void;

/** Additional tool registrars (e.g. Agent F's checkpoint tools). */
const extraRegistrars: Array<
  (register: RegisterCheckpointFn, deps: ToolDeps) => void
> = [];

/**
 * Register an extra tool group. Called once at boot after dynamically importing
 * an optional module (see `loadOptionalToolModules`). We simply append.
 */
export function registerExtraTools(
  fn: (register: RegisterCheckpointFn, deps: ToolDeps) => void,
): void {
  extraRegistrars.push(fn);
}

/**
 * Best-effort dynamic load of optional tool modules that concurrent agents may
 * add. Currently: Agent F's `mcp/tools-checkpoints.ts`, exporting
 * `registerCheckpointTools(register, deps)` with a flat
 * (name, description, inputSchema, handler) register signature. If the module
 * is absent (F hasn't landed), this is a no-op. Call once during engine boot.
 */
export async function loadOptionalToolModules(): Promise<void> {
  try {
    const mod = (await import("./tools-checkpoints.js")) as {
      registerCheckpointTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerCheckpointTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerCheckpointTools!(register, deps),
      );
    }
  } catch {
    // tools-checkpoints.ts not present — fine.
  }

  // Vision-index inspection + bulk re-index (visionIndexStatus, reindexVision).
  // Same flat register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-vision.js")) as {
      registerVisionTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerVisionTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerVisionTools!(register, deps),
      );
    }
  } catch {
    // tools-vision.ts not present — fine.
  }

  // The agent skill layer (listSkills, loadSkill). Same flat register
  // signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-skills.js")) as {
      registerSkillTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerSkillTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerSkillTools!(register, deps),
      );
    }
  } catch {
    // tools-skills.ts not present — fine.
  }

  // Wave 9 (Agent I): trend-scout tools (refreshTrendingPresets,
  // browseTrendingPresets). Same flat register signature.
  try {
    const mod = (await import("./tools-trends.js")) as {
      registerTrendTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerTrendTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerTrendTools!(register, deps),
      );
    }
  } catch {
    // tools-trends.ts not present — fine.
  }

  // Wave 8 (Agent G): article-writer tool (writeArticle). Same flat register
  // signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-article.js")) as {
      registerArticleTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerArticleTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerArticleTools!(register, deps),
      );
    }
  } catch {
    // tools-article.ts not present — fine.
  }

  // Wave 8 (Agent H): thumbnail tools (createThumbnail, listThumbnailPresets).
  // Same flat register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-thumbnails.js")) as {
      registerThumbnailTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerThumbnailTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerThumbnailTools!(register, deps),
      );
    }
  } catch {
    // tools-thumbnails.ts not present — fine.
  }

  // Wave 12B (Agent 12B): beat-sync tools (analyzeBeats, cutToBeats). Same flat
  // register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-beats.js")) as {
      registerBeatTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerBeatTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerBeatTools!(register, deps),
      );
    }
  } catch {
    // tools-beats.ts not present — fine.
  }

  // Wave 13R (Agent 13R): auto-reframe tool (autoReframe). Same flat register
  // signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-reframe.js")) as {
      registerReframeTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerReframeTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerReframeTools!(register, deps),
      );
    }
  } catch {
    // tools-reframe.ts not present — fine.
  }

  // Wave 15-P2 (Agent 15-P2): stock media + export matrix tools
  // (searchStockMedia, importStockMedia, exportMatrix). Same flat register
  // signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-stock.js")) as {
      registerStockTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerStockTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerStockTools!(register, deps),
      );
    }
  } catch {
    // tools-stock.ts not present — fine.
  }

  // Wave 15-P1 (Agent 15-P1): audio tools (duckMusic, fixAudio). Same flat
  // register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-audio.js")) as {
      registerAudioTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerAudioTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerAudioTools!(register, deps),
      );
    }
  } catch {
    // tools-audio.ts not present — fine.
  }

  // Wave 16-Q2: user-template tools (saveAsTemplate, listMyTemplates,
  // createFromTemplate). Same flat register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-templates.js")) as {
      registerTemplateTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerTemplateTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerTemplateTools!(register, deps),
      );
    }
  } catch {
    // tools-templates.ts not present — fine.
  }

  // Wave 16-Q1 (Agent 16-Q1): b-roll suggestion tool (suggestBroll). Same flat
  // register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-broll.js")) as {
      registerBrollTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerBrollTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerBrollTools!(register, deps),
      );
    }
  } catch {
    // tools-broll.ts not present — fine.
  }

  // Wave 16-Q1 (Agent 16-Q1): transitions tool (setTransition). Same flat
  // register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-transitions.js")) as {
      registerTransitionTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerTransitionTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerTransitionTools!(register, deps),
      );
    }
  } catch {
    // tools-transitions.ts not present — fine.
  }

  // Wave 17: persona ("mode") tools (listPersonas, setPersona, createPersona,
  // updatePersona). Same flat register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-persona.js")) as {
      registerPersonaTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerPersonaTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerPersonaTools!(register, deps),
      );
    }
  } catch {
    // tools-persona.ts not present — fine.
  }

  // Wave 17: meme toolkit tools (listSfx, addSfx, crashZoom, freezeScratch,
  // impactCaption, shake, emphasisZooms). Same flat register signature.
  try {
    const mod = (await import("./tools-meme.js")) as {
      registerMemeTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerMemeTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerMemeTools!(register, deps),
      );
    }
  } catch {
    // tools-meme.ts not present — fine.
  }

  // Wave 18: Clip Farm tools (runClipFarm, getFarmStatus, listFarmClips). Same
  // flat register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-farm.js")) as {
      registerFarmTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerFarmTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerFarmTools!(register, deps),
      );
    }
  } catch {
    // tools-farm.ts not present — fine.
  }

  // M1: Brand Kit tools (ingestBrandKit, createBrandKit, listBrandKits,
  // updateBrandKit, applyBrandKit). Same flat register signature. Absent → no-op.
  try {
    const mod = (await import("./tools-brand.js")) as {
      registerBrandTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerBrandTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerBrandTools!(register, deps),
      );
    }
  } catch {
    // tools-brand.ts not present — fine.
  }

  // G2 (Agent G2): NLE export tool (exportNLE → FCPXML / CMX3600 EDL). Same flat
  // register signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-nle.js")) as {
      registerNleTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerNleTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerNleTools!(register, deps),
      );
    }
  } catch {
    // tools-nle.ts not present — fine.
  }

  // Wave 19 (G1): generative-timeline tools (generateMedia, regenerateAsset,
  // generateVariations, listGenProviders, getGenJob). Same flat register
  // signature. Absent module → no-op.
  try {
    const mod = (await import("./tools-gen.js")) as {
      registerGenTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerGenTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerGenTools!(register, deps),
      );
    }
  } catch {
    // tools-gen.ts not present — fine.
  }

  // SAM2-SPEC.md: smart-mask tool (smartMask — prompt-driven subject
  // detection -> single-frame path mask). Same flat register signature.
  // Absent module → no-op.
  try {
    const mod = (await import("./tools-masks.js")) as {
      registerMaskTools?: (
        register: RegisterCheckpointFn,
        deps?: ToolDeps,
      ) => void;
    };
    if (typeof mod.registerMaskTools === "function") {
      registerExtraTools((register, deps) =>
        mod.registerMaskTools!(register, deps),
      );
    }
  } catch {
    // tools-masks.ts not present — fine.
  }
}

/**
 * Build the full ordered list of Lyra tool definitions. This is the single
 * source of truth for the tool surface. `registerTools` registers them on an
 * MCP server; the chat loop consumes them directly.
 */
export function buildToolDefs(deps: ToolDeps = {}): ToolDef[] {
  const loadRenderer = deps.loadRenderer ?? defaultLoadRenderer;
  const defs: ToolDef[] = [];

  /**
   * Local shim so the body below can keep its `server.registerTool(name, cfg,
   * handler)` shape verbatim (MCP behavior byte-identical) while we actually
   * capture each def into `defs`.
   */
  const server = {
    registerTool<S extends ToolInputSchema>(
      name: string,
      config: { description: string; inputSchema: S },
      handler: (
        args: { [K in keyof S]: z.infer<S[K]> },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ) => Promise<{ content: any[]; isError?: boolean }>,
    ) {
      defs.push({
        name,
        config,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        handler: handler as (args: any) => Promise<{ content: any[]; isError?: boolean }>,
      });
    },
  };

  /* ======================= Orientation / read ======================= */

  server.registerTool(
    "getAgentOverview",
    {
      description:
        "READ THIS FIRST. Returns a markdown orientation for editing Lyra: the workflow, ID system, track layering (track 1 is topmost), canvas coordinates (top-left origin), effects/keyframe rules, batching, and recovery guidance. Call once at the start of a session before other tools. When the (active) project has a persona ('mode') set, its guidance block is appended.",
      inputSchema: { ...projectIdParam },
    },
    async ({ projectId }) =>
      guard(async () => {
        // Wave 17: append the active persona block when a project has one. Falls
        // back to the bare overview when there's no active/resolvable project.
        let pid: string | null = projectId ?? getActiveProject();
        if (!pid) {
          try {
            pid = await resolveProjectId();
          } catch {
            pid = null;
          }
        }
        const personaBlock = pid ? await personaBlockForProject(pid) : "";
        // M1: append the brand kit block when the project has a kit attached.
        const brandBlock = pid ? await brandBlockForProject(pid).catch(() => "") : "";
        const text = [AGENT_OVERVIEW, personaBlock, brandBlock]
          .filter(Boolean)
          .join("\n\n---\n\n");
        return { content: [{ type: "text" as const, text }] };
      }),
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
        "Create a new empty Lyra project and make it active. Defaults 1920x1080 @ 30fps. Use width/height 1080x1920 for vertical/social video, OR pass a template name (see browseTemplatesAndStyles) to seed the canvas and a styleName to seed the project-wide fonts/colors, OR pass userTemplateId (see listMyTemplates) to rebuild a saved template's layout/style/canvas with empty media slots. Explicit width/height/fps override the template.",
      inputSchema: {
        name: z.string().optional().describe("Project name (default Untitled)."),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        fps: z.number().positive().optional(),
        template: z
          .string()
          .optional()
          .describe("Template preset name → seeds canvas (browseTemplatesAndStyles)."),
        styleName: z
          .string()
          .optional()
          .describe("Style preset name → seeds project.style (browseTemplatesAndStyles)."),
        userTemplateId: z
          .string()
          .optional()
          .describe("Saved user template id (utpl_…, see listMyTemplates) → rebuilds structure/style/canvas with empty media slots."),
      },
    },
    async ({ name, width, height, fps, template, styleName, userTemplateId }) =>
      guard(async () => {
        const id = `proj_${nanoid(10)}`;

        // Wave 16-Q2: create from a saved user template (empty media slots).
        if (userTemplateId) {
          const tpl = await getUserTemplate(userTemplateId);
          if (!tpl) throw new Error(`NOT_FOUND: template not found: ${userTemplateId}`);
          const built = projectFromSkeleton(tpl.skeleton, id, name ?? tpl.name);
          const project = Project.parse({
            ...built.project,
            width: width ?? built.project.width,
            height: height ?? built.project.height,
            fps: fps ?? built.project.fps,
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
              template: project.template,
              style: project.style,
              version: project.version,
            },
            fromTemplate: tpl.id,
            slotCount: built.slotCount,
            contextLite: contextLite(project),
          });
        }

        const base = emptyProject(id, name ?? "Untitled");
        const tmpl = template ? getTemplatePreset(template) : undefined;
        const canvas = tmpl?.canvas;
        let style: Project["style"];
        if (styleName) {
          const s = getStylePreset(styleName);
          if (s) {
            const { description: _d, ...rest } = s;
            void _d;
            style = rest;
          }
        }
        const project = Project.parse({
          ...base,
          width: width ?? canvas?.width ?? base.width,
          height: height ?? canvas?.height ?? base.height,
          fps: fps ?? canvas?.fps ?? base.fps,
          ...(tmpl ? { template: tmpl.name } : {}),
          ...(style ? { style } : {}),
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
            template: project.template,
            style: project.style,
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
        "The primary orientation tool. Returns a lightweight track/item overview by default. Pass include for detail: 'content' (full item fields), 'effects', 'keyframes', 'masks', or 'transcript'/'transcript_words' (per-asset speech — empty until Wave 3). Scope to a time window with startSeconds/endSeconds. Re-fetch whenever time has passed or the user may have edited. Also includes a `uiState` block: the browser's live selection and playhead, when a tab has posted one recently (see `uiState.stale`).",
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

        // Ephemeral browser UI state (selection/playhead/zoom) — never part of
        // the timeline document, so it's appended here rather than folded into
        // `ctx.detail`. `readUiState` enforces a TTL: past it (or if no editor
        // has ever posted) this comes back `stale:true` with no coordinates,
        // which the agent must treat as "unknown", not "playhead 0".
        const ui = readUiState(id);
        (ctx as unknown as Record<string, unknown>).uiState = ui.stale
          ? { stale: true, updatedAt: ui.updatedAt }
          : {
              stale: false,
              selection: ui.selection,
              playhead: ui.playhead,
              zoom: ui.zoom ?? null,
              range: ui.range ?? null,
              updatedAt: ui.updatedAt,
            };

        return jsonContent(ctx);
      }),
  );

  server.registerTool(
    "viewEditorState",
    {
      description:
        "The user's live editor selection and playhead, without the timeline overview `context()` carries. Use this for 'this clip' / 'here' instructions when you don't otherwise need a full context() refresh. Ephemeral: it comes from whatever browser tab last posted it (a plain REST POST from the editor, not the timeline document), so it can be `stale` (no tab has posted within the last 60s, or ever) — never fabricate a selection or playhead when stale is true. There is currently NO highlighted-range concept in the editor (the ruler drag gesture doesn't exist yet), so `range` is always null; do not infer a range from selection order.",
      inputSchema: { ...projectIdParam },
    },
    async ({ projectId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        await loadProject(id);
        const ui = readUiState(id);
        return jsonContent(
          ui.stale
            ? { stale: true, updatedAt: ui.updatedAt }
            : {
                stale: false,
                selection: ui.selection,
                playhead: ui.playhead,
                zoom: ui.zoom ?? null,
                range: ui.range ?? null,
                clientId: ui.clientId,
                updatedAt: ui.updatedAt,
              },
        );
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
        "Add a text overlay. Requires text, start, end (timeline seconds). Optional fontSize, fill (hex color), fontFamily, align (left/center/right), transform, and background {color,padding,radius}. Prefer `anchor` (a named layout zone like 'lower-third' or 'safe-zone-centered') over hand-computed transform x/y. Lands on an overlay track by default.",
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
        anchor: anchorShape.optional(),
        background: z
          .object({
            color: z.string(),
            padding: z.number().nonnegative().optional(),
            radius: z.number().nonnegative().optional(),
          })
          .optional(),
      },
    },
    async ({ projectId, trackId, anchor, transform, ...rest }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        const resolvedTransform = applyAnchor(anchor, project, transform);
        const item: Record<string, unknown> = { type: "text", ...rest };
        if (resolvedTransform) item.transform = resolvedTransform;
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
        "Add a shape overlay: rect, ellipse, arrow, or line. Requires shape, start, end. Optional fill, stroke {color,width}, transform, and points (for line/arrow). Prefer `anchor` (a named layout zone) over hand-computed transform x/y.",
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
        anchor: anchorShape.optional(),
        points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
      },
    },
    async ({ projectId, trackId, anchor, transform, ...rest }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        const resolvedTransform = applyAnchor(anchor, project, transform);
        const item: Record<string, unknown> = { type: "shape", ...rest };
        if (resolvedTransform) item.transform = resolvedTransform;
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
        "Add caption items (one per chunk of up to 5 words) to an overlay track. Pass explicit utterances:[{words:[{text,start,end}], speaker?}], OR omit them to auto-build captions from the transcripts of video/audio items already on the timeline (word times are mapped to timeline time; diarized speaker labels are carried through). style may be a template NAME (clean-bottom | karaoke-highlight | bold-center-word | subtle-lower — see listCaptionTemplates) or an inline style object. perSpeakerStyles maps a speaker label (e.g. \"SPEAKER_1\") to a template name or inline style, overriding `style` for that speaker's captions (each caption carries its speaker's style + a `speaker` field). Optional trackId (defaults to an overlay track). Only stretches of the timeline that have NO caption yet are captioned, so re-running after you extend a timeline captions just the new part instead of stacking a second full set on top of the first — pass replace:true for the old wholesale behaviour.",
      inputSchema: {
        ...projectIdParam,
        utterances: z
          .array(
            z.object({
              speaker: z.string().optional(),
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
        perSpeakerStyles: z
          .record(z.union([z.string(), z.record(z.unknown())]))
          .optional()
          .describe(
            'Per-speaker style overrides, keyed by diarized label, e.g. {"SPEAKER_1":"bold-center-word","SPEAKER_2":"karaoke-highlight"}. Value is a template name or inline CaptionStyle.',
          ),
        trackId: z.string().optional(),
        anchor: anchorShape.optional(),
        maxWordsPerCaption: z
          .number()
          .int()
          .positive()
          .max(12)
          .optional()
          .describe("Words per caption chunk (default 5)."),
        replace: z
          .boolean()
          .optional()
          .describe(
            "Re-caption stretches that already have captions instead of only filling gaps. Default false — see the tool description.",
          ),
      },
    },
    async ({
      projectId,
      utterances,
      style,
      perSpeakerStyles,
      trackId,
      anchor,
      maxWordsPerCaption,
      replace,
    }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        const chunkSize = maxWordsPerCaption ?? 5;
        // M2: an optional layout anchor positions every caption item (defaults to
        // the renderer's natural lower placement when omitted).
        const captionTransform = anchor
          ? applyAnchor(anchor, project, undefined)
          : undefined;

        // Shared with the editor's Captions button (REST /captions/plan) so the
        // two cannot drift — see ai/caption-ops.ts.
        let built;
        try {
          built = await buildCaptionOps({
            projectId: id,
            project,
            assets: await dbListAssets(id),
            utterances,
            style: style as string | Record<string, unknown> | undefined,
            perSpeakerStyles: perSpeakerStyles as
              | Record<string, string | Record<string, unknown>>
              | undefined,
            trackId,
            transform: captionTransform,
            maxWordsPerCaption: chunkSize,
            // Gap-fill by default, matching REST /captions/plan. Agents extend
            // a timeline and re-run this far more often than the editor's
            // button is pressed, and wholesale re-captioning silently stacked a
            // second full set on top of the first (24 -> 76 items, 27 pairs
            // overlapping) rather than erroring.
            onlyGaps: replace !== true,
          });
        } catch (err) {
          // Preserve the historical "CODE: message" contract for tool callers.
          if (err instanceof CaptionBuildError) {
            throw new Error(`${err.code}: ${err.message}`);
          }
          throw err;
        }
        const speakerNote =
          built.speakers.length > 0
            ? ` across ${built.speakers.length} speaker(s)`
            : "";
        return mutate(id, built.ops, (before, after) => ({
          summary: `Added ${built.count} caption item(s)${built.fromTranscripts ? " from timeline transcripts" : ""}${speakerNote}.`,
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
        `Add a motion-graphic overlay. Provide EXACTLY ONE of:
- preset — a built-in DESIGNED preset. There are ${PRESET_NAMES.length} across categories (text, lower-thirds, info-cards, panels, collages, misc) — call \`browsePresets\` to see them all with descriptions, durationHint, and which ones embed user media. Props are preset-specific (title/subtitle/accentColor, value/label, items[]…). **usesAssets presets** (panels/collages: sidePanel, framedMedia, pipCircle, photoGrid, filmstripRow, splitDuo) embed the user's footage — pass \`props.assetId\` (single) or \`props.assetIds\` (array, e.g. photoGrid takes 4) AND list those ids in \`assetRefs\` for dependency tracking. Prefer presets for common lower-thirds/titles/counters/cards. Full name list: ${PRESET_NAMES.join(", ")}.
- code — a TSX source string rendered as a LIVE React/Remotion component (custom motion graphics beyond the presets).

Dynamic-code contract (when passing \`code\`):
- **Default-export a React component**: \`export default function MG(){ … }\` (or \`export default (props)=>…\`). It is called with the item's \`props\` object as its single argument.
- **Imports are whitelisted** to two modules only: \`require("react")\` and \`require("remotion")\`. You may use Remotion hooks/components — \`useCurrentFrame\`, \`useVideoConfig\`, \`spring\`, \`interpolate\`, \`Sequence\`, \`AbsoluteFill\`, etc. No other imports resolve.
- **Global \`Lyra\`** is injected: \`{ assets, project, style, AssetVideo, AssetImg }\`. Embed the user's media with the ready-made components — \`<Lyra.AssetVideo assetId="video_1" />\` or \`<Lyra.AssetImg assetId="image_2" style={{width:'100%'}} />\` — which resolve the src from the assets map. \`Lyra.project\`/\`Lyra.style\` give canvas + project style (fonts/colors) so you can match the look.
- **List any asset ids the code references in \`assetRefs\`** (e.g. \`["video_1"]\`) for dependency tracking.
- Errors (compile or render) show a red-bordered placeholder with the message — they never crash the composition. It renders identically in the browser preview and the server export.
Requires start, end (timeline seconds); optional trackId (defaults to an overlay track).`,
      inputSchema: {
        ...projectIdParam,
        preset: z
          .string()
          .optional()
          .describe(`Built-in preset. One of: ${PRESET_NAMES.join(", ")}`),
        code: z
          .string()
          .optional()
          .describe("TSX source (default-export a component). XOR with preset."),
        props: z.record(z.unknown()).optional(),
        assetRefs: z
          .array(z.string())
          .optional()
          .describe("Asset ids the code references, e.g. ['video_1']."),
        start: z.number().nonnegative(),
        end: z.number().nonnegative(),
        trackId: z.string().optional(),
        transform: transformShape.optional(),
        anchor: anchorShape.optional(),
      },
    },
    async ({ projectId, preset, code, props, assetRefs, start, end, trackId, transform, anchor }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const hasPreset = preset != null && preset !== "";
        const hasCode = code != null && code !== "";
        if (hasPreset === hasCode) {
          throw new Error(
            "INVALID_ARGS: pass EXACTLY ONE of `preset` or `code` (not both, not neither).",
          );
        }
        const project = await loadProject(id);
        const item: Record<string, unknown> = {
          type: "motionGraphic",
          start,
          end,
        };
        const resolvedTransform = applyAnchor(anchor, project, transform);
        if (resolvedTransform) item.transform = resolvedTransform;
        if (assetRefs && assetRefs.length) item.assetRefs = assetRefs;
        if (hasPreset) {
          if (!isKnownPreset(preset!)) {
            throw new Error(
              `UNKNOWN_PRESET: "${preset}". Known presets: ${PRESET_NAMES.join(", ")}`,
            );
          }
          item.code = "";
          item.props = { preset, ...(props ?? {}) };
        } else {
          item.code = code!;
          item.props = props ?? {};
        }
        return mutate(
          id,
          [{ op: "addItem", args: { item, trackId } }],
          (before, after) => ({
            summary: hasPreset
              ? `Added ${preset} motion graphic (${start}s–${end}s).`
              : `Added custom-code motion graphic (${start}s–${end}s).`,
            affectedItemIds: newItemIds(before, after),
          }),
        );
      }),
  );

  server.registerTool(
    "browsePresets",
    {
      description:
        `List the designed motion-graphic presets, grouped by category (text, lower-thirds, info-cards, panels, collages, misc, trending). Each entry gives its name (pass to addMotionGraphic's \`preset\`), title, one-line description, durationHint (seconds — a good clip length), and usesAssets (true = embeds the user's footage via props.assetId/assetIds; also list those ids in addMotionGraphic's assetRefs). Entries with source "trending" are auto-scouted viral formats — they are dynamic-code presets; fetch their code via browseTrendingPresets and add them with addMotionGraphic's \`code\` param. Optionally filter to one category.`,
      inputSchema: {
        category: z
          .enum(["text", "lower-thirds", "info-cards", "panels", "collages", "misc", "trending"])
          .optional()
          .describe("Only return presets in this category."),
      },
    },
    async ({ category }) =>
      guard(async () => {
        const byCat = presetsByCategory();
        const builtinCats =
          category === "trending"
            ? []
            : category
              ? [category]
              : (Object.keys(byCat) as Array<keyof typeof byCat>);
        const categories: Array<{ category: string; presets: unknown[] }> = builtinCats.map(
          (cat) => ({
            category: cat,
            presets: byCat[cat].map((p) => ({
              name: p.name,
              title: p.title,
              description: p.description,
              durationHint: p.durationHint,
              usesAssets: p.usesAssets ?? false,
              props: p.props,
            })),
          }),
        );
        let trendingCount = 0;
        if (!category || category === "trending") {
          try {
            const trendsStore = await import("../trends/store.js");
            const trending = (await trendsStore.listActivePresets()).map((p) => ({
              name: p.name,
              title: p.title,
              description: p.description,
              durationHint: p.durationHint,
              usesAssets: false,
              source: "trending",
              sourceNote: p.sourceNote,
            }));
            trendingCount = trending.length;
            if (trending.length > 0 || category === "trending") {
              categories.push({ category: "trending", presets: trending });
            }
          } catch {
            // trends module unavailable — built-ins only
          }
        }
        return jsonContent({
          total: MOTION_PRESETS.length + trendingCount,
          categories,
        });
      }),
  );

  server.registerTool(
    "editMotionGraphic",
    {
      description:
        `Update a motion graphic in place (never rebuild). Choose an action:
- "updateProps" — deep-merge \`props\` onto the item's props (change title/value/color, preset params, or props read by custom code).
- "updateCode" — replace the whole TSX \`code\` string (see addMotionGraphic's dynamic-code contract). Optionally pass \`assetRefs\`.
- "patchCode" — a targeted find/replace on the stored code (\`find\` → \`replace\`); errors if \`find\` is absent or ambiguous. Best for small tweaks.`,
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        action: z.enum(["updateProps", "updateCode", "patchCode"]),
        props: z.record(z.unknown()).optional(),
        code: z.string().optional(),
        find: z.string().optional(),
        replace: z.string().optional(),
        assetRefs: z.array(z.string()).optional(),
      },
    },
    async ({ projectId, itemId, action, props, code, find, replace, assetRefs }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const patch: Record<string, unknown> = {};

        if (action === "updateProps") {
          if (!props) throw new Error("INVALID_ARGS: updateProps requires `props`.");
          patch.props = props;
        } else if (action === "updateCode") {
          if (code == null) throw new Error("INVALID_ARGS: updateCode requires `code`.");
          patch.code = code;
          if (assetRefs) patch.assetRefs = assetRefs;
          if (props) patch.props = props;
        } else {
          // patchCode: find/replace on the stored code.
          if (!find) throw new Error("INVALID_ARGS: patchCode requires `find`.");
          const project = await loadProject(id);
          const item = requireItem(project, itemId);
          const current =
            typeof (item as { code?: unknown }).code === "string"
              ? ((item as { code: string }).code)
              : "";
          const occurrences = current.split(find).length - 1;
          if (occurrences === 0) {
            throw new Error(
              `PATCH_NOT_FOUND: the \`find\` text was not present in ${itemId}'s code.`,
            );
          }
          if (occurrences > 1) {
            throw new Error(
              `PATCH_AMBIGUOUS: the \`find\` text appears ${occurrences} times; make it unique.`,
            );
          }
          patch.code = current.replace(find, replace ?? "");
          if (assetRefs) patch.assetRefs = assetRefs;
        }

        return mutate(
          id,
          [{ op: "editItemProperties", args: { itemId, patch } }],
          () => ({
            summary: `editMotionGraphic(${action}) on ${itemId}.`,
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
    "layoutItem",
    {
      description:
        `Re-position an existing visual item using the Layout DSL (Moda-style named anchors) instead of raw pixels. Resolves the anchor against the project canvas and sets the item's transform x/y. Zones: ${LAYOUT_ZONE_NAMES.join(", ")}. For vertical/social projects, prefer 'safe-zone-centered' (clears the TikTok/Reels action rail + caption band) or 'title-safe'/'lower-third'. Pass \`box:{w,h}\` (the item's rendered size in px) so edge zones keep it fully on-canvas (e.g. 'bottom' sits it ABOVE the edge). Keeps scale/rotation/opacity.`,
      inputSchema: {
        ...projectIdParam,
        itemId: z.string(),
        anchor: anchorShape,
        box: z
          .object({ w: z.number().positive(), h: z.number().positive() })
          .optional()
          .describe("Item's rendered content size in canvas px (keeps edge zones on-canvas)."),
      },
    },
    async ({ projectId, itemId, anchor, box }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        return mutate(
          id,
          [{ op: "setLayout", args: { itemId, anchor, box } }],
          () => ({
            summary: `Laid out ${itemId} at ${typeof anchor === "string" ? anchor : anchor.zone}.`,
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
    "cancelExport",
    {
      description:
        "Cancel a queued or in-flight export by jobId. The render stops at its next checkpoint and the job settles as Cancelled. Use when a render has been superseded by later edits rather than waiting it out — exports here can run for tens of minutes.",
      inputSchema: { jobId: z.string() },
    },
    async ({ jobId }) =>
      guard(async () => {
        const renderer = await loadRenderer();
        const cancel = renderer?.cancelExport as
          | ((jobId: string) => { cancelled: boolean; state: string })
          | undefined;
        if (typeof cancel !== "function") {
          return errorContent("EXPORT_NOT_AVAILABLE: the render module is not loaded.");
        }
        const res = cancel(jobId);
        if (!res.cancelled) {
          return errorContent(
            `NOT_RUNNING: ${jobId} is not queued or rendering (it may have already finished).`,
          );
        }
        return jsonContent({ cancelled: true, was: res.state });
      }),
  );


  server.registerTool(
    "exportProject",
    {
      description:
        "Queue a server-side MP4 export of the project. Returns {jobId}; poll getExportStatus for progress and the output URL. Pass draft:true to render from the proxy instead of the original — far faster to review a look, softer picture, so keep it off for anything you deliver. Requires the render module (Wave 2b); until then returns a not-ready error.",
      inputSchema: {
        ...projectIdParam,
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        crf: z.number().int().min(0).max(51).optional(),
        draft: z
          .boolean()
          .optional()
          .describe(
            "Draft quality: source video from the proxy. Decode dominates render time on a 4K source (every frame decodes 2160x3840 even for a 1080p output), so a draft is dramatically faster — use it to judge an edit, then export once without it.",
          ),
        overlayOnly: z
          .boolean()
          .optional()
          .describe(
            "Render ONLY the overlay tracks, on transparency, as ProRes 4444 (.mov). For compositing captions over footage that must not pass through the browser: Chromium composites to an 8-bit SDR framebuffer, so an HDR source rendered normally is tone-mapped no matter how the encoder is configured. Cut the original in ffmpeg, render graphics here, composite the two.",
          ),
      },
    },
    async ({ projectId, width, height, crf, draft, overlayOnly }) =>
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
        const jobId = await enqueue(id, { width, height, crf, draft, overlayOnly });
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

  /* ==================== Templates / styles / background =================== */

  server.registerTool(
    "browseTemplatesAndStyles",
    {
      description:
        "List the built-in project TEMPLATES (canvas/format presets — name, description, canvas {width,height,fps}) and STYLES (project-wide font/color presets — name, description, fonts, colors, default caption template). Use the names with setTemplate, createProject, or the setProjectStyle op.",
      inputSchema: {},
    },
    async () =>
      guard(async () =>
        jsonContent({
          templates: TEMPLATE_PRESETS.map((t) => ({
            name: t.name,
            description: t.description,
            canvas: t.canvas,
          })),
          styles: STYLE_PRESETS.map((s) => ({
            name: s.name,
            description: s.description,
            headingFont: s.headingFont,
            bodyFont: s.bodyFont,
            colors: s.colors,
            captionTemplate: s.captionTemplate,
          })),
        }),
      ),
  );

  server.registerTool(
    "setTemplate",
    {
      description:
        "Apply a project template and/or style. Pass a template NAME to resize the canvas (via resizeCanvas), a styleName to apply a built-in style preset, or an inline style object. At least one of template/styleName/style. See browseTemplatesAndStyles for names. Applying a style restyles the whole project (fonts/colors/caption defaults) without touching individual items.",
      inputSchema: {
        ...projectIdParam,
        template: z.string().optional().describe("Template preset name."),
        styleName: z.string().optional().describe("Style preset name."),
        style: z
          .record(z.unknown())
          .optional()
          .describe("Inline ProjectStyle object (overrides styleName)."),
      },
    },
    async ({ projectId, template, styleName, style }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const ops: { op: string; args?: unknown }[] = [];
        const summaryBits: string[] = [];

        if (template) {
          const tmpl = getTemplatePreset(template);
          if (!tmpl) {
            throw new Error(
              `UNKNOWN_TEMPLATE: "${template}". See browseTemplatesAndStyles.`,
            );
          }
          ops.push({
            op: "resizeCanvas",
            args: {
              width: tmpl.canvas.width,
              height: tmpl.canvas.height,
              fps: tmpl.canvas.fps,
            },
          });
          summaryBits.push(`template ${tmpl.name}`);
        }

        // Resolve the style to apply (inline object wins, else named preset).
        let resolvedStyle: Record<string, unknown> | undefined;
        if (style) {
          resolvedStyle = style;
        } else if (styleName) {
          const s = getStylePreset(styleName);
          if (!s) {
            throw new Error(
              `UNKNOWN_STYLE: "${styleName}". See browseTemplatesAndStyles.`,
            );
          }
          const { description: _d, ...rest } = s;
          void _d;
          resolvedStyle = rest;
        }
        if (resolvedStyle) {
          ops.push({ op: "setProjectStyle", args: { style: resolvedStyle } });
          summaryBits.push(`style ${String(resolvedStyle.name ?? "custom")}`);
        }

        if (ops.length === 0) {
          throw new Error(
            "INVALID_ARGS: pass at least one of template, styleName, or style.",
          );
        }

        return mutate(id, ops, () => ({
          summary: `Applied ${summaryBits.join(" + ")}.`,
          affectedItemIds: [],
        }));
      }),
  );

  server.registerTool(
    "removeBackground",
    {
      description:
        "Remove the background from an IMAGE asset using a local matting model (RMBG-1.4). Creates a NEW transparent-PNG image asset (`<orig>-nobg.png`) — the original is untouched — and returns it. Add it to the timeline with addMedia. Images only.",
      inputSchema: {
        ...projectIdParam,
        assetId: z.string().describe("The image asset id to process."),
      },
    },
    async ({ projectId, assetId }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const assets = await dbListAssets(id);
        const asset = assets.find((a) => a.id === assetId);
        if (!asset) throw new Error(`ASSET_NOT_FOUND: ${assetId}`);
        if (asset.kind !== "image") {
          throw new Error(
            `UNSUPPORTED_ASSET_KIND: background removal supports images only (got ${asset.kind}).`,
          );
        }
        const { newAsset } = await enqueueRemoveBackground(id, assetId);
        return jsonContent({
          sourceAssetId: assetId,
          asset: toAssetJson(newAsset),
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
        "Return a style report for the project's reference video (set via setReferenceVideo): shot rhythm (median/p25/p75 shot length, cuts/min, pace), motion, tag summary, transcript gist, caption geometry (zone/alignment/size measured from the reference's own burned-in captions), and colour palette. The caption geometry and palette are not just advisory — they are the values addCaptions/matchReferencePacing actually apply. Use it for STYLE guidance — the reference is not timeline footage. Optionally pass assetId to report on a specific asset instead.",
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
    "matchReferencePacing",
    {
      description:
        "Retime the timeline toward the reference video's cutting rhythm (median shot length, measured from its scene cuts). Every placed clip that runs much longer than that target gets trimmed toward it and the gap rippled closed; clips already at or under the target are left alone. Applies as ops through the normal mutation path, so the whole retime is a single undo. Requires an analysed reference (setReferenceVideo + scene detection) and at least one placed clip longer than the target — errors NO_REFERENCE, NO_REFERENCE_RHYTHM, NOTHING_TO_TIGHTEN name the specific reason it couldn't run. Optional assetId picks a specific reference asset instead of the project's default one; tolerance and minClipSeconds tune how aggressively clips are trimmed.",
      inputSchema: {
        ...projectIdParam,
        assetId: z
          .string()
          .optional()
          .describe("Reference asset id to match, defaults to the project's reference video."),
        tolerance: z
          .number()
          .positive()
          .optional()
          .describe("Only trim clips longer than target × tolerance (default 1.35)."),
        minClipSeconds: z
          .number()
          .positive()
          .optional()
          .describe("Never cut a clip below this many seconds (default 0.6)."),
      },
    },
    async ({ projectId, assetId, tolerance, minClipSeconds }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        const assets = await dbListAssets(id);
        const reference = assetId
          ? assets.find((a) => a.id === assetId)
          : assets.find((a) => a.isReference && Array.isArray(a.sceneCuts));
        if (!reference) {
          throw new Error(
            "NO_REFERENCE: No analyzed reference video on this project — call setReferenceVideo({assetId}) and run analysis first.",
          );
        }
        let plan;
        try {
          plan = planPacing({ project, assets, reference, tolerance, minClipSeconds });
        } catch (err) {
          if (err instanceof PacingError) {
            throw new Error(`${err.code}: ${err.message}`);
          }
          throw err;
        }
        return mutate(id, plan.ops, () => ({
          summary:
            `Retimed ${plan.changes.length} clip(s) toward ${reference.filename}'s ` +
            `${plan.targetShotLength}s median shot length — ${plan.secondsRemoved}s removed.`,
          affectedItemIds: plan.changes.map((ch) => ch.itemId),
        }));
      }),
  );

  server.registerTool(
    "buildReferenceDraft",
    {
      description:
        "One call, whole rough draft: place shot-matched footage to reproduce the reference video's shot count/order/durations (ai/reference-draft.ts), then chain pacing (matchReferencePacing), captions, colour grade and audio levelling/ducking on top. The WHOLE build lands as a SINGLE undo step (one applyOps, one version bump) — it is not one undo per stage. On an empty timeline this is the difference between 'planned' and 'built'. Each stage is best-effort: a stage whose precondition doesn't hold (no transcript, nothing to tighten, already within grade tolerance) is reported skipped with its reason, and the other stages' ops still land. Re-running on an already-populated timeline no-ops the placement stage (reports 'skipped') unless replace:true, which clears the previously-placed clips first — it never doubles them. A reference is OPTIONAL: without one, the three stages that need it (place, pacing, grade) report skipped with code NO_REFERENCE and captions + audio still run — use autoEdit for that case, it is the same builder under a clearer name.",
      inputSchema: {
        ...projectIdParam,
        assetId: z
          .string()
          .optional()
          .describe("Reference asset id to match, defaults to the project's reference video."),
        trackId: z.string().optional().describe("Target track for the placed clips."),
        replace: z
          .boolean()
          .optional()
          .describe("Rebuild the placed clips even if the timeline already has some (default false = no-op)."),
      },
    },
    async ({ projectId, assetId, trackId, replace }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        try {
          const result = await buildReferenceDraft(id, { assetId, trackId, replace });
          return jsonContent(result);
        } catch (err) {
          if (err instanceof DraftBuildRequestError) {
            throw new Error(`${err.code}: ${err.message}`);
          }
          throw err;
        }
      }),
  );

  server.registerTool(
    "autoEdit",
    {
      description:
        "Auto-edit the project WITHOUT needing a reference video — the fast path from raw footage to a watchable cut. Runs the same staged builder as buildReferenceDraft (captions from the footage's own transcript, audio levelling, ducking; plus place/pacing/grade when a reference happens to exist) and lands the whole thing as ONE undo step. Use this whenever the user says 'edit this', 'make it punchy', 'clean this up' and has not supplied something to imitate; use buildReferenceDraft when they explicitly want a specific reference video matched. Every stage is best-effort and reports applied/skipped with a reason, so a project with no transcript still gets whatever else could run rather than an error.",
      inputSchema: {
        ...projectIdParam,
        trackId: z.string().optional().describe("Target track for any placed clips."),
        replace: z
          .boolean()
          .optional()
          .describe("Rebuild the placed clips even if the timeline already has some (default false = no-op)."),
        targetSeconds: z
          .number()
          .min(5)
          .max(600)
          .optional()
          .describe("Cut the footage to this length (story assembly, no reference needed) and enforce it as a ceiling. Omit to leave existing clips as they are."),
      },
    },
    async ({ projectId, trackId, replace, targetSeconds }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        try {
          const result = await buildReferenceDraft(id, {
            trackId,
            replace,
            targetSeconds,
            castIntro: true,
            punchIns: true,
            soundDesign: true,
            label: "autoEdit",
          });
          return jsonContent(result);
        } catch (err) {
          if (err instanceof DraftBuildRequestError) {
            throw new Error(`${err.code}: ${err.message}`);
          }
          throw err;
        }
      }),
  );

  server.registerTool(
    "makeVlog",
    {
      description:
        "Rough footage → a finished 30s or 60s vlog, from an EMPTY timeline, with no reference video. Length, tone and sound level default to the project's persona (platform matching the canvas) when not given. Waits for AI analysis on every uploaded clip to finish (up to 10 min), then cuts the footage into story beats on utterance boundaries (ai/story-draft.ts): a hook opener, body beats laid down in the order they were shot, a complete-sentence payoff to close, silent clips as short b-roll — dead air removed by construction — then runs captions, cast intro, punch-ins, sound design and audio levelling/ducking on top, and finally trims anything past the target so the length is exact. ONE undo step. Rebuilds the timeline by default (replace:true) — a second call is a second cut, not a no-op. READ summary.complete and summary.problems before calling it done: a build can return normally having skipped stages, and summary.problems names the ones that broke (analysis pending/failed, under target, a stage that errored) — summary.warnings separately lists non-blocking issues the final check found (missing footage, a loud mix, a silent cut) that never affect summary.complete. Use this for 'make me a vlog', 'cut this into 30 seconds', 'turn my clips into a short'; use autoEdit to decorate a timeline someone already assembled.",
      inputSchema: {
        ...projectIdParam,
        targetSeconds: z
          .number()
          .min(5)
          .max(600)
          .optional()
          .describe("Length of the finished piece in seconds. Default 30. Use 60 for the longer format."),
        trackId: z.string().optional().describe("Target track for the placed clips."),
        replace: z
          .boolean()
          .optional()
          .describe("Clear any clips already on the timeline and rebuild (default true)."),
        waitForAnalysis: z
          .boolean()
          .optional()
          .describe("Block until every clip's transcript has settled before cutting (default true; max 10 min)."),
        styleNotes: z
          .string()
          .optional()
          .describe("House style / preferences for the story judge, in plain words (e.g. 'open on a question, keep it chronological, end on the sign-off')."),
        judge: z
          .boolean()
          .optional()
          .describe("Let the configured chat model choose hook, payoff and body order (default true). false = keyword heuristics."),
        music: z
          .boolean()
          .optional()
          .describe("Suggest a music bed matched to the cut's tempo and mood, laying it when a library track fits (default true)."),
        framing: z
          .boolean()
          .optional()
          .describe("Subject-aware reframe of clips whose aspect differs from the canvas (default true)."),
      },
    },
    async ({ projectId, targetSeconds, trackId, replace, waitForAnalysis, styleNotes, judge, music, framing }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        try {
          const result = await buildReferenceDraft(id, {
            trackId,
            replace: replace ?? true,
            targetSeconds,
            waitForAnalysis: waitForAnalysis ?? true,
            castIntro: true,
            punchIns: true,
            soundDesign: true,
            music: music ?? true,
            broll: true,
            framing: framing ?? true,
            judge,
            styleNotes,
            useHouseStyle: true,
            label: "makeVlog",
          });
          return jsonContent(result);
        } catch (err) {
          if (err instanceof DraftBuildRequestError) {
            throw new Error(`${err.code}: ${err.message}`);
          }
          throw err;
        }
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
        skipAnalysis: z
          .boolean()
          .optional()
          .describe(
            "Skip AI analysis (transcription, vision, beats, scenes) for the imported files. Probe, proxy and thumbnail still run, so clips are placeable immediately. Use for B-roll and cutaways, which get placed and trimmed by hand rather than found by semantic search — analysis runs at roughly real-time per clip and dominates the cost of importing a folder.",
          ),
      },
    },
    async ({ projectId, path, skipAnalysis }) =>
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
            const asset = await ingestAssetFromPath(id, basename(file), file, "", { skipAnalysis: skipAnalysis === true });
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

  // Replay any extra tool registrars (e.g. Agent F's checkpoint tools). F's
  // register callback is flat (name, description, inputSchema, handler); adapt
  // it to the `server` shim so those tools land on both the MCP surface and the
  // chat loop.
  const registerFlat: RegisterCheckpointFn = (
    name,
    description,
    inputSchema,
    handler,
  ) => {
    server.registerTool(name, { description, inputSchema }, handler);
  };
  for (const fn of extraRegistrars) {
    fn(registerFlat, deps);
  }

  return defs;
}

/**
 * Register the full Lyra tool suite on an MCP server. Delegates to
 * `buildToolDefs` so the MCP surface and the in-app chat loop share one
 * definition list — MCP behavior is byte-identical to the pre-refactor code
 * (same names, configs, and handlers, registered in the same order).
 */
export function registerTools(server: McpServer, deps: ToolDeps = {}): void {
  for (const def of buildToolDefs(deps)) {
    server.registerTool(def.name, def.config, def.handler);
  }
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
