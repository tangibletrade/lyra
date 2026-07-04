# Waves 12–14 — Pro editing features

Execution order (file-contention aware): Wave 12 (T ∥ B) → Wave 13 (R ∥ V) →
Wave 14 (D ∥ S). All agents: tsc+build green, runtime-verify on unique ports,
no installs unless stated, no commits, kill processes, clean test data. Tokens/
styling MUST follow DESIGN-SPEC.md (phosphor accent, Plex faces, --ai violet
reserved for AI).

## 12T — Text-based editing + one-click silence/filler cut

Descript-style: edit video by editing the transcript.
- **TranscriptPanel v2** (web): word-level view of placed video/audio items
  (existing transcript_words mapping). Interactions: click word = seek; select
  word range = highlight the corresponding timeline span; press Delete (or
  "Cut" button) = `removeRanges` on that item (timeline-second ranges from word
  times, ±40ms padding, merge adjacent) with optional "close gap" (batch
  moveItem of downstream items — reuse ripple logic). Deleted text shows as
  strikethrough (recoverable via undo/checkpoints). Multi-item transcripts
  listed per clip with headers.
- **Filler sweep UI**: "Clean up speech" button → calls detectFillers pipeline
  (engine already has it via MCP; expose a REST endpoint if MCP-only) → modal
  preview listing each filler/silence with checkbox + play-in-context, "Remove
  N selected" applies one batched removeRanges + optional close-gaps. Show
  saved-duration summary ("−14.2s").
- Engine: REST `POST /:id/detect-fillers` + `POST /:id/text-cut` if needed
  (reuse services; keep MCP intact).
- Verify: SAPI speech clip end-to-end — delete 2 words via API path, doc has
  split items, durations correct; filler modal flow with a fabricated
  filler-rich transcript (unit-level ok).

## 12B — Beat-synced editing

- **Engine `ai/beats.ts`**: onset/beat detection in pure Node from ffmpeg PCM
  (mono 22.05k f32): spectral-flux onset envelope (frame 1024/hop 512, Hann,
  magnitude flux), adaptive-threshold peak-pick → onsets; tempo via
  autocorrelation of the envelope (60–200 BPM range) → beat grid snapped to
  strongest onsets. Store `meta.beats: {bpm, offset, beats: number[], onsets:
  number[]}` on audio/music assets during analysis (and backfill on demand via
  REST `POST /:id/assets/:aid/analyze-beats`).
- **Web**: beat ticks rendered on audio clips (subtle) + timeline snap targets
  (playhead/drag snapping includes beat times of audio items when "Snap to
  beats" toggle on — toolbar magnet-with-note icon).
- **MCP `cutToBeats` tool** (new module `mcp/tools-beats.ts`, optional-loader
  pattern): args {audioItemId, videoAssetIds?, everyNBeats?, trimStrategy}
  → builds a montage: splits/places video segments so cuts land on the beat
  grid across the audio item's span (reuse addMedia/splitItem ops in a batch).
  Also `analyzeBeats` tool.
- Verify: generate a click-track wav (ffmpeg sine bursts at 120 BPM) → detector
  reports 120±2 BPM and beats within ±30ms of truth; cutToBeats on 2 testsrc
  videos → cut times align to grid (assert from doc); snap toggle works (code
  verify).

## 13R — Auto-reframe (16:9 → vertical with subject tracking)

- **Engine `ai/reframe.ts`**: subject tracking per scene: sample frames at 3fps
  (proxy, 480w). Detector: transformers.js object detection
  (`Xenova/detr-resnet-50` or yolos-tiny — pick what loads; person class
  prioritized, else largest salient box; fall back to CLIP-saliency center if
  detector unavailable). Smooth centers (EMA + shot-change resets at
  sceneCuts), clamp pan speed. Output: keyframe list for transform.x so the
  chosen crop follows the subject on the target canvas.
- **Op/flow**: `POST /:id/reframe` {targetWidth, targetHeight, itemIds?} →
  for each video item: compute scale to cover target, write transform +
  keyframes (writeKeyframes merge) — non-destructive (checkpoint first, named
  "Before auto-reframe"). MCP `autoReframe` tool (module `tools-reframe.ts`).
- **Web**: in the Resize/canvas popover: "Auto-reframe content" checkbox when
  switching aspect; progress toast; also an Inspector action on video items.
- Verify: build a 16:9 test video with a moving bright subject (ffmpeg drawbox
  animated x) → reframe to 1080x1920 → keyframes exist, x follows the subject
  direction (assert monotonic trend), captureFrame at 2 times shows subject
  roughly centered (READ the PNGs).

## 13V — Review links (Frame.io-style)

- **Engine**: `shares` table (token `rev_<nanoid>`, project_id, created_at,
  expires_at?, allow_comments 1); `comments` table (id, project_id, share_token,
  author_name, t_seconds, body, created_at, resolved). Routes under
  `/api/review/:token` (GET meta+comments, POST comment {author, t, body}) —
  NO auth (token IS the secret), rate-limit comments (naive per-IP counter).
  Share management: `POST /:id/shares`, list, revoke. The review player needs
  a rendered file: reuse latest export if fresh (same version) else trigger
  export on share creation; share row stores exportJobId; GET returns status
  until ready.
- **Web**: `/review/[token]` public page (no editor chrome; DESIGN-SPEC
  identity, light-friendly is optional — keep dark): video player (plain
  <video> on the rendered MP4), timestamped comment rail (click timestamp =
  seek; add comment at current time with name remembered in localStorage),
  resolved toggle. Editor side: TopBar Share button → dialog (create link,
  copy URL, list/revoke, comment count); comments also visible in-editor in a
  drawer with jump-to-time (and shown as small markers on the timeline ruler).
- Verify: create share → poll ready → GET review page 200; POST comment →
  appears in editor drawer + ruler marker (WS or poll); revoke → 404; rate
  limit fires.

## 14D — Speaker diarization + per-speaker captions

- **Engine `ai/diarize.ts`**: per-utterance speaker embeddings via an ONNX
  speaker-verification model through transformers.js/onnxruntime —
  try `Xenova/wavlm-base-plus-sv` (WavLMForXVector) on 16k mono utterance
  windows; agglomerative clustering (cosine, threshold ~0.45, min cluster 1)
  → labels SPEAKER_1..N; write `speaker` onto transcript utterances + words.
  Runs after transcription in the AI queue (skip if 1 utterance). Graceful
  skip if model load fails.
- **Captions**: addCaptions gains `perSpeakerStyles?: Record<"SPEAKER_1"...,
  styleTemplateNameOrInline>` (MCP + REST); CaptionItems get the per-speaker
  style; UI caption editor shows speaker chips with style pickers when
  diarization present. Transcript panel colors utterances per speaker + rename
  speakers (stored in asset meta.speakerNames).
- Verify: synthesize 2-voice test audio (two SAPI voices alternating) →
  ≥2 clusters with correct alternation ≥80%; addCaptions with two styles →
  caption items carry different styles (assert doc); UI compiles.

## 14S — Color scopes (instrument-grade)

- **Web only** (`components/scopes/`): a Scopes drawer/panel toggle in
  PreviewPanel: Histogram (RGB overlaid), RGB Parade, Vectorscope (UV plot
  with skin-tone line + graticule). Source: draw the current preview frame to
  an offscreen canvas (the Player renders video/canvas elements — locate the
  video el(s); when unavailable e.g. multiple layers, render via
  captureFrame REST at playhead as fallback with a Refresh button; prefer live
  sampling at ~5fps while playing, throttled, requestVideoFrameCallback where
  possible). Downsample to ≤256x144 before math; draw scopes on 2D canvas at
  devicePixelRatio; phosphor-green traces per DESIGN-SPEC (this is the
  identity's home turf — make it beautiful: faint graticule hairlines, glow-
  free, mono labels).
- Perf guard: all math in a Web Worker (no deps — hand-rolled), pause when
  drawer closed.
- Verify: unit-test the math (histogram of a known 4-pixel image; vectorscope
  UV of pure red); page builds/loads; describe visual from a captured still if
  feasible.
