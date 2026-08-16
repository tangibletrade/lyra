# Lyra Local AI Pipeline Spec (Wave 3 — speech; Wave 3b — understanding)

All local/free via `@huggingface/transformers` (transformers.js, ONNX runtime,
CPU). Models cached under `data/models/` (set `env.cacheDir`). Everything runs
in the engine as background jobs on the existing asset-processing queue; results
saved into asset meta and broadcast via `asset:update`.

### Priming the model cache

Run `npm run models:fetch` before first use. transformers.js downloads models
lazily with no resume and no retry, so on a network that resets huggingface.co
handshakes (or where Windows' schannel can't reach the cert-revocation server
for `us.aws.cdn.hf.co`) a download dies mid-file, the partial is deleted, and
every job re-downloads from zero — transcription appears to hang for minutes and
then fails. `scripts/fetch-models.ps1` pulls the same files with
`curl -C - --retry --ssl-no-revoke` into the exact FileCache layout the engine
reads. Once primed, set `LYRA_MODELS_OFFLINE=1` so a missing model fails fast
instead of stalling on the network.

## Wave 3 — Speech

1. **Transcription** (on upload of video-with-audio / audio):
   - Model: `onnx-community/whisper-base` (`pipeline("automatic-speech-recognition")`),
     quantized (q8). Extract 16kHz mono PCM f32 via ffmpeg → Float32Array.
   - `return_timestamps: "word"`, `chunk_length_s: 30`, `stride_length_s: 5`.
   - Store on asset meta: `transcript: {text, utterances: [{start, end, text,
     words: [{text, start, end}]}]}` (group words into utterances by punctuation
     or >0.8s gaps). Broadcast asset:update.
   - Language: auto; keep `language` in meta.
2. **`addCaptions` MCP tool + REST upgrade**: when utterances omitted, read
   transcripts of video items on the timeline, offset word times by
   (item.start - trimStart), split into CaptionItems per utterance, cap 5 words
   per caption chunk, place on an overlay track. Caption styles: 4 built-in
   templates (clean-bottom, karaoke-highlight, bold-center-word, subtle-lower).
   `listCaptionTemplates` returns them.
3. **Transcript in `context`**: `include: "transcript"` → utterance text+timing
   mapped to timeline time for each video/audio item; `transcript_words` with
   time range → word timings (for caption edits).
4. **Filler/dead-air helpers** (ops usable by agent): `detectFillers(projectId)`
   → list of {itemId, word, start, end} for um/uh/like/you-know + silences >1.5s;
   agent can then `splitItem`+`deleteItems` around them. (A convenience
   `removeRanges({itemId, ranges})` op in @lyra/timeline would help — add it.)

## Wave 3b — Understanding

1. **Scene detection**: ffmpeg `select='gt(scene,0.3)',showinfo` pass on proxy →
   scene cut timestamps → `meta.sceneCuts: number[]`.
2. **Frame tagging + visual search**: extract 1 frame per scene (max 20/asset,
   320px). Model: `Xenova/clip-vit-base-patch32`. Compute image embeddings per
   frame; store `meta.clipFrames: [{t, embedding: number[512]}]` (JSON, it's
   personal-scale). Zero-shot tags: compare against a ~120-label vocabulary
   (people/actions/settings/objects/shots e.g. "close-up", "screen recording",
   "outdoors", "hands typing") → top tags >0.22 sim → `meta.tags: string[]`
   (cap ~18, Vyra-style).
3. **Semantic search** (`searchProjectAssets` / `searchUserLibrary` upgrade):
   embed query with CLIP text encoder; cosine vs all clipFrames → return
   `{assetId, timestamp, score, thumb}` ranked; also match transcript text via
   MiniLM (`Xenova/all-MiniLM-L6-v2`) embeddings of utterances
   (`meta.textEmbeddings`). Merge both result lists.
4. **Reference video** (parity feature): project setting `referenceAssetId`;
   analysis = scene-cut rhythm (avg shot length), tags summary; expose via
   `viewReferenceVideo` MCP tool as a text report agents use for style guidance.

## Performance guardrails

- Lazy-load each pipeline on first use; keep singletons. Queue concurrency 1 for
  AI jobs (CPU-bound), separate from ffmpeg queue. Whisper-base ~150MB download
  on first run — log progress. If a model fails to load (offline), mark analysis
  "skipped", never block core upload flow.
