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
git clone https://github.com/jai-son-j/lyra.git
cd lyra
npm install
npm run dev        # web on http://localhost:3000, engine on http://localhost:3333
```

Open http://localhost:3000 → New project → drop media in → edit.

A local editor does not need a `.env`. A multi-user cloud deploy does: copy
`.env.example` to `.env` and replace every `CHANGE_ME_*` placeholder. See
[Environment](#environment).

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

## Environment

Secrets stay in `.env`, which is gitignored. `.env.example` lists the cloud
variables with placeholders only.

Required for `LYRA_CLOUD=1` (generate each with `openssl rand -hex 32`):

| Variable | Role |
| --- | --- |
| `SESSION_SECRET` | Signs the session cookie |
| `DATA_KEY` | Encrypts per-user API keys at rest. The engine refuses to boot in cloud mode if this is unset |
| `LYRA_ADMIN_TOKEN` | Admin header for `scripts/lyra-adduser.mjs` and `scripts/lyra-invite.mjs` |

Also set for the cloud image: `LYRA_CLOUD=1`, `NEXT_PUBLIC_LYRA_CLOUD=1`,
`LYRA_COOKIE_SECURE=1`. Leave `NEXT_PUBLIC_ENGINE_URL` empty when Caddy serves
the web app and the engine on one origin.

Optional, and empty unless you want a shared server key. Each user can store
their own instead:

| Variable | Role |
| --- | --- |
| `ANTHROPIC_API_KEY` | Chat copilot, only if `LYRA_SHARED_AI=1` |
| `OPENAI_API_KEY` | Image generation provider |
| `REPLICATE_API_TOKEN` | Image generation provider |
| `PEXELS_API_KEY` | Stock video and photos |
| `FREESOUND_API_KEY` | Stock sound effects |

`scripts/fetch-sfx.mjs` can also read `FREESOUND_API_KEY`. With no key it
synthesizes the short WAV files in `data/sfx/`. Those committed files are the
synthesized ones.

## Contributing

Issues and pull requests: https://github.com/jai-son-j/lyra

```bash
npm install
npm test              # @lyra/timeline
npm test -w engine    # engine
npm run verify:fast
```

Node ≥ 20. Do not commit `.env`, key files, database dumps, or user media.

## License

Lyra's own source is [MIT](LICENSE). Copyright (c) 2026 Jaison Jayaraj.

Not every dependency is MIT:

- `ffmpeg-static` (5.3.0 in the lockfile) is GPL-3.0-or-later. Lyra runs that
  ffmpeg binary as a separate process. The binary stays under GPL-3.0.
- Remotion (`remotion`, `@remotion/player`, `@remotion/bundler`,
  `@remotion/renderer`, `@remotion/google-fonts`, all 4.0.286) is under the
  [Remotion License](https://remotion.dev/license). Individuals, non-profits,
  and for-profit organizations with up to 3 employees may use it for free to
  create videos. Larger for-profit organizations need a company license. The
  license does not allow selling a separate derivative of Remotion itself.
- Transitive `sharp` packages ship libvips binaries under LGPL-3.0-or-later.

No font files, model weights, or sample videos are stored in this repo.
Caption and title faces (Anton, Baloo 2, Nunito, Poppins, Playfair Display)
load through `@remotion/google-fonts`.

## Built by Jaison Jayaraj

Lyra is built by [Jaison Jayaraj](https://www.linkedin.com/in/jaison-jayaraj).
Follow him on [X](https://x.com/udonwallet) and
[LinkedIn](https://www.linkedin.com/in/jaison-jayaraj) for updates, and
[star the repo](https://github.com/jai-son-j/lyra) if you want to keep up with it.

[jaisonj.xyz](https://jaisonj.xyz)

## Credits

Built as a personal-use recreation inspired by Vyra's product design
(usevyra.com). Not affiliated. Powered by Remotion (see the license section
above), transformers.js, Hono, Next.js.
