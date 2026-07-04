# Lyra

A self-hosted AI video editor — a personal recreation of [Vyra](https://www.usevyra.com):
edit video in the browser **or let Claude edit it for you** over MCP, with local
AI (Whisper transcription, semantic footage search), code-based motion graphics,
and pixel-exact MP4 export via Remotion.

## What you get

- **Browser editor** — multi-track timeline (drag, trim, split, snap), live
  preview, inspector with effects & keyframes, asset library with proxies,
  thumbnails and waveforms. Dark, CapCut-style UI.
- **MCP server (38 tools)** — connect Claude Code / Claude Desktop / any MCP
  client and say "add captions", "cut this to the beat", "make a title card".
  Edits appear in the open browser tab in real time via WebSocket.
- **Local AI, no API keys** — Whisper (transformers.js) transcription and
  word-timed captions; CLIP tagging + natural-language footage search. All
  models run on CPU and cache locally.
- **Real export** — the same React composition that powers the preview renders
  your MP4 (H.264, up to source resolution) server-side. Frame capture for
  agent visual verification.
- **No cloud dependencies** — SQLite (libsql) + your disk. ffmpeg is bundled
  via npm; nothing to install besides Node.

## Quickstart

Requirements: Node ≥ 20 (tested on 24). Windows, macOS, Linux all fine.

```bash
npm install
npm run dev        # web on http://localhost:3000, engine on http://localhost:3333
```

Open http://localhost:3000 → New project → drop media in → edit.

First AI use downloads models (~150 MB Whisper) into `data/models/`.
First export downloads Remotion's headless browser (one-time).

## Connect Claude (MCP)

With the engine running:

```bash
claude mcp add --transport http lyra http://localhost:3333/mcp
```

or in `.mcp.json` / Claude Desktop config:

```json
{ "mcpServers": { "lyra": { "type": "http", "url": "http://localhost:3333/mcp" } } }
```

Stdio alternative (Claude Desktop without the HTTP server):

```json
{ "mcpServers": { "lyra": {
  "command": "npm", "args": ["run", "mcp:stdio"],
  "cwd": "<repo>/apps/engine" } } }
```

Then just talk: *"open my project, add the intro clip, put a lower third with
my name at 2s, add captions, export."* The browser tab updates live as Claude works.

## Layout

```
packages/timeline      timeline document schema + pure edit operations (the core)
packages/compositions  Remotion composition that renders timeline JSON (preview + export)
apps/web               Next.js editor UI (:3000)
apps/engine            Hono server (:3333) — REST, WebSocket, MCP, media pipeline,
                       AI analysis, Remotion render queue
data/                  SQLite DB, media files, models, renders (gitignored)
```

Docs: [ARCHITECTURE.md](ARCHITECTURE.md) · [CONTRACT.md](CONTRACT.md) ·
[MCP-SPEC.md](MCP-SPEC.md) · [AI-SPEC.md](AI-SPEC.md)

## Hosting

Runs anywhere Node runs. For access from other machines / friends:

- **Your PC + Cloudflare Tunnel** (free): `cloudflared tunnel --url http://localhost:3000`
- **VPS**: clone, `npm install`, `npm run dev` behind a reverse proxy — or
  `docker compose up` (see docker-compose.yml). 2 vCPU / 4 GB RAM is comfortable;
  transcription and export are CPU-bound.

Note: Vercel/serverless won't work — rendering, ffmpeg, and local models need a
persistent process.

## Credits

Built as a personal-use recreation inspired by Vyra's product design
(usevyra.com). Not affiliated. Powered by Remotion (free for personal use,
see remotion.dev/license), transformers.js, Hono, Next.js.
