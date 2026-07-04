/**
 * Render module — Wave 2b fills this in.
 *
 * TODO(Wave 2b): Remotion export pipeline.
 *   - bundle the @lyra/compositions entry once (cache the bundle)
 *   - export queue: renderMedia per job, writing progress to the `exports`
 *     table + broadcasting `export:progress` over WS (see ws.broadcastAll)
 *   - captureFrame: single-frame render for `GET /api/projects/:id/frame`
 *
 * The `exports` table CRUD already exists in db/repo.ts. Renders belong under
 * data/renders/ (see paths.ts RENDERS_DIR).
 */

export {};
