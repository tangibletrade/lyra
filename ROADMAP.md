# Lyra Roadmap

Living index of what's shipped and what's planned. Spec files hold the detail.

## Shipped (on `main`, pushed to github.com/tangibletrade/lyra)
- **Core editor + engine** — timeline doc, Remotion render, MP4 export, MCP (55+ tools),
  local AI (Whisper/CLIP/diarization), semantic search. (waves 0–4, ARCHITECTURE.md)
- **Editor features** — motion-graphic presets (26) + dynamic code MGs, captions,
  masks, keyframes, transitions, undo/redo, checkpoints/history, voice-over,
  recorder, save-as-template. (waves 5–7, 11B, 16)
- **AI/creator** — in-app chat copilot, Claude presence layer, thumbnail studio,
  platform preview overlays, article writer, trend scout, b-roll suggestions,
  auto-ducking + audio cleanup, beat sync, auto-reframe, review links,
  personas + meme toolkit, **Clip Farm**, export matrix, stock media. (waves 8–18)
- **Design** — "Native Studio" v2.1 identity (DESIGN-SPEC / v2 / v2.1). Screenshot-verified.
- **Hosting H1** — multi-user auth + per-user ownership + strict isolation
  (31/31 isolation test), `LYRA_CLOUD` dual-mode. (HOSTING-SPEC.md)

## Auto-edit (2026-08-20) — the video-editor-agent features
`References/video-editor-agent.txt` (shared 2026-08-17) was compared against
Lyra and all seven ideas approved, then the session that was meant to build them
got consumed by an export bug — the real cause turned out to be RAM, not frame
seeking — and none of them landed. Built now, on `main`:

- **Auto-edit without a reference** — the unlock. `pickReference` used to throw
  NO_REFERENCE (422) before any stage ran, so "drop in footage, get a cut" was
  impossible. place/pacing/grade now skip themselves; captions, cast intro,
  punch-ins, sound design and audio run off the footage's own transcript.
  `POST /draft/auto[/plan]` + the `autoEdit` MCP tool. The whole build is ONE
  undo now, not one per stage.
- **Retention punch-ins** — framing hard-snaps tight↔loose on cuts, clause
  starts and stressed keywords, on a cadence floor (the doc's "snap on every
  cut" strobes at our cut densities). Fixed the same base-scale bug in
  `planEmphasisZooms`, which hardcoded scale 1 and so undid cover-fit crops.
- **Freeze-frame cast intro** — a REAL held frame with a silent gap (split +
  per-track ripple), nametags that slam in, names from diarization +
  `speakerNames`, never invented. `freezeScratch` is a different thing (an
  overlay that doesn't stop the timeline) and both now exist.
- **Sound design** — clicks on caption cuts and punch-ins, dings on stat cards,
  the freeze reveal and the climax. 11 SFX all peak-normalised to −1 dBFS,
  assets deduped per project, and a real programme limiter after the render
  (`alimiter` needs `level=disabled` or it normalises back up to clipping).
- **Stat card citations** + a **preset parity test** for the registry↔MCP mirror
  the SYNC CONTRACT comment admitted was unenforced.
- **Font fallback guard** — only Anton/Baloo2/Nunito are loaded, so
  `Impact, 'Arial Black', …` silently became a wide generic on a render host.
  `resolveLoadedFamily` appends a loaded family of matching character.
- **Conditional mezzanine** — full-res CFR copy with 1s keyframes, but only for
  sources that probe sparse (4 of 32 clips in the test project). The earlier
  unconditional version was reverted for costing a second copy of everything.

Not built, deliberately: **active-speaker detection** ("whose mouth moves") —
CPU-bound, same class as SAM2 propagation.

## Vlog workflow (2026-09-12) — one button from upload to a 30s/60s cut
A code review of `main` found the auto-edit could decorate a timeline but not
build one: without a reference video place/pacing/grade skipped themselves,
there was no target length, and a no-op returned the same shape as a cut.
Built, on this branch:

- **Story-beat assembly** (`ai/story-draft.ts`) — no reference needed. Beats
  are runs of utterances cut on whisper's boundaries; hook first, body in the
  order it was shot, a complete-sentence payoff last, silent clips as short
  b-roll. Dead air gone by construction. The target is a hard ceiling.
- **Duration contract** — `targetSeconds` on every draft route; the cast
  intro's hold is budgeted, and a final `duration` stage trims anything past
  the target. `POST /draft/vlog` + `makeVlog` MCP tool + a **Make vlog**
  button in the editor (30s / 60s), with a report that names what broke.
- **Honest results** — an `analysis` stage up front (pending / failed clips
  named), and `summary.{complete,durationSeconds,problems}` on every build so
  callers stop parsing the stage list.
- **Dependable processing** — AI-queue job deadline + watchdog (a wedged job
  no longer holds the line; it is marked failed with a reason), one automatic
  retry of failed stages, upload processing resumed after a restart, and the
  asset panel names failed analysis stages instead of "Click to add".
- **Claude ↔ editor** — the stdio MCP process (Claude Desktop bundle) now
  relays its broadcasts to the running engine, so Desktop edits show up live
  instead of on reload; the Connect dialog no longer hands out a relative
  `/mcp` URL when reached via a proxy hostname.
- **One-click thumbnail** — `services/best-frame.ts` scores the cut's sampled
  frame embeddings for an expressive, camera-facing subject (hook-aware) and
  the rail's Thumbnail button composes + saves on that frame; the studio
  stays for tweaking.

**Large uploads (2026-09-12, follow-up).** A 10 GB day of footage broke before
the cut: uploads were buffered whole in memory (multipart), transcription
decoded through a 64 MB stdout buffer (a ~17-minute cap that silently
turned the longest clips into b-roll), every clip re-encoded a full-res
mezzanine at ingest, and the AI queue finished every stage of clip 1 before
touching clip 40. Now: `PUT /assets/stream` pipes to disk (the web client
uploads one streamed file per request); audio decodes to a temp file with
no cap; `ai/speech-regions.ts` runs silencedetect first and only the speech
regions reach Whisper (times mapped back); the queue runs every clip's
speech pass before any picture pass; scene detection scores a 320px copy;
mezzanines build at export for placed clips only; Make vlog waits for
speech, not for frame tagging.

**Story judge + music (2026-09-12, follow-up).** `ai/story-judge.ts` hands
the talking beats (text, speaker, source, order) to the configured chat
model and takes back hook / payoff / body order as candidate ids; the
planner still owns budget, boundaries and fill, and degrades to its
heuristics with no model. `ai/music.ts` reads tempo off the cut (median
beat length → BPM) and mood off the words, lays a library track whose
measured BPM fits, else attaches Freesound suggestions, else the search
brief. Both ride the vlog report and the `makeVlog` tool.

**Beats on the timeline (2026-09-12, follow-up).** A build now leaves a
marker at every beat's final start (`beat_1..N`: "HOOK · …", "BEAT 3 · …",
"B-ROLL · …", "PAYOFF · …"), replaced on re-run. The editor wears the role
as a badge on the clip, draws utterance boundaries as ticks on video clips,
snaps trims/drags to those boundaries and to markers when "Snap to beats &
speech" is on, and a click on a marker pin parks the playhead there so S
splits on the beat. Agents get the same structure through `markers` and a
note in the overview.

**Phone-first (2026-09-12, follow-up).** Most footage lives on the phone
and the laptop was a detour. Now: an installable web app with an Android
share target ("Share to Lyra" from Photos lands clips on `/quick`, via a
tiny service worker that only parks shared files), a Quick Cut screen
(pick or receive clips → resumable upload with per-file progress → 30/60 →
Make vlog → report → Export → the phone's share sheet with the MP4), and
resumable chunked uploads (`POST/PUT/GET /uploads`, offset-checked, the
part file is moved into place on complete; abandoned parts swept at boot).
Pair with the hosted deployment (DEPLOY.md) and no laptop is involved.

**Loop iteration 1–2 (2026-09-12).** Make vlog reads the project's persona
(`ai/house-style.ts`: length from the platform matching the canvas, tone to
the story judge, meme intensity → sound level; explicit request values win).
Quick Cut gained "Edit by text": tap-to-strike words with gaps closed,
one-tap Clean up for fillers and silences, and a caption-style strip with a
live sample — sharing the desktop Transcript panel's cut/ripple math through
`apps/web/lib/transcript-edit.ts`.

**Loop iteration 3.** CI on every push/PR (`.github/workflows/ci.yml`).
Sound design's level now governs density (min gap, one caption click per
2.5s, per-minute cap; climax and freeze never dropped). New `broll` stage
overlays the OTHER footage over talking body beats, matched to the words
(`ai/broll-overlay.ts`): one per beat, clear of the beat's edges, ≤30% of
the picture, muted, on its own track.

**Loop iteration 4.** The web app confirms cloud mode from the engine's
`/health` at runtime (a mismatched build flag no longer breaks Connect
Claude or the login gate). Caption emphasis is loudness-aware: the engine
flags the word the speaker actually stressed (`CaptionWord.emphasis`, from
cue-points' vocal-stress ranking) and the renderer uses the flags when
present, falling back to the text rule for chunks with no stressed word and
for every caption built before the field existed.

**Loop iteration 5.** A final check stage (`ai/draft-check.ts`) runs after
the duration trim and before the beat markers. It repairs what is arithmetic
(a leading gap, holes between clips with everything after them pulled in
step, one-frame slivers, captions and overlays that outlive the picture,
captions overlapping on a track) and reports what is a judgement call
(missing or unprocessed footage, a mix stacked loud over dialogue, a cut
with no sound) as `summary.warnings`, separate from `summary.problems`. The
Make vlog report shows the warnings under "Heads up" and a one-line
"Auto-fixed" note.

**Loop iteration 6.** Subject-aware framing at placement (`ai/framing.ts`).
A clip whose aspect differs from the canvas by more than 2% (a landscape
phone clip on a vertical vlog) no longer gets a centre crop: right after
the place stage, the same subject-following pan math the export matrix
uses (`collectReframeOps`) writes a cover scale plus x/y keyframes that keep
the person in frame. Clips that already match the canvas cost nothing. Runs
before punch-ins, which read the cover scale as their loose rest value and
leave the pan keyframes alone. Off with `framing:false`.

**Loop iteration 7.** Post-render inspection (`render/inspect.ts`). After
the master bus, the finished MP4 is probed and measured in parallel
(duration, size, integrated loudness, true peak, black stretches, silent
stretches), judged against what the composition was meant to produce, and
the report is stored on the export row, returned by the job endpoint,
broadcast with the done event, and shown under the download button in the
Export dialog and on Quick Cut. Bounded by a timeout and never fails an
export. Findings: DURATION_MISMATCH, SIZE_MISMATCH, NO_AUDIO (errors);
BLACK_FRAMES, SILENT_STRETCH, TOO_QUIET, TOO_LOUD, PEAK_HOT (warnings).

**Loop iteration 8.** Quick Cut on the phone: a real composited still of
the cut (the engine's frame endpoint at the first caption's midpoint) sits
above the caption-style strip, so tapping a style shows it on the footage;
edits and style taps debounce into one refresh and the previous frame stays
up while the next loads. Analysis and export progress now arrive over the
engine WebSocket, with the polls kept only as a slow fallback, and the
export's inspection report rides the done event.

**Loop iteration 9.** Learn a persona's house style from finished vlogs
(`ai/style-learn.ts`, pure; `personas/learn.ts` samples the projects with a
done export, else the recent ones with picture). It proposes the caption
template (nearest built-in by style distance, else the modal inline style),
a length per canvas aspect (median, to 5s), meme intensity from SFX density,
the SFX palette actually used, plus b-roll share, bed volume and median beat
length as evidence. `POST /personas/:id/learn` and the `learnPersonaStyle`
MCP tool preview or apply it; the persona dialog has "Learn from my
exports", which fills the form and shows the evidence before you save.

**Loop iteration 10.** Learn from the raw footage and the posted video
(`ai/edit-alignment.ts`). When a project holds raw clips and the finished
video the creator posted as its reference, both transcribed, the posted
transcript is aligned back onto the raw utterances by token overlap: which
lines survived, in what order, how much was cut, the opener and the closer.
`editNotesFrom` turns one or more alignments into a short brief ("keeps
about 18% of the talking, in 4 to 7 second beats, mostly in shot order;
past openers …"), stored on the persona as `editNotes` and fed to the story
judge as house style. Persona learning fills it from any sampled project
with a posted reference; `GET /projects/:id/edit-alignment` exposes the raw
alignment.

**Loop iteration 11.** Moves from a reference edit (`ai/reference-moves.ts`).
A reference's analysis (scene cuts, per-shot CLIP frames, beats, motion) plus
one cheap ffmpeg freeze-frame pass become a moves profile: jump cuts and
their cadence (adjacent shots with near-identical framing), the share of
cuts landing on the beat, freeze frames, camera energy, and the punch-in
settings that match. The reference style report gains a Moves block, the
Reference panel lists the moves, `GET /projects/:id/reference-moves` and the
`referenceMoves` MCP tool expose the profile, and the vlog builder's
punch-ins stage takes its cadence, intensity and cap from the reference
when one is present (`referenceMoves:false` turns it off).

**Loop iteration 12.** Freeze frame at the climax (`ai/freeze-move.ts`).
When the reference's moves profile says it used freeze frames, a `freeze`
stage runs after punch-ins and before sound design: the climax (the loudest
stressed word in the last third) is located on the main track, nudged clear
of the clip's edges and of the cast intro's cues, and the existing
freeze-scratch move places the held frame on a `t_moves` overlay track with
the record scratch. Sound design pins its bright ding to the same instant.

**Loop iteration 13.** End-to-end smoke test, in-process
(`apps/engine/src/__tests__/e2e-vlog.test.ts`, `npm run e2e`). Four
ffmpeg-generated clips (three landscape, one vertical, each with a tone) go
through the real ingest, the real processing and analysis queues with the
AI models offline, the real vlog build with every stage on, and the final
check; assertions cover ready assets, a complete cut that fills the target,
framing and check applied, no folded-op failures, and no gaps repaired
after the fact. `LYRA_E2E_EXPORT=1` adds a real export plus inspection.
Writing it surfaced a planner gap, now fixed: footage with no speech at all
(scenic clips, or every transcription failed) was capped at the b-roll
fraction meant for mixed footage and came out at a quarter of the ask. The
planner now recognises a montage and fills the target from silent footage
spread across every clip.

Still open: a run on real talking footage with models present (the smoke
test covers everything but the speech path).

**Tabled for a later version: native Android shell.** Quick Cut uploads the
whole clip and the engine does the work; a browser cannot read a 10 GB file
in place. The path that removes most of the upload is a Capacitor wrapper
around the existing web app plus one Kotlin plugin: MediaExtractor +
MediaCodec decode the audio track on the phone for the same silence-first
triage the engine runs, MediaMuxer copies the kept spans between keyframes
with no re-encode, and only those spans go through the resumable upload,
tagged with the source clip and offset. About 15% of a talking day's
footage is speech, so a 10 GB shoot becomes roughly 1.5 GB of uploads. A
few focused days, and it needs a real Android device in the loop from day
one. Decided 2026-09-12 to wait until the upload is the bottleneck.

## In progress
- **Hosting H2–H4** — per-user AI keys + MCP tokens; login/signup web UI + cloud
  gating; Docker cloud compose + Caddy + DEPLOY.md; deploy to GCP VM alongside
  Hermes/OpenClaw. (HOSTING-SPEC.md)

## Palmier round 2 (2026-08-16) — what their repo had that the plan missed
PALMIER-PLAN.md covered their product ideas (generative timeline, provenance,
NLE export — all shipped). Reading the repo itself surfaced four more, now on
`main`:
- **Model choice** — they bundle `siglip2` and `beat_this`. We were on
  CLIP ViT-B/32 (2021) and hand-rolled spectral flux. Both swapped, both
  pluggable, both with the old path as fallback. Embeddings are now stamped
  with their producing model and re-index automatically on a model change.
- **Agent skills** (`Agent/Skills/`) — 10 skills behind `listSkills`/`loadSkill`.
  MCP-SPEC went skill-free at ~30 tools; we register 96 now.
- **Agent packaging** (`mcpb/`) — `npm run mcp:bundle` → one-click Claude
  Desktop install; docs/CONNECT-AGENTS.md for every client/transport.
- **Open-core split** — their free-editor/paid-generation line, made explicit
  and enforced in one place (`gen/entitlements.ts`).

Deliberately skipped: their `Generation/{Catalog,Preprocessing}` decomposition
(declarative model registry + reference-frame preprocessing). Still the next
obvious win for generation quality if it comes up.

## STATUS 2026-07-06: full roadmap shipped (57 commits, verify 7/7, isolation 31/31)
All of hosting (H1–H4, deployable), Moda (Brand Kit + M2 layout DSL + agent
router), the deferred checks (diarization + recorder, both verified with real
media), and Palmier (generative timeline + NLE export) are on `main`. Next work
is polish / new asks, not this list. To deploy: see DEPLOY.md (one manual step: DNS).

## Build order (autonomous — user said keep building, don't wait for setup)
Standing instruction: build continuously through this order. Only flag the user
for the DNS/domain step of H4 (non-blocking) or a genuine decision. Verify each
with real tests/screenshots; commit + push per wave.

1. **Hosting H2–H4** (in progress) — per-user keys/MCP tokens; auth web UI +
   cloud gating; Docker + Caddy + DEPLOY.md + 2-user isolation dry-run.
2. **Moda-inspired (do BEFORE Palmier — user's call):**
   - **Brand Kit (HIGH value — got2eat)** — upgrade personas into real brand kits:
     ingest logo, exact brand colors, fonts, voice from a URL / Instagram / brand
     book (Brand-Kit-Agent style), auto-apply across every clip, caption,
     thumbnail, generated asset. `brandKit` field on personas + ingestion tool.
     Makes farm output genuinely on-brand, not just "styled." No external setup needed.
   - **Multi-agent split** — formalize specialized agents (edit/design, research
     that fetches+stores external content per-user, brand) vs one generalist chat
     agent. Lyra already has the shape (farm, trend scout); make it explicit.
   - **Layout DSL** — higher-level layout vocabulary ("lower-third",
     "safe-zone-centered", "grid-2x2") vs raw x/y, à la Flexbox-for-LLMs.
   - **Context management** — Moda summarizes big projects, pulls detail on demand.
     Lyra's `context` tool already does this — validated, revisit only if projects
     grow huge.
   Ref: langchain.com/blog/how-moda-builds-production-grade-ai-design-agents-with-deep-agents
3. **Deferred verification** — real 2-voice diarization end-to-end; live recorder
   mic path (both verified structurally, not with live hardware yet).
4. **Generative timeline (Palmier-inspired)** — waves 19–22 (PALMIER-PLAN.md):
   generate image/video/audio AS timeline clips (BYOK providers); first/last-frame
   + reference-image control; provenance + regenerate/variations/edit-prompt-rerun;
   NLE export (Premiere/DaVinci XML + EDL); generation-first media panel.

## Parked — revisit after real-usage feedback (planned, not built)
Full plan: `~/.claude/plans/https-app-usevyra-com-look-at-the-synchronous-dove.md`
- **Doctrine-driven orchestrator agent** — replace per-message mode routing with
  ONE orchestrator that follows an editable runtime playbook (`lyra/AGENT-DOCTRINE.md`):
  brand is ambient (set once), research fires only when footage is missing, design
  is the main loop — Moda's model. Orchestrator = Fable-5-style director; phases,
  not separate LLM sub-agents. Keep the manual mode selector as an override.
- **On-open / post-upload "analyze + brief"** — after auto-analysis, the agent
  posts a short brief (what it found, brand set?, 2-3 suggested next actions as
  clickable chips). Never auto-edits. `chat/brief.ts` + WS "analysis done" trigger.
- Answer to "sequential vs concurrent": orchestrated with dependency order
  (brand prereq → research-if-needed → design loop), agent decides ordering
  dynamically — not a fixed pipeline, not independent parallel agents.

## Deferred to future paid/public version
Billing, credits/metering, tiers, org/team sharing, resource quotas, email
verification/reset. (Building the private friends version first; HOSTING-SPEC
non-goals.)

## Design polish backlog
- v2.2 (optional): stronger inspector card depth, sweep ~20 lower-traffic drawers
  (export/record/article/scopes/wizard) to the soft-pill active style, decide on
  monitor corner-ticks (taste call).
