import { resolve, dirname } from "node:path";
import { readFile } from "node:fs/promises";
import { getAsset, updateAsset, type AssetMeta } from "../db/repo.js";
import { toAssetJson } from "../media/asset-json.js";
import { ingestAssetBytes } from "../media/assets.js";
import { broadcast } from "../ws.js";
import { MEDIA_DIR } from "../paths.js";
import { aiQueue } from "./queue.js";
import { getTransformers } from "./pipelines.js";

/**
 * Background removal (Wave 5). Runs `briaai/RMBG-1.4` via transformers.js
 * (`AutoModel` + `AutoProcessor` — a trust_remote_code-free ONNX port), falling
 * back to `Xenova/modnet` if RMBG fails to load. Images only in v1.
 *
 * Per WAVE5-SPEC, removal creates a NEW image asset (`image_N`) via the existing
 * `ingestAssetBytes` pipeline, named `<orig>-nobg.png`, rather than mutating the
 * source. The source asset also gets `meta.backgroundRemoved.url` set (pointing
 * at the derived PNG) so the UI can show it was processed, and `asset:update`
 * is broadcast for both. Runs on the single-concurrency AI queue.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[lyra-ai] ${msg}`);
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Map an asset's originalUrl (`/media/{p}/{a}/original.ext`) to a real path. */
function originalPathFor(asset: AssetMeta): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

/* --------------------------- model (lazy singleton) --------------------------- */

interface BgModel {
  model: any;
  processor: any;
  which: string;
}

let modelPromise: Promise<BgModel> | null = null;

async function loadBgModel(): Promise<BgModel> {
  if (!modelPromise) {
    modelPromise = (async () => {
      const mod = await getTransformers();
      // Primary: RMBG-1.4 (config_only processor needs to be constructed with
      // AutoProcessor; RMBG ships an image-segmentation-style ONNX model).
      try {
        const t0 = Date.now();
        log("loading background remover (briaai/RMBG-1.4)…");
        const model = await mod.AutoModel.from_pretrained("briaai/RMBG-1.4", {
          // RMBG ships a full-precision ONNX; keep fp32 for mask quality.
          dtype: "fp32",
        });
        const processor = await mod.AutoProcessor.from_pretrained(
          "briaai/RMBG-1.4",
        );
        log(`RMBG-1.4 loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        return { model, processor, which: "briaai/RMBG-1.4" };
      } catch (err) {
        log(`RMBG-1.4 failed to load (${msg(err)}); falling back to Xenova/modnet`);
        const t0 = Date.now();
        const model = await mod.AutoModel.from_pretrained("Xenova/modnet", {
          dtype: "fp32",
        });
        const processor = await mod.AutoProcessor.from_pretrained(
          "Xenova/modnet",
        );
        log(`modnet loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        return { model, processor, which: "Xenova/modnet" };
      }
    })().catch((err) => {
      modelPromise = null; // allow retry on a later job
      throw err;
    });
  }
  return modelPromise;
}

/**
 * Produce a transparent PNG at `outPath` from an image file by running the
 * matting model and compositing its alpha mask onto the original RGB. Uses
 * RawImage.putAlpha + save (sharp-backed in Node) for reliable PNG output.
 */
export async function removeBackgroundToPng(
  imagePath: string,
  outPath: string,
): Promise<void> {
  const mod = await getTransformers();
  const { model, processor } = await loadBgModel();

  const image = await mod.RawImage.read(imagePath);
  const { pixel_values } = await processor(image);
  const output = await model({ input: pixel_values });

  // The alpha/matte tensor is the sole output; different ports name it
  // differently (output / alphas / logits). Grab the first tensor value.
  const first: any =
    (output && (output.output ?? output.alphas ?? output.logits)) ??
    Object.values(output ?? {})[0];
  if (!first) throw new Error("BG_MODEL_NO_OUTPUT: matting model returned no tensor");

  // Normalize the mask to a full-res single-channel RawImage in [0,255].
  let mask = mod.RawImage.fromTensor(first[0].mul(255).to("uint8"));
  mask = await mask.resize(image.width, image.height);

  // Composite: RGB from original + alpha from the mask, then write PNG.
  const rgba = image.clone().rgba();
  rgba.putAlpha(mask);
  await rgba.save(outPath);
}

/* ------------------------------- orchestration ------------------------------- */

function push(asset: AssetMeta): Promise<void> {
  return updateAsset(asset).then(() => {
    broadcast(asset.projectId, {
      type: "asset:update",
      projectId: asset.projectId,
      asset: toAssetJson(asset),
    });
  });
}

/** Strip a trailing extension from a filename. */
function stripExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

export interface RemoveBackgroundResult {
  sourceAssetId: string;
  newAsset: AssetMeta;
}

/**
 * Enqueue background removal for an image asset. Resolves once the new
 * transparent-PNG asset has been ingested (its own processing continues async).
 * Throws for non-image or missing assets.
 */
export function enqueueRemoveBackground(
  projectId: string,
  assetId: string,
): Promise<RemoveBackgroundResult> {
  return new Promise<RemoveBackgroundResult>((resolvePromise, reject) => {
    aiQueue.push(async () => {
      try {
        const result = await runRemoveBackground(projectId, assetId);
        resolvePromise(result);
      } catch (err) {
        reject(err);
      }
    }, `Removing background · ${assetId}`);
  });
}

async function runRemoveBackground(
  projectId: string,
  assetId: string,
): Promise<RemoveBackgroundResult> {
  const asset = await getAsset(projectId, assetId);
  if (!asset) throw new Error(`ASSET_NOT_FOUND: ${assetId}`);
  if (asset.kind !== "image") {
    throw new Error(
      `UNSUPPORTED_ASSET_KIND: background removal supports images only (got ${asset.kind})`,
    );
  }
  const input = originalPathFor(asset);
  if (!input) throw new Error(`ASSET_PATH_UNRESOLVED: ${assetId}`);

  const t0 = Date.now();
  // Write the derived transparent PNG next to the original …
  const derivedPath = resolve(dirname(input), "bg-removed.png");
  await removeBackgroundToPng(input, derivedPath);
  const png = await readFile(derivedPath);

  // … and create a NEW image asset via the standard ingest pipeline.
  const outName = `${stripExt(asset.filename)}-nobg.png`;
  const newAsset = await ingestAssetBytes(projectId, outName, png, "image/png");

  // Record on the source asset that removal ran, pointing at the new asset.
  asset.backgroundRemoved = { url: newAsset.originalUrl };
  await push(asset).catch(() => {});

  log(
    `removed background for ${assetId} → ${newAsset.id} in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  );
  return { sourceAssetId: assetId, newAsset };
}
