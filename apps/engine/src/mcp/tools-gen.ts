import { z } from "zod";
import { guard, jsonContent, resolveProjectId, type ToolResult } from "./helpers.js";
import { generate, regenerate, variations } from "../gen/service.js";
import { getGenJob } from "../gen/jobs.js";
import { GEN_PROVIDERS } from "../gen/providers/index.js";
import { resolveProviderKey } from "../gen/keys.js";

/**
 * G1 (Wave 19) — Generative-timeline MCP tools (optional module, flat-register
 * pattern). Lets Claude generate b-roll it can't find — closing the farm loop
 * ("no clip fits → generate one") — and re-roll any generated clip.
 *
 *   generateMedia      — prompt → image (or video via Replicate) into the project
 *   regenerateAsset    — re-run a generated asset's recipe with a new seed (kept)
 *   generateVariations — N re-rolls of a generated asset's recipe
 *   listGenProviders   — providers + which are configured
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type GenToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterGenTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: GenToolHandler,
) => void;

export interface GenToolDeps {
  [k: string]: unknown;
}

const projectIdParam = {
  projectId: z
    .string()
    .optional()
    .describe("Target project id. Optional — falls back to the active project."),
};

export function registerGenTools(
  register: RegisterGenTool,
  _deps: GenToolDeps = {},
): void {
  void _deps;

  register(
    "listGenProviders",
    "List the generative-media providers and which are configured, with the setup step for any that aren't. `pollinations` (free image, no key) is the default and always available. `openai-image` and `replicate` are bring-your-own-key. Call before generateMedia to pick a provider. Note: generation is the ONLY part of Lyra that needs a key — editing, transcription, search, beat sync, and export never do, so an unconfigured provider is a setup step for one feature, not a limit on the editor.",
    {},
    async () =>
      guard(async () => {
        const providers = await Promise.all(
          GEN_PROVIDERS.filter((p) => p.id !== "test-noise").map(async (p) => {
            const configured = p.requiresKey
              ? Boolean(await resolveProviderKey(p.id))
              : true;
            return {
              id: p.id,
              label: p.label,
              kinds: p.kinds,
              requiresKey: p.requiresKey,
              note: p.note,
              configured,
              hint: configured
                ? undefined
                : `Not configured — add this provider's API key in Settings → AI keys.`,
            };
          }),
        );
        return jsonContent({
          providers,
          default: "pollinations",
          editingRequiresNoKey: true,
        });
      }),
  );

  register(
    "generateMedia",
    "Generate media FROM A PROMPT directly into the project — use when you can't find footage to fit (closes the farm loop: 'no clip → generate one'). Defaults to the free keyless `pollinations` image provider, so it works with no setup. Params: prompt (required); kind ('image' default, or 'video' via a BYOK Replicate model); provider/model (optional; see listGenProviders); seed (optional — omit for random); firstFrameAssetId/lastFrameAssetId/refImageAssetIds (image anchors, recorded on the recipe); params (e.g. {width,height}); addToTimeline (seconds — auto-place the result). Returns the job id; the finished asset streams in via asset:update. The asset carries its full recipe (meta.generation) so it can be regenerated/varied later.",
    {
      ...projectIdParam,
      prompt: z.string().min(1).describe("What to generate, e.g. 'a red apple on a wooden table'."),
      kind: z.enum(["image", "video"]).optional().describe("Media kind (default image)."),
      provider: z.string().optional().describe("Provider id (default pollinations). See listGenProviders."),
      model: z.string().optional().describe("Model/slug within the provider (e.g. a Replicate model slug)."),
      seed: z.number().int().optional().describe("Deterministic seed. Omit for a random one."),
      negativePrompt: z.string().optional(),
      firstFrameAssetId: z.string().optional().describe("Image asset id to anchor the first frame / img2img."),
      lastFrameAssetId: z.string().optional().describe("Image asset id to anchor the last frame (video models)."),
      refImageAssetIds: z.array(z.string()).optional().describe("Reference/style image asset ids."),
      params: z.record(z.unknown()).optional().describe("Provider params, e.g. {width:1024,height:1024}."),
      addToTimeline: z.number().nonnegative().optional().describe("If set, place the result at this timeline second."),
    },
    async (args: {
      projectId?: string;
      prompt: string;
      kind?: "image" | "video";
      provider?: string;
      model?: string;
      seed?: number;
      negativePrompt?: string;
      firstFrameAssetId?: string;
      lastFrameAssetId?: string;
      refImageAssetIds?: string[];
      params?: Record<string, unknown>;
      addToTimeline?: number;
    }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const job = await generate({
          projectId: id,
          kind: args.kind,
          prompt: args.prompt,
          provider: args.provider,
          model: args.model,
          seed: args.seed,
          negativePrompt: args.negativePrompt,
          firstFrameAssetId: args.firstFrameAssetId,
          lastFrameAssetId: args.lastFrameAssetId,
          refImageAssetIds: args.refImageAssetIds,
          params: args.params,
          addToTimeline: args.addToTimeline ?? null,
        });
        return jsonContent({
          jobId: job.id,
          status: job.status,
          provider: job.recipe.provider,
          seed: job.recipe.seed,
          summary: `Generating "${args.prompt}" via ${job.recipe.provider}. Follow with getGenJob(${job.id}); the asset arrives on asset:update.`,
        });
      }),
  );

  register(
    "regenerateAsset",
    "Re-run a GENERATED asset's recipe into a NEW asset — non-destructive (the original is kept). A fresh seed is rolled unless fixSeed:true. Optionally override prompt/model/params. Params: assetId (a generated asset — one with meta.generation), fixSeed?, overrides? {prompt,model,params,…}. Returns the new job id.",
    {
      ...projectIdParam,
      assetId: z.string().describe("The generated asset to re-roll (must carry meta.generation)."),
      fixSeed: z.boolean().optional().describe("Keep the original seed instead of rolling a new one."),
      overrides: z
        .object({
          prompt: z.string().optional(),
          model: z.string().optional(),
          provider: z.string().optional(),
          negativePrompt: z.string().optional(),
          seed: z.number().int().optional(),
          params: z.record(z.unknown()).optional(),
        })
        .optional()
        .describe("Recipe overrides (e.g. edit the prompt & rerun)."),
    },
    async (args: {
      projectId?: string;
      assetId: string;
      fixSeed?: boolean;
      overrides?: Record<string, unknown>;
    }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const job = await regenerate({
          projectId: id,
          assetId: args.assetId,
          fixSeed: args.fixSeed,
          overrides: args.overrides,
        });
        return jsonContent({
          jobId: job.id,
          status: job.status,
          seed: job.recipe.seed,
          summary: `Regenerating ${args.assetId} (seed ${job.recipe.seed}). Original kept.`,
        });
      }),
  );

  register(
    "generateVariations",
    "Spin N variations of a GENERATED asset's recipe (N fresh-seed re-rolls) so you can pick the best. Non-destructive. Params: assetId, n (1–8, default 3). Returns the queued job ids.",
    {
      ...projectIdParam,
      assetId: z.string().describe("The generated asset to vary (must carry meta.generation)."),
      n: z.number().int().min(1).max(8).optional().describe("How many variations (default 3)."),
    },
    async (args: { projectId?: string; assetId: string; n?: number }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        const jobs = await variations({ projectId: id, assetId: args.assetId, n: args.n ?? 3 });
        return jsonContent({
          jobIds: jobs.map((j) => j.id),
          count: jobs.length,
          summary: `Spinning ${jobs.length} variation(s) of ${args.assetId}. Each arrives on asset:update.`,
        });
      }),
  );

  register(
    "getGenJob",
    "Get a generation job's status. Params: jobId. Status is queued|running|done|error; when done, resultAssetId is the created asset.",
    {
      jobId: z.string().describe("The gen job id returned by generateMedia/regenerateAsset."),
    },
    async (args: { jobId: string }) =>
      guard(async () => {
        const job = await getGenJob(args.jobId);
        if (!job) return jsonContent({ status: "none", summary: "No such gen job." });
        return jsonContent({
          jobId: job.id,
          status: job.status,
          resultAssetId: job.resultAssetId,
          error: job.error,
          recipe: job.recipe,
        });
      }),
  );
}
