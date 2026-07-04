# Lyra — Personal AI Video Editor (Vyra clone)

Self-hosted recreation of Vyra (usevyra.com) for personal use: a browser timeline
editor + an MCP server so Claude (or any MCP client) can edit videos through 50+
tools + a local AI analysis pipeline + server-side export.

## How Vyra works (reference architecture, from their docs)

- Browser SPA editor: multi-track timeline, canvas preview, keyframes, effects,
  masks, captions, motion graphics rendered as React code components live on canvas.
- Remote MCP server (`api.usevyra.com/mcp`, OAuth) with 50+ tools; tool calls are
  relayed to a bound browser tab — the editor is the execution engine.
- Asset pipeline: upload → transcode/proxies → analysis (Whisper transcription,
  scene detection, ~18 AI tags/clip, embeddings for natural-language search).
- Server-side export up to 4K. Local-mode or cloud-mode storage.

## Lyra's design (deliberate differences)

Lyra improves on the relay design: the timeline is a **plain JSON document** and
**all mutations execute server-side** through a shared operations library. The
browser is just a live view (WebSocket-synced), so MCP tools work even with no
tab open, and there is exactly one writer.

Rendering is **Remotion end-to-end**: the same React composition that interprets
timeline JSON powers the in-browser preview (`@remotion/player`) and the export
(`@remotion/renderer`). Preview is pixel-identical to export, and "motion
graphics as code" is native.

All AI is **local/free**: transformers.js (ONNX) models — Whisper for
transcription, CLIP for frame tagging + visual search, MiniLM for text
embeddings. No API keys required. ffmpeg via `ffmpeg-static` (no system install).

## Monorepo layout (npm workspaces)

```
lyra/
  package.json               # workspaces: ["apps/*", "packages/*"]
  packages/
    timeline/                # THE CORE. Zod schemas + pure mutation ops
      src/schema.ts          #   Project, Track, Item, Effect, Keyframe, Mask...
      src/ops.ts             #   addItem, splitItem, trim, move, writeKeyframes...
      src/query.ts           #   context() serializer (lightweight + detail views)
    compositions/            # Remotion composition interpreting timeline JSON
      src/TimelineComposition.tsx   # tracks → layers; items → components
      src/items/             # VideoItem, AudioItem, ImageItem, TextItem,
                             # ShapeItem, CaptionItem, MotionGraphicItem
      src/effects/           # effect registry (CSS/SVG filters, vignette, etc.)
      src/animation.ts       # keyframe interpolation (linear/bezier easings)
  apps/
    web/                     # Next.js App Router :3000 — the editor UI
      app/(editor)/project/[id]/    # editor page
      components/editor/     # Timeline, TrackLane, ClipView, Playhead,
                             # PreviewPanel (@remotion/player), Inspector,
                             # AssetPanel, ExportDialog
      lib/engine-client.ts   # REST + WS client for the engine
      state/                 # Zustand stores (playback, selection, timeline mirror)
    engine/                  # Node (Hono) :3333 — single source of truth
      src/index.ts           # HTTP + WS server
      src/db/                # Drizzle + SQLite (data/lyra.db, WAL)
      src/routes/            # projects, assets, timeline ops, exports, search
      src/ws.ts              # broadcast timeline patches to open editor tabs
      src/mcp/               # @modelcontextprotocol/sdk streamable-HTTP at /mcp
        tools/               # the 50+ tools (see list below)
      src/media/             # ffmpeg-static: probe, proxy, thumbnails, waveforms,
                             # audio extraction, frame extraction
      src/ai/                # transformers.js workers:
                             #   whisper (transcribe), clip (tag+visual search),
                             #   minilm (text embeddings), scene-detect (ffmpeg)
      src/render/            # export queue → @remotion/renderer (bundle once,
                             # renderMedia per job), single-frame captureFrame
  data/                      # SQLite db + media/ (originals, proxies, thumbs,
                             # renders) — gitignored
  docker-compose.yml         # one-command deploy (later phase)
```

## Timeline document model (packages/timeline)

```ts
Project { id, name, fps: 30, width: 1920, height: 1080, durationOverride?, tracks: Track[] }
Track   { id, index, kind: "video"|"audio"|"overlay", items: Item[] }
ItemBase{ id, type, start, end, trackId, locked?, effects: Effect[], keyframes: Keyframe[], mask?: Mask }
VideoItem extends ItemBase { assetId, trimStart, trimEnd, transform: {x,y,scale,rotation,opacity}, volume, timeRemap? }
AudioItem { assetId, trimStart, trimEnd, volume, fadeIn?, fadeOut? }
ImageItem { assetId, transform }
TextItem  { text, fontFamily, fontSize, fill, stroke?, align, transform, background? }
ShapeItem { shape: "rect"|"ellipse"|"arrow"|"line", fill, stroke, transform }
CaptionItem { words: {text,start,end}[], style: CaptionStyle }   // one per utterance
MotionGraphicItem { code: string /* TSX component source */, props: json, assetRefs: string[] }
Effect   { name, params: Record<string, number|string|boolean> }   // from effect registry
Keyframe { property: "transform.x"|"transform.scale"|"opacity"|"effect:<name>.<param>",
           time, value, easing: "linear"|"easeIn"|"easeOut"|"easeInOut"|[x1,y1,x2,y2] }
Mask     { shape: "rect"|"ellipse"|"path", points?, feather, inverted, keyframes? }
Asset    { id /* video_1 style */, kind, filename, duration, width, height, fps,
           proxyPath, thumbPath, waveformPath?, transcript?, tags?, sceneCuts?,
           clipEmbeddings?, status: "processing"|"ready" }
```

IDs follow Vyra's convention: assets `video_1`, `image_3`; timeline items
`{assetId}_{instance}` (`video_1_2`), standalone `text_1`, `shape_2`.
Track 1 renders ABOVE track 2 (lower index = higher visual priority).

Every mutation is a named op in `ops.ts` (pure: `(project, args) → project`),
executed only by the engine, persisted, then broadcast as `{projectId, version,
patch}` over WS. Web UI edits call the same ops via REST; MCP tools call them
in-process. Keep an op log table for undo.

## MCP tools (engine /mcp, streamable HTTP, no auth in v1 — localhost)

Mirror Vyra's surface: `getAgentOverview`, `context` (lightweight + include=
content|transcript|transcript_words|effects|keyframes|masks, time-range scoped),
`viewProjectAssets`, `viewItemDetails`, `searchProjectAssets` (semantic),
`searchUserLibrary`, `addMedia` (batch, with trimStart/trimEnd), `addText`,
`addShape`, `addCaptions`, `addMotionGraphic`, `editMotionGraphic`
(patchCode/updateCode), `editProperties`, `transformItem`, `moveItem`,
`changeTrack`, `splitItem`, `slipItem`, `cloneItem`, `deleteItems`,
`consolidateTracks`, `writeKeyframes`, `writeEffects`, `listEffects`,
`getEffectDetails`, `createMask`, `editMaskProperties`, `writeMaskPoints`,
`removeMask`, `setTimeRemap`, `resizeCanvas`, `captureFrame` (renders real
frames via Remotion → returns images), `exportProject`, `getExportStatus`,
`importFromDir`, `listCaptionTemplates`.

## Phases

1. **Foundation** — monorepo, timeline schema+ops, engine (DB, REST, WS),
   web editor shell: player preview + track timeline + upload + drag/trim/split.
2. **MCP** — full tool suite on the engine; live sync into the open editor.
3. **Export & frames** — render queue, MP4 export, captureFrame.
4. **Speech** — Whisper transcription on upload; addCaptions; transcript view;
   filler-word/dead-air cleanup ops.
5. **Understanding** — scene detection, CLIP tags, embeddings, semantic search.
6. **Full clone polish** — motion-graphic presets + codegen, masks UI,
   background removal (rembg-class ONNX model), templates, caption styles,
   docker-compose, simple auth for friends.

## Conventions

- TypeScript strict everywhere. Zod-validate at every boundary (REST, WS, MCP).
- npm workspaces (no pnpm on this machine). Node 24.
- ffmpeg: `ffmpeg-static` + `ffprobe-static`. Never assume system ffmpeg.
- AI models: `@huggingface/transformers` (onnx, cached under data/models/).
- Ports: web 3000, engine 3333. Engine is the only DB writer.
- React 18 + Remotion 4.x pinned in both web and compositions.
