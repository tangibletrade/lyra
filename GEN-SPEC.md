# Palmier waves — Generative timeline + provenance + NLE export

Two independent agents: G1 (generative clips + provenance/re-roll), G2 (NLE export).
80/20 call: build the generative FRAMEWORK with a provider interface; wire a
cheap/free IMAGE provider first (works today, no costly video-API setup), video
providers pluggable behind the same interface (BYOK, user adds later). NLE export
is pure value, zero external deps — ship it fully.

## G1 — Generative clips + provenance/re-roll

The Palmier core: a timeline item can be a PROMPT that generates its own media,
and "every clip remembers how it was made" (inspect → regenerate → variations →
edit-prompt-rerun). Lyra already ingests downloaded media + renders code MGs, so
this extends existing plumbing.

### Schema (additive)
- New asset kind stays `image`/`video`/`audio` but assets gain
  `meta.generation?: { provider, model, prompt, negativePrompt?, seed?,
  firstFrameAssetId?, lastFrameAssetId?, refImageAssetIds?, params?, createdAt }`
  — the RECIPE. Any generated asset carries it.
- Optional `GenJob` table (owner-scoped): id, ownerId, projectId?, status
  (queued|running|done|error), recipe (json), resultAssetId?, error?, createdAt.

### Provider interface (`src/gen/providers/`)
`GenProvider = { id, kinds: ("image"|"video")[], generate(recipe, ctx) →
{bytes, ext, mime} }`. BYOK keys via the H2 per-user settings pattern
(`gen` block: per-provider key, encrypted). Providers:
- **`pollinations` (image, FREE, no key)** — wire this FIRST as the default so
  generation works out-of-box (https://image.pollinations.ai/prompt/<prompt> →
  PNG; supports seed/width/height/model params). Keyless.
- **`openai-image` (image, BYOK)** — DALL·E/gpt-image via the user's OpenAI key
  (chat settings already store one). Optional.
- **`replicate` (image+video, BYOK)** — a generic Replicate runner (user sets
  model slug + token) so video models (Kling/Luma/etc.) are reachable without
  hardcoding each. Stub the call cleanly; NOT_CONFIGURED without a token.
- First/last-frame + ref images: pass as image inputs where the provider
  supports them (Replicate video models); for image providers, ref images guide
  via img2img where available, else recorded in the recipe for provenance only.

### Flow + tools
- `src/gen/queue.ts` — job queue (concurrency 1-2, owner-scoped ALS like farm):
  recipe → provider.generate → ingestAssetBytes (stamps meta.generation) →
  broadcast asset:update → optional auto-add to timeline at a given time.
- REST: `POST /:id/generate {kind, prompt, provider?, model?, seed?,
  firstFrameAssetId?, lastFrameAssetId?, refImageAssetIds?, params?, addToTimeline?}`
  → {jobId}; `POST /:id/regenerate {assetId, overrides?}` (re-run recipe, new
  seed unless fixed; keeps old asset — non-destructive); `POST /:id/variations
  {assetId, n}` (n re-rolls, different seeds); `GET /gen-jobs/:jobId`.
- MCP: `generateMedia`, `regenerateAsset`, `generateVariations`,
  `listGenProviders` — so Claude can generate b-roll it can't find (closes the
  farm loop). getAgentOverview teaches it.
- **Provenance UI** (web): Inspector "Recipe" section on any generated asset/item
  — shows prompt, model, seed, first/last-frame + ref thumbnails; buttons
  **Regenerate** (new seed), **Variations** (grid of N → pick), **Edit prompt &
  rerun**. AssetPanel: a "Generate" tab (prompt box + provider/kind picker +
  optional first/last-frame + ref pickers → generates into the project). Timeline
  shows a small ✦ badge on generated clips; while a gen runs, a skeleton/spinner
  clip (reuse the presence/WS layer).

### Verify (G1)
- Keyless pollinations image gen: `POST /generate {kind:"image", prompt:"a red
  apple on a table"}` → job done, asset created with `meta.generation` recipe,
  file on disk, PNG valid (READ it — confirm it's a real image, roughly on-prompt).
- regenerate → new asset, same recipe, different seed, old asset intact.
- variations n=3 → 3 assets.
- MCP generateMedia + listGenProviders in tools/list; owner-scoped.
- Recipe survives round-trip (asset-json exposes meta.generation).
- `npm run verify` 7/7. (Video providers: unit-test the interface + NOT_CONFIGURED
  path without a token; do NOT require a paid key to pass.)

## G2 — NLE export (Premiere / DaVinci XML + EDL)

Pure value, no external deps. Export the timeline doc to formats pros finish in.
- `src/nle/fcpxml.ts` — FCPXML 1.9+ (DaVinci Resolve + Premiere both import it):
  map project → resources (asset files) + a sequence/spine with clips positioned
  by start/duration, using each item's trim + source. Video/audio items → clips;
  text/shape/MG → gaps or titles where expressible (document what maps and what
  doesn't). Frame-accurate via project.fps.
- `src/nle/edl.ts` — CMX3600 EDL (video track cuts + basic dissolves from our
  transitions). Simpler, universal.
- REST: `GET /:id/export/fcpxml`, `GET /:id/export/edl` → downloadable file.
  MCP `exportNLE {projectId, format}`. Web: add "FCPXML (Premiere/DaVinci)" and
  "EDL" to the Export dialog alongside MP4/matrix; downloads the file.
- Verify: build a project with 2 trimmed video clips + a cut → export FCPXML →
  assert well-formed XML, correct fps/timebase, both clips with right
  in/out/timeline positions; export EDL → assert valid CMX3600 event lines with
  correct timecodes. (Bonus if a real NLE is available — not required; validate
  structure via a parser/xsd-lite check.) `npm run verify` 7/7.

## Rules
- G1: apps/engine src/gen/** + routes + mcp/tools-gen.ts + asset meta.generation
  + owner-scoped GenJob + apps/web Generate tab + Recipe inspector. G2:
  apps/engine src/nle/** + routes + mcp/tools-nle.ts + Export dialog entries.
  Both additive, no new deps (global fetch for providers), owner-scoped (H1),
  no commits, run `npm run verify` before done.
