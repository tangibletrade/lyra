import { enqueueExport, type ExportOpts } from "./queue.js";
import { getProject } from "../db/repo.js";
import { computeReframedDoc } from "../ai/reframe.js";

/**
 * 15-P2 Social export matrix.
 *
 * Given a project and a set of target aspects, queue one export job per aspect:
 *   - 16:9  → the project as-is (its own canvas), no reframe.
 *   - 9:16  → an IN-MEMORY reframed doc (canvas resized to vertical + subject-
 *             following crop keyframes) rendered verbatim via enqueueExport's
 *             docOverride. The stored project is NEVER mutated.
 *   - 1:1   → same, square.
 *
 * The reframed docs are built with `ai/reframe.computeReframedDoc`, which loads
 * the project read-only, applies a pure `resizeCanvas` op and pure reframe ops
 * (setTransform + writeKeyframes) to a fresh doc object, and returns it. That
 * doc is handed to the render queue as `docOverride`, so a matrix export leaves
 * the real 16:9 project's version, canvas, and keyframes exactly as they were.
 */

export type ExportAspect = "16:9" | "9:16" | "1:1";

export const ASPECT_LABELS: Record<ExportAspect, string> = {
  "16:9": "Landscape (16:9)",
  "9:16": "Vertical (9:16)",
  "1:1": "Square (1:1)",
};

/** Target pixel dims per aspect. 16:9 uses the project canvas; others reframe. */
export function dimsForAspect(
  aspect: ExportAspect,
  project: { width: number; height: number },
): { width: number; height: number } {
  switch (aspect) {
    case "16:9":
      return { width: project.width, height: project.height };
    case "9:16":
      return { width: 1080, height: 1920 };
    case "1:1":
      return { width: 1080, height: 1080 };
  }
}

export interface MatrixJob {
  aspect: ExportAspect;
  label: string;
  width: number;
  height: number;
  reframed: boolean;
  jobId: string;
  /** Per-item reframe results (empty for 16:9). */
  reframe?: {
    itemCount: number;
    detector?: string;
    skipped: Array<{ itemId: string; reason: string }>;
  };
}

export interface MatrixResult {
  projectId: string;
  jobs: MatrixJob[];
}

/**
 * Queue an export per requested aspect. Vertical/square aspects build a reframed
 * doc in memory and pass it as `docOverride`. Returns the queued job ids so the
 * caller can poll each via GET /api/exports/:jobId.
 */
export async function enqueueExportMatrix(
  projectId: string,
  aspects: ExportAspect[],
  opts: { crf?: number; fps?: number; forceReframeFallback?: boolean } = {},
): Promise<MatrixResult> {
  const row = await getProject(projectId);
  if (!row) throw new Error(`NOT_FOUND: project not found: ${projectId}`);
  const project = row.project;

  // De-dupe while preserving order.
  const seen = new Set<ExportAspect>();
  const wanted = aspects.filter((a) => (seen.has(a) ? false : (seen.add(a), true)));

  const jobs: MatrixJob[] = [];
  for (const aspect of wanted) {
    const dims = dimsForAspect(aspect, project);
    const exportOpts: ExportOpts = {
      crf: opts.crf,
      fps: opts.fps ?? project.fps,
      width: dims.width,
      height: dims.height,
    };
    let reframeMeta: MatrixJob["reframe"];

    if (aspect !== "16:9") {
      // Build the reframed doc entirely in memory — the real project is
      // untouched (no DB write, no checkpoint).
      const { doc, results, skipped } = await computeReframedDoc(projectId, {
        targetWidth: dims.width,
        targetHeight: dims.height,
        forceFallback: opts.forceReframeFallback,
      });
      exportOpts.docOverride = doc;
      // docOverride carries its own canvas — width/height overrides are ignored,
      // but we leave them set for clarity/logging.
      reframeMeta = {
        itemCount: results.length,
        detector: results[0]?.detector,
        skipped,
      };
    }

    const jobId = await enqueueExport(projectId, exportOpts);
    jobs.push({
      aspect,
      label: ASPECT_LABELS[aspect],
      width: dims.width,
      height: dims.height,
      reframed: aspect !== "16:9",
      jobId,
      reframe: reframeMeta,
    });
  }

  return { projectId, jobs };
}
