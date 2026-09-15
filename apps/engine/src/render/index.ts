/**
 * Render module — Wave 2b Remotion export pipeline.
 *
 *   - bundle.ts       : bundle the @lyra/compositions entry once (cached)
 *   - input-props.ts  : build {project, assets} inputProps (original media URLs)
 *   - queue.ts        : in-process export queue -> renderMedia per job
 *   - still.ts        : single-frame render for GET /api/projects/:id/frame
 *
 * Public API consumed by routes/exports.ts and the MCP captureFrame tool:
 *   renderStillFrame(projectId: string, tSeconds: number): Promise<Buffer>
 *   enqueueExport(projectId, opts?): Promise<string> (the jobId)
 *   getExportJob(jobId): Promise<{jobId,status,progress,outputUrl?,error?}|null>
 */

export { renderStillFrame, renderDocStill } from "./still.js";
export { enqueueExport, getExportJob, projectExists, cancelExport, type ExportOpts } from "./queue.js";
export {
  enqueueExportMatrix,
  dimsForAspect,
  ASPECT_LABELS,
  type ExportAspect,
  type MatrixJob,
  type MatrixResult,
} from "./export-matrix.js";
export { invalidateBundle, getServeUrl } from "./bundle.js";
export { buildInputProps, type RenderInputProps } from "./input-props.js";
