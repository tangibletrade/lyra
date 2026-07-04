# Lyra MCP Server Spec (Wave 2a)

Goal: Claude (or any MCP client) edits Lyra projects the way Vyra's MCP works.
Transport: **Streamable HTTP** at `POST/GET/DELETE http://localhost:3333/mcp`
via `@modelcontextprotocol/sdk` (`StreamableHTTPServerTransport`), stateless mode
is fine (`sessionIdGenerator: undefined`). No auth in v1 (localhost).

## Project binding

Tools operate on an "active project". Resolution order:
1. explicit `projectId` param on the tool call (every tool accepts it, optional)
2. server-side active project set by `openProject` tool
3. if exactly one project exists, use it; otherwise return an error listing projects.

## Tools (names + behavior; JSON Schemas via zod-to-json-schema or sdk's zod support)

Orientation/read:
- `getAgentOverview()` → markdown orientation doc for agents (write one modeled on
  Vyra's: workflow, ID system, tracks/layering with track 1 on top, canvas coords
  top-left origin, effects rules, skill-free — condensed since Lyra has no skills).
- `listProjects()`, `openProject({projectId})`, `createProject({name?, width?, height?, fps?})`
- `context({projectId?, include?: "content"|"transcript"|"transcript_words"|"effects"|"keyframes"|"masks", types?, startSeconds?, endSeconds?})`
  → delegates to `getContext` from @lyra/timeline; `transcript`/`transcript_words`
  read asset transcripts intersected with timeline placement (Wave 3 fills data;
  until then return empty transcript gracefully).
- `viewProjectAssets({projectId?})` → asset list with meta, status, tags?, summary.
- `viewItemDetails({itemId, include?: "analysis"})` → full item JSON (+asset analysis when present).
- `listEffects({itemType?})`, `getEffectDetails({effectNames: string[]})` → from EFFECT_REGISTRY.
- `captureFrame({timestamps?: number[], quality?})` → renders real PNG frames via the
  render module (Wave 2b `renderStill`); return MCP image content blocks. If renderer
  unavailable, return a clear error.

Mutation (each returns a compact diff summary + new version, NOT the whole project;
all go through the same op-apply path as REST so WS broadcasts fire and the browser
updates live):
- `addMedia({items: [{assetId, trackId?, start?, trimStart?, trimEnd?, transform?}]})` (batch)
- `addText({text, start, end, trackId?, fontSize?, fill?, fontFamily?, align?, transform?, background?})`
- `addShape({shape, start, end, fill?, stroke?, transform?})`
- `addCaptions({utterances: [{words:[{text,start,end}]}], style?, trackId?})` → CaptionItems
  (if utterances omitted, use active project's asset transcripts when available — Wave 3)
- `addMotionGraphic({preset, props, start, end, trackId?})` (presets from compositions registry)
- `editMotionGraphic({itemId, propsPatch})`
- `editProperties({itemId, patch})`, `transformItem({itemId, transform})`,
- `moveItem({itemId, start?, trackId?})`, `changeTrack({itemId, trackId})`
- `splitItem({itemId, atSeconds})`, `slipItem({itemId, offsetSeconds})`,
  `trimItem({itemId, start?, end?})`, `deleteItems({itemIds})`, `cloneItem({itemId, start?})`
- `writeKeyframes({itemId, property, keyframes:[{time,value,easing?}], merge?})`
- `writeEffects({itemId, effects:[{name, params?}], mode: "add"|"update"|"remove"|"replace"})`
- `createMask({itemId, shape, points?, feather?, inverted?})`, `editMaskProperties`, `removeMask`
- `setTimeRemap({itemId, speed, maintainPitch?})`, `setVolume({itemId, volume, fadeIn?, fadeOut?})`
- `consolidateTracks()`, `resizeCanvas({width, height})`
Export:
- `exportProject({width?, height?, crf?})` → {jobId}; `getExportStatus({jobId})`
Search (Wave 3 upgrades; v1 basic):
- `searchProjectAssets({query})` → v1: filename/label substring match; Wave 3: semantic.
- `importFromDir({path})` → import media files from an allowed local directory
  (allowlist: a `data/import/` folder) as project assets.

## Implementation notes

- Mount inside apps/engine `src/mcp/` (placeholder exists). One `McpServer` instance;
  register tools with zod schemas; handle POST /mcp with transport per request.
- Tool handlers call the SAME internal service used by REST ops route (extract a
  `applyOps(projectId, ops[])` service if the Wave 1b agent didn't already).
- Every mutation tool result should include: `{version, summary: "...", affectedItemIds}`
  plus a compact `contextLite` (track/item timing overview) so agents stay oriented.
- Return errors as MCP tool errors with the OpError code in the message.
- Add `GET /mcp/health` for quick diagnosis.
- Also expose stdio entry `src/mcp/stdio.ts` (script `mcp:stdio`) that connects to the
  same tool registry over StdioServerTransport for Claude Desktop local config.
- Verify with a small node script speaking MCP over HTTP (initialize, tools/list,
  call context + addText against a test project) — the SDK's Client class works.
