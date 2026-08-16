import { getAsset } from "../db/repo.js";
import type { GenerationRecipe, GenKind } from "./types.js";
import { defaultProviderFor, getProvider } from "./providers/index.js";
import { enqueueGeneration } from "./queue.js";
import { assertGenerationAllowed } from "./entitlements.js";
import type { GenJob } from "./jobs.js";

/**
 * G1 — the generate / regenerate / variations orchestration, shared by the REST
 * routes and MCP tools.
 *
 * Non-destructive by law: regenerate creates a NEW asset from the SAME recipe
 * with a fresh seed (unless the caller fixes it); the source asset is never
 * touched or deleted. Variations issue N fresh-seed jobs.
 */

/** A cheap seed generator (32-bit). */
export function randomSeed(): number {
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}

export interface GenerateInput {
  projectId: string;
  kind?: GenKind;
  prompt: string;
  provider?: string;
  model?: string;
  seed?: number;
  negativePrompt?: string;
  firstFrameAssetId?: string;
  lastFrameAssetId?: string;
  refImageAssetIds?: string[];
  params?: Record<string, unknown>;
  addToTimeline?: number | null;
}

/** Build a recipe from a generate request, picking a default provider/seed. */
export function buildRecipe(input: GenerateInput): GenerationRecipe {
  const kind: GenKind = input.kind ?? "image";
  const provider = input.provider
    ? (getProvider(input.provider)?.id ?? defaultProviderFor(kind).id)
    : defaultProviderFor(kind).id;
  return {
    provider,
    model: input.model,
    prompt: input.prompt,
    negativePrompt: input.negativePrompt,
    seed: input.seed ?? randomSeed(),
    firstFrameAssetId: input.firstFrameAssetId,
    lastFrameAssetId: input.lastFrameAssetId,
    refImageAssetIds:
      input.refImageAssetIds && input.refImageAssetIds.length
        ? input.refImageAssetIds
        : undefined,
    params: input.params,
    kind,
    createdAt: Date.now(),
  };
}

/** Enqueue a single generation from a generate request. */
export async function generate(input: GenerateInput): Promise<GenJob> {
  if (!input.prompt || !input.prompt.trim()) {
    throw new Error("INVALID_ARGS: prompt is required");
  }
  const recipe = buildRecipe(input);
  // Check entitlement BEFORE a job row exists: an unconfigured provider should
  // cost the user one clear message, not a queued job that fails later.
  await assertGenerationAllowed(recipe.provider);
  return enqueueGeneration({
    projectId: input.projectId,
    recipe,
    addToTimeline: input.addToTimeline ?? null,
  });
}

/**
 * Regenerate an asset: re-run its stored recipe into a NEW asset. A fresh seed
 * is rolled unless `fixSeed` is true or an explicit `overrides.seed` is given.
 * The source asset is kept (non-destructive).
 */
export async function regenerate(input: {
  projectId: string;
  assetId: string;
  fixSeed?: boolean;
  overrides?: Partial<GenerateInput>;
}): Promise<GenJob> {
  const asset = await getAsset(input.projectId, input.assetId);
  if (!asset) throw new Error(`NOT_FOUND: asset ${input.assetId}`);
  const recipe = asset.generation;
  if (!recipe) {
    throw new Error(
      `NO_RECIPE: asset ${input.assetId} was not generated (no meta.generation) — nothing to regenerate.`,
    );
  }
  const ov = input.overrides ?? {};
  const nextSeed =
    ov.seed !== undefined
      ? ov.seed
      : input.fixSeed
        ? recipe.seed
        : randomSeed();

  const merged: GenerationRecipe = {
    ...recipe,
    ...(ov.provider ? { provider: getProvider(ov.provider)?.id ?? recipe.provider } : {}),
    ...(ov.model !== undefined ? { model: ov.model } : {}),
    ...(ov.prompt !== undefined ? { prompt: ov.prompt } : {}),
    ...(ov.negativePrompt !== undefined ? { negativePrompt: ov.negativePrompt } : {}),
    ...(ov.params !== undefined ? { params: { ...recipe.params, ...ov.params } } : {}),
    seed: nextSeed,
    createdAt: Date.now(),
  };
  await assertGenerationAllowed(merged.provider);
  return enqueueGeneration({
    projectId: input.projectId,
    recipe: merged,
    addToTimeline: input.overrides?.addToTimeline ?? null,
  });
}

/**
 * Spin N variations of an asset's recipe — N fresh-seed re-rolls. Returns the
 * queued jobs. Source asset untouched.
 */
export async function variations(input: {
  projectId: string;
  assetId: string;
  n: number;
}): Promise<GenJob[]> {
  const asset = await getAsset(input.projectId, input.assetId);
  if (!asset) throw new Error(`NOT_FOUND: asset ${input.assetId}`);
  const recipe = asset.generation;
  if (!recipe) {
    throw new Error(
      `NO_RECIPE: asset ${input.assetId} was not generated — nothing to vary.`,
    );
  }
  // Once, not per-variation: N identical failures is noise, and a partial run
  // would leave the user paying for some variations and not others.
  await assertGenerationAllowed(recipe.provider);
  const n = Math.max(1, Math.min(8, Math.round(input.n)));
  const jobs: GenJob[] = [];
  for (let i = 0; i < n; i++) {
    const variant: GenerationRecipe = {
      ...recipe,
      seed: randomSeed(),
      createdAt: Date.now(),
    };
    jobs.push(
      await enqueueGeneration({ projectId: input.projectId, recipe: variant }),
    );
  }
  return jobs;
}
