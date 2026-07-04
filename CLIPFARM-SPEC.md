# Waves 15–18 — Polish batch + Clip Farm

Runs after Wave 14. Order: 15 (P1 ∥ P2) → 16 (Q1 ∥ Q2) → 17 (personas+meme
toolkit) → 18 (farm pipeline + board). All agents obey DESIGN-SPEC.md tokens,
optional-MCP-module pattern (`mcp/tools-*.ts`), no installs w/o orchestrator,
no commits, unique test ports, cleanup.

## Wave 15 — Audio polish + export matrix

**15-P1 (engine-heavy): ducking + audio cleanup**
- **Auto ducking**: `ai/ducking.ts` — given a project, find speech spans
  (transcript word times of video/audio items, merged with 250ms padding) and
  write volume keyframes on music/audio items overlapping them (duck to 22%,
  80ms ramps, restore in gaps >600ms). Op-level: batched writeKeyframes on
  `volume` (confirm the keyframe property exists for volume in @lyra/timeline;
  if only static volume exists, add `volume` to KeyframeProperty — tiny
  additive schema+composition change, coordinate: compositions AudioItemView/
  VideoItemView must read interpolated volume; verify in export). REST
  `POST /:id/duck` {targetItemIds?, duckTo?, padding?} + MCP `duckMusic`
  (module). Web: "Duck under speech" button in audio Inspector section.
- **Audio cleanup**: `media/audio-fix.ts` — "Fix audio" per asset: ffmpeg
  chain `highpass=f=80, afftdn=nf=-25, loudnorm=I=-16:TP=-1.5:LRA=11` →
  writes `fixed.m4a` variant; asset meta.audioFixedUrl; composition uses it
  when item.useFixedAudio (additive item field, default false; Inspector
  toggle + "Fix audio" button, MCP `fixAudio`). Export must honor it.
- Verify: speech+music project → duck → keyframes present, export's audio
  waveform shows music dip during speech (extract PCM, compare RMS in/out of
  speech spans); noisy clip (add ffmpeg noise) → fixed variant measurably
  quieter noise floor + loudnorm applied (ffprobe/astats).

**15-P2 (web+engine): social export matrix + stock media**
- **Export matrix**: ExportDialog v2 — checkboxes [16:9, 9:16 (auto-reframe),
  1:1 (auto-reframe)] + quality; queues N export jobs; 9:16/1:1 pipe through
  Wave-13R reframe applied to a TEMP COPY of the doc (never mutate the real
  project: build reframed doc in-memory via the reframe service, pass doc to
  renderer via renderDocStill-style docs — extend render queue to accept an
  inline doc override `enqueueExport(projectId, opts & {docOverride?})`).
  Results listed per aspect with download buttons. MCP `exportMatrix`.
- **Stock media**: `media/stock.ts` — providers Pexels (video+photo) +
  Freesound (SFX/audio), keys in settings (chat-settings dialog gains a
  "Integrations" section; graceful NOT_CONFIGURED). REST search + import
  (download → ingestAssetBytes). Web: AssetPanel "Stock" tab (search, provider
  filter, preview thumbs, import button). MCP `searchStockMedia` +
  `importStockMedia` (module tools-stock.ts). Attribution string stored in
  asset meta.
- Verify: matrix export of a 16:9 project → 3 files with correct dimensions
  (ffprobe); stock: without keys → clean empty-state; with keys if present →
  live search+import (else mock the HTTP layer and verify the pipeline).

## Wave 16 — Editing accelerators

**16-Q1: AI b-roll suggestions + transitions library**
- **B-roll**: `ai/broll.ts` — for a chosen video item's transcript utterances,
  embed each (MiniLM, cached) and match against library assets' CLIP frames +
  tags (cross-modal: also CLIP-text-embed the utterance); return top
  suggestions {utterance, timelineTime, assetId, frameT, score}. REST + MCP
  `suggestBroll`; agent/UI can then place picks (addMedia at the utterance
  time on an overlay track, 2-4s, optional auto-reframe crop). Web: Transcript
  panel "B-roll" lightbulb per utterance → suggestion popover with thumbs →
  click places.
- **Transitions**: first-class boundary transitions. Schema: additive
  `transitionIn/Out?: {kind: "crossfade"|"fade-black"|"wipe-left"|"wipe-right"|
  "push-up"|"blur", duration}` on ItemBase; compositions render them (opacity/
  clip-path/transform/filter around Sequence edges — overlap handling: for
  crossfade between adjacent clips, extend the outgoing item's render window;
  keep implementation within TimelineComposition using neighbor awareness).
  Ops `setTransition`. Web: clip context/Inspector "Transition" section +
  drag-a-transition chip onto a cut point in the timeline. MCP `setTransition`
  (in module tools-transitions.ts or reuse editProperties — module preferred).
  Update export verification: crossfade renders (captureFrame mid-transition
  shows blend).
- Verify: broll returns sane matches on test media (food words → food-tagged
  image); transitions: build 2-clip project, crossfade 0.5s → captureFrame at
  cut shows both sources blended (READ PNG); all existing tests still green
  (schema additive).

**16-Q2: Save-as-template + in-app recorder**
- **Templates**: `POST /:id/save-as-template` {name, description} → stores
  project doc skeleton (items stripped of assetIds → placeholder slots with
  kind+duration+position, style/template/canvas kept) in `user_templates`
  table; project wizard "My templates" section → create-from-template
  (placeholders become empty slots; AssetPanel prompts to fill). MCP
  `saveAsTemplate` + `listMyTemplates` + createProject {userTemplateId}.
  TopBar "Save as Template" (Vyra parity).
- **Recorder**: RightRail "Record" → drawer: screen (getDisplayMedia), webcam
  (getUserMedia), or both (PiP composite via canvas captureStream); device
  pickers, countdown, pause/resume, preview, then upload through the existing
  multipart path (webm) + auto-add to timeline option. Mic track included;
  transcription picks it up.
- Verify: template round-trip (save → create-from → structure matches, slots
  empty); recorder verified to the extent headless allows (upload path with a
  premade webm incl. video track → kind=video; UI compiles, device-absent
  fallback messages).

## Wave 17 — Personas ("modes") + meme toolkit

- **Personas**: `personas` table + seed 4 defaults:
  `linkedin-pro` (light fun/professional, 16:9+9:16, clean-bottom captions,
  memeIntensity 1, CTA "follow for more", tone prompt),
  `ig-unhinged` (ultra fun chaotic, 9:16, bold-center-word captions, meme
  intensity 3, heavy SFX/zooms),
  `got2eat` (food brand: appetizing, punchy, 9:16+1:1, warm accent style,
  food-emoji allowed, brand hashtags placeholder),
  `clean` (no meme treatment).
  Fields: id, name, description, tonePrompt, platforms[{platform, aspect,
  durationTargetSec}], captionTemplate, stylePreset, memeIntensity 0-3,
  sfxPalette (tag list), hashtags, cta, emoji policy. CRUD REST + editor UI
  (settings-style dialog, "Personas" — create/edit/duplicate).
- **Mode button**: TopBar persona selector (chip showing active persona);
  stored on project (additive `personaId?`); when set: chat system prompt and
  MCP getAgentOverview inject the persona block ("This project is in
  <persona> mode: <tonePrompt>; captions <template>; meme intensity N —
  follow it for every creative decision"); addCaptions defaults to persona
  captionTemplate; setTemplate-style canvas hint.
- **Meme SFX library**: `data/sfx/` folder is first-class: engine scans it at
  boot + on demand (`GET /api/sfx`), ffprobes durations, serves via /media
  route (map prefix). Starter pack: script `scripts/fetch-sfx.mjs` pulling ~15
  CC0 meme-class sounds from Freesound BY ID (boom, bruh-adjacent, record
  scratch, whoosh, ding, applause, crickets, pop, riser, sad trombone…) when a
  Freesound key exists; otherwise generate 6 synthetic placeholders with
  ffmpeg (boom=low sine burst, whoosh=noise sweep, ding, pop, scratch-ish,
  riser) so the feature works keyless out of the box. MCP `listSfx` +
  `addSfx` {name, atSeconds, volume} (drops on an audio track; module
  tools-meme.ts). Web: AssetPanel "SFX" tab with one-click audition + add at
  playhead.
- **Meme edit moves** (ops-level compound actions, module tools-meme.ts +
  Inspector quick-actions): `crashZoom` {itemId, atSeconds, intensity}
  (scale keyframes 1→1.18→1 in 200ms + optional boom), `freezeScratch`
  {atSeconds} (split, 600ms freeze via timeRemap speed 0 fallback: clone frame
  as image via extract-frame, + scratch SFX), `impactCaption` {text, atSeconds}
  (bold-center MG preset 700ms with pop-in), `shake` {atSeconds, duration}
  (x/y jitter keyframes, deterministic), `emphasisZooms` {itemId} (auto: crash
  zooms at transcript emphasis words — loud words via PCM RMS at word times,
  cap by memeIntensity). Each returns summaries; captions/impact respect
  persona style.
- Verify: persona CRUD + mode injection (stub chat run shows persona text in
  system prompt; getAgentOverview contains block when set); SFX keyless
  fallback generates + lists + adds at playhead (doc assert); crashZoom/
  impactCaption/shake produce expected keyframes/items (doc asserts) +
  captureFrame at an impact moment (READ PNG).

## Wave 18 — Clip Farm

The payoff. One page: drop raw footage → pick personas + clip count → Run →
grid of finished clips.

- **Moment mining** (`farm/mining.ts`): candidate segments from (a) transcript
  windows (utterance groups 8-45s) scored by LLM (one batched call: "rate each
  candidate 0-100 for viral hook potential per persona; return hook line +
  suggested caption + 1-3 punch moments (word indexes) + sfx cues + reason"),
  (b) energy peaks (PCM RMS spikes) and scene-cut density as tiebreakers,
  (c) beats data if music. No-speech footage: fall back to scene/energy
  segments with CLIP tag summaries as LLM context. Requires Anthropic key
  (clean NOT_CONFIGURED otherwise).
- **Assembly** (`farm/assemble.ts`, deterministic — no agent loop): per
  selected moment × persona: create project (persona canvas/style/mode set,
  named "<source> — <hook> [<persona>]"): addMedia trimmed segment →
  autoReframe (Wave 13R) if vertical → persona captions (Wave 14D speaker
  styles if present) → hook title card first 1.2s (impactCaption/MG preset,
  hook text) → meme pass per memeIntensity (emphasisZooms, SFX at cues,
  optional freezeScratch at the punchline) → duck any music (15-P1) → save
  checkpoint "farm v1" → enqueue export (persona aspects; reuse export matrix
  path). Concurrency 1-2; progress via WS `farm:progress`.
- **Farm runs**: `farm_runs` + `farm_clips` tables (run: id, source assets,
  personas, params, status; clip: run_id, project_id, persona, score, hook,
  caption, export job ids, status, approved). REST: create run (accepts
  existing project assets or a dedicated "farm inbox" project), list, get,
  approve/reject clip, regenerate clip (re-mine excluded or re-assemble with
  variation temperature), delete run (cascades projects? NO — keep projects,
  flag them).
- **Web `/farm`**: drop-zone (uploads to a dedicated farm project), persona
  multi-select with mode chips, clips-per-persona count, Run button; live
  progress board; clip grid cards: thumbnail (frame), hook, caption (editable
  → PATCH), persona chip, score, duration; actions: preview (player modal),
  open in editor, approve, regenerate, download exports per aspect. Global
  nav entry from the project list page.
- **MCP**: tools-farm.ts — `runClipFarm` {assetIds?, personas, clipsPerPersona},
  `getFarmStatus`, `listFarmClips` — so you can also just tell Claude "farm
  this footage for got2eat".
- Verify (stub LLM per chat/stub pattern): 2 test videos w/ SAPI speech → run
  with 2 personas → ≥2 clips per persona created as real projects with
  captions + hook card + zoom keyframes + SFX items; exports complete;
  board lists them; approve/regenerate paths work; captureFrame 2 clips
  (READ: hook card visible, captions styled differently per persona). With a
  real key (if present): one real mining call on the SAPI clip.
