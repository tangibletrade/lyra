# Lyra

A self-hosted AI video editor — a personal recreation of [Vyra](https://www.usevyra.com):
edit video in the browser **or let Claude edit it for you** over MCP, with local
AI (Whisper transcription, semantic footage search), code-based motion graphics,
and pixel-exact MP4 export via Remotion.

## What you get

- **Browser editor** — multi-track timeline (drag, trim, split, snap), live
  preview, inspector with effects, keyframes & masks, asset library with
  proxies/thumbnails/waveforms, voice-over recording, undo/redo. Dark,
  CapCut-style UI with a Vyra-style tool rail.
- **MCP server (55+ tools)** — connect Claude Code / Claude Desktop / any MCP
  client and say "add captions", "put together a rough cut", "make a title
  card". Edits appear in the open browser tab in real time — with a live
  "Follow Claude" presence layer (ghost cursor, item spotlights, activity feed).
- **In-app chat copilot** — the same agent, built into the editor (bring your
  own Anthropic key, or point it at local Ollama). It can capture frames to
  see its own work.
- **Project setup** — templates (Vlog/YouTube/Square/Cinematic…), 8 style
  presets applied across text/captions/graphics, reference videos that guide
  the AI's style.
- **Motion graphics** — 26 designed presets in a live-thumbnail browser, plus
  a sandboxed dynamic runtime: Claude writes custom animated TSX components
  that can embed your own footage. A weekly **trend scout** auto-authors
  currently-viral formats as new validated presets ("Trending" tab).
- **Local AI, no API keys** — Whisper (transformers.js) transcription and
  word-timed captions; SigLIP2 tagging + natural-language footage search
  (falls back to CLIP); learned beat tracking via the optional `beat_this`
  sidecar, else built-in DSP; background removal (RMBG). All models run on CPU
  and cache locally.
- **Creator tooling** — platform preview overlays (TikTok / IG Reels / Shorts /
  YouTube / LinkedIn chrome with safe zones + "your title is under the like
  button" collision warnings), an influencer-grade thumbnail studio (frame
  grab, subject cutout, 6 pro presets), and a LinkedIn article writer fed by
  your video's transcript.
- **Checkpoints & history** — every edit persists live; auto-checkpoints,
  Ctrl+S named saves, and a history drawer with safe restore.
- **Real export** — the same React composition that powers the preview renders
  your MP4 (H.264 + AAC, up to source resolution) server-side. Frame capture
  for agent visual verification.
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

For Claude Desktop, build the one-click bundle and open it:

```bash
npm run mcp:bundle   # → dist/lyra.mcpb
```

Full setup for every client — Claude Code, Desktop, Cursor, Codex, and hosted
installs with per-user tokens — is in **[docs/CONNECT-AGENTS.md](docs/CONNECT-AGENTS.md)**.

Then just talk: *"open my project, add the intro clip, put a lower third with
my name at 2s, add captions, export."* The browser tab updates live as Claude works.

Agents should call `getAgentOverview()` and then `listSkills()` first. Lyra
exposes ~70 tools; the **skills** (`loadSkill({name})`) carry the ordering and
preconditions for each kind of job — captions, short-form assembly, beat sync,
clip farm, generation, b-roll, audio cleanup, masking, brand, delivery — which
the flat tool list cannot.

## What's free

**Everything except generation, and generation is bring-your-own-key.**

The editor and all of the understanding around it — timeline, transcription,
semantic search, diarization, beat sync, the clip farm, captions, masks,
effects, thumbnails, MP4 export, NLE interchange — run on your machine, need no
account, and have no metering. That is the whole product for most uses.

Generating media from a prompt is the one exception, because it is the one
feature that spends someone else's money: each generated frame is a paid
third-party API call. Lyra does not resell inference. The default image
provider (`pollinations`) is free and keyless; OpenAI and Replicate are BYOK.
An unconfigured provider returns `NOT_CONFIGURED` with the setup step, and
nothing else in the app is affected. See `apps/engine/src/gen/entitlements.ts` —
that policy has exactly one home in the code.

## Layout

```
packages/timeline      timeline document schema + pure edit operations (the core)
packages/compositions  Remotion composition that renders timeline JSON (preview + export)
apps/web               Next.js editor UI (:3000)
apps/engine            Hono server (:3333) — REST, WebSocket, MCP, media pipeline,
                       AI analysis, Remotion render queue
data/                  SQLite DB, media files, models, renders (gitignored)
```

New here? **[docs/GETTING-STARTED.md](docs/GETTING-STARTED.md)** — the one flow to
start with, where every other feature fits, and what to check when something
looks broken.

Docs: [ARCHITECTURE.md](ARCHITECTURE.md) · [CONTRACT.md](CONTRACT.md) ·
[MCP-SPEC.md](MCP-SPEC.md) · [AI-SPEC.md](AI-SPEC.md) ·
[docs/CONNECT-AGENTS.md](docs/CONNECT-AGENTS.md)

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
