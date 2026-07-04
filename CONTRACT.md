# Lyra Engine ↔ Web Contract (v1)

Engine: `http://localhost:3333` (Hono). Web: `http://localhost:3000` (Next).
CORS: engine allows `http://localhost:3000`. All JSON unless noted.
Web reads engine base URL from `NEXT_PUBLIC_ENGINE_URL` (default `http://localhost:3333`).

## REST

- `GET  /health` → `{ok: true}`
- `GET  /api/projects` → `ProjectSummary[]` `{id, name, width, height, fps, duration, updatedAt}`
- `POST /api/projects` `{name?, width?, height?, fps?}` → `{project: Project}` (defaults 1920x1080@30)
- `GET  /api/projects/:id` → `{project: Project, version: number, assets: Asset[]}`
- `DELETE /api/projects/:id` → `{ok}`
- `POST /api/projects/:id/ops` `{op: string, args: object}` → `{project, version}`
  - THE single mutation entry point. `op` = any op name exported by `@lyra/timeline`
    (`addItem`, `moveItem`, `splitItem`, `trimItem`, `slipItem`, `deleteItems`,
    `cloneItem`, `editItemProperties`, `setTransform`, `writeKeyframes`,
    `writeEffects`, `setMask`, `removeMask`, `setTimeRemap`, `setVolume`,
    `consolidateTracks`, `resizeCanvas`, `setCaptionItems`, `addTrack`).
    Engine whitelists names, applies to stored doc, bumps `version`, persists,
    broadcasts over WS. `OpError` → HTTP 422 `{error: {code, message}}`.
- `POST /api/projects/:id/ops/batch` `{ops: [{op, args}]}` → same (applied atomically, one broadcast)
- `GET  /api/projects/:id/assets` → `Asset[]`
- `POST /api/projects/:id/assets` — multipart form, field `file` (repeatable) → `Asset[]`
  (returned immediately with `status:"processing"`; readiness arrives via WS)
- `DELETE /api/projects/:id/assets/:assetId` → `{ok}`
- `GET  /media/*` — static files from `data/media/` with **HTTP Range support**
  (required for video scrubbing). Asset paths in JSON are relative URLs like
  `/media/{projectId}/{assetId}/proxy.mp4`, `.../thumb.jpg`, `.../original.<ext>`, `.../waveform.json`
- `POST /api/projects/:id/export` `{width?, height?, fps?, codec?: "h264", crf?}` → `{jobId}`  (Wave 2b)
- `GET  /api/exports/:jobId` → `{jobId, status: "queued"|"rendering"|"done"|"error", progress: 0..1, outputUrl?, error?}`
- `GET  /api/projects/:id/frame?t=<seconds>` → `image/png` rendered frame  (Wave 2b)

## Asset JSON (extends @lyra/timeline Asset)

`{id: "video_1", projectId, kind, filename, status, duration?, width?, height?, fps?,
  originalUrl, proxyUrl?, thumbUrl?, waveformUrl?, transcript?, tags?, createdAt}`

The Remotion composition uses `proxyUrl ?? originalUrl` for preview; export uses `originalUrl`.
Compositions receive `assets` as a map `Record<assetId, {src, ...meta}>` in inputProps:
`{project: Project, assets: Record<string, AssetRef>}` where
`AssetRef = {src: string (absolute URL), width?, height?, duration?, kind}`.

## WebSocket — `ws://localhost:3333/ws?projectId=<id>`

Server → client messages (JSON):
- `{type: "project:update", projectId, version, project}`  (full doc; client replaces if version > local)
- `{type: "asset:update", projectId, asset}`               (processing → ready, analysis added)
- `{type: "export:progress", jobId, status, progress, outputUrl?}`
Client → server: `{type: "ping"}` keepalive only. All mutations go through REST.

## DB (engine-internal, libsql `file:data/lyra.db`)

- `projects(id TEXT PK, name, doc TEXT json, version INTEGER, created_at, updated_at)`
- `assets(id, project_id, kind, filename, status, meta TEXT json, created_at, PK(project_id,id))`
- `op_log(id INTEGER PK, project_id, version, op, args TEXT json, created_at)`
- `exports(job_id TEXT PK, project_id, status, progress REAL, output_path, error, created_at)`
Create with `CREATE TABLE IF NOT EXISTS` at boot (no migration tooling in v1).

## Rules for all agents

- Deps are preinstalled — do NOT run `npm install` or add packages. Hand-roll or use what exists.
  If truly blocked by a missing package, note it in your final report and stub around it.
- Do not touch workspaces outside your assignment. Do not git commit (orchestrator commits).
- React is pinned 18.3.1 via root overrides — never change. Remotion family pinned 4.0.286.
- DB is libsql (`drizzle-orm/libsql`, `createClient({url:"file:..."})`) — NOT better-sqlite3.
