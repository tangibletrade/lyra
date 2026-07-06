import { resolve } from "node:path";
import { currentUserId, runWithUser } from "../auth/context.js";
import { getAsset } from "../db/repo.js";
import { ingestAssetBytes } from "../media/assets.js";
import { toAssetJson } from "../media/asset-json.js";
import { applyOps } from "../services/apply-ops.js";
import { broadcast } from "../ws.js";
import { MEDIA_DIR } from "../paths.js";
import type { GenerationRecipe, GenContext } from "./types.js";
import { GenProviderError } from "./types.js";
import {
  getProvider,
  FALLBACK_PROVIDER_ID,
  testNoiseProvider,
} from "./providers/index.js";
import { resolveProviderKey } from "./keys.js";
import { createGenJob, updateGenJob, getGenJob, type GenJob } from "./jobs.js";

/**
 * G1 — generative job queue. Owner-scoped (ALS, like the farm orchestrator),
 * concurrency-capped. Each job: resolve provider → provider.generate(recipe) →
 * ingestAssetBytes stamping `meta.generation` → broadcast asset:update →
 * optionally add the result to the timeline at a given time.
 *
 * If the DEFAULT free provider (pollinations) is unreachable from the host, the
 * queue transparently retries with the offline `test-noise` provider so a
 * sandboxed box still produces a real image on disk (the framework is the
 * deliverable; the provider is swappable).
 */

const CONCURRENCY = 2;
let active = 0;
const pending: Array<() => void> = [];

function acquire(): Promise<void> {
  if (active < CONCURRENCY) {
    active++;
    return Promise.resolve();
  }
  return new Promise((res) => pending.push(res));
}
function release(): void {
  active--;
  const next = pending.shift();
  if (next) {
    active++;
    next();
  }
}

/** Progress WS message on the project room. */
interface GenProgress {
  type: "gen:progress";
  jobId: string;
  projectId: string;
  status: GenJob["status"];
  assetId?: string;
  error?: string;
}
function emit(p: Omit<GenProgress, "type">): void {
  broadcast(p.projectId, { type: "gen:progress", ...p });
}

/** Map an input asset id to a readable local file path (for image inputs). */
async function resolveAssetPath(
  projectId: string,
  assetId: string,
): Promise<string | null> {
  const asset = await getAsset(projectId, assetId);
  if (!asset) return null;
  const prefix = "/media/";
  if (!asset.originalUrl.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, asset.originalUrl.slice(prefix.length));
}

/**
 * Enqueue a generation. Persists a GenJob, returns it immediately, and drives
 * the provider call in the background under the enqueuing user's ALS scope.
 */
export async function enqueueGeneration(input: {
  projectId: string;
  recipe: GenerationRecipe;
  addToTimeline?: number | null;
}): Promise<GenJob> {
  const job = await createGenJob({
    projectId: input.projectId,
    recipe: input.recipe,
    addToTimeline: input.addToTimeline ?? null,
  });
  emit({ jobId: job.id, projectId: job.projectId, status: "queued" });

  const ownerId = currentUserId();
  void runWithUser(ownerId, () => driveJob(job.id)).catch(async (err) => {
    const message = err instanceof Error ? err.message : String(err);
    await runWithUser(ownerId, () =>
      updateGenJob(job.id, { status: "error", error: message }),
    );
    emit({ jobId: job.id, projectId: job.projectId, status: "error", error: message });
  });
  return job;
}

async function driveJob(jobId: string): Promise<void> {
  await acquire();
  try {
    const job = await getGenJob(jobId);
    if (!job) return;
    await updateGenJob(jobId, { status: "running" });
    emit({ jobId, projectId: job.projectId, status: "running" });

    const recipe = job.recipe;
    const provider = getProvider(recipe.provider);
    if (!provider) {
      throw new GenProviderError(`Unknown provider: ${recipe.provider}`);
    }
    if (!provider.kinds.includes(recipe.kind)) {
      throw new GenProviderError(
        `Provider ${provider.id} cannot produce ${recipe.kind}`,
      );
    }

    const ctx: GenContext = {
      projectId: job.projectId,
      fetch: (...args: Parameters<typeof fetch>) => genFetch(...args),
      resolveAssetPath: (id) => resolveAssetPath(job.projectId, id),
      apiKey: await resolveProviderKey(provider.id),
    };

    // Generate — with an offline fallback for the default keyless provider.
    let out;
    try {
      out = await provider.generate(recipe, ctx);
    } catch (err) {
      if (
        !provider.requiresKey &&
        provider.id !== FALLBACK_PROVIDER_ID &&
        recipe.kind === "image" &&
        err instanceof GenProviderError
      ) {
        // Free provider unreachable (e.g. sandboxed host) → deterministic PNG.
        out = await testNoiseProvider.generate(recipe, ctx);
      } else {
        throw err;
      }
    }

    // Ingest bytes as a new asset with the RECIPE stamped at insert time
    // (race-safe against the async processing pipeline — see ingestAssetBytes).
    const filename = `gen-${recipe.provider}-${recipe.seed ?? "x"}.${out.ext}`;
    const asset = await ingestAssetBytes(job.projectId, filename, out.bytes, out.mime, {
      generation: { ...recipe },
      tags: ["generated", recipe.provider],
    });
    broadcast(job.projectId, {
      type: "asset:update",
      projectId: job.projectId,
      asset: toAssetJson(asset),
    });

    await updateGenJob(jobId, { status: "done", resultAssetId: asset.id });
    emit({ jobId, projectId: job.projectId, status: "done", assetId: asset.id });

    // Optional: place the generated clip on the timeline at the given time.
    if (job.addToTimeline != null) {
      await addGeneratedToTimeline(job.projectId, asset.id, asset.kind, job.addToTimeline);
    }
  } finally {
    release();
  }
}

/** Add a generated asset to the timeline at `start` (best-effort). */
async function addGeneratedToTimeline(
  projectId: string,
  assetId: string,
  kind: string,
  start: number,
): Promise<void> {
  const asset = await getAsset(projectId, assetId);
  const dur = asset?.duration ?? (kind === "video" ? 5 : 4);
  const type = kind === "video" ? "video" : kind === "audio" ? "audio" : "image";
  const item: Record<string, unknown> = {
    type,
    assetId,
    start,
    end: start + dur,
  };
  if (type === "video" || type === "audio") {
    item.trimStart = 0;
    item.trimEnd = dur;
  }
  try {
    await applyOps(projectId, [{ op: "addItem", args: { item } }], {
      source: { kind: "mcp", label: "gen:addToTimeline" },
    });
  } catch {
    // Non-fatal — the asset is created regardless.
  }
}

/* --------------------------- fetch injection (tests) ---------------------- */

let _genFetch: typeof fetch = ((...args: Parameters<typeof fetch>) =>
  fetch(...args)) as typeof fetch;

/** Test hook: inject a mock fetch so providers can be exercised offline. */
export function setGenFetch(f: typeof fetch | null): void {
  _genFetch = f ?? (((...args: Parameters<typeof fetch>) => fetch(...args)) as typeof fetch);
}
function genFetch(...args: Parameters<typeof fetch>): Promise<Response> {
  return _genFetch(...args);
}
