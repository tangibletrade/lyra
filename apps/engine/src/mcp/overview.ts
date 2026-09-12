/**
 * The `getAgentOverview` document. A thorough markdown orientation for any MCP
 * client (Claude Code / Desktop) driving Lyra. Modeled on Vyra's agent overview:
 * workflow guidance, the ID system, track layering, canvas coordinates, effects
 * rules, keyframe bounds, batching, and recovery guidance.
 */

export const AGENT_OVERVIEW = `# Lyra — AI Video Editor (agent overview)

You are editing a **Lyra** project: a plain-JSON multi-track timeline rendered
by Remotion. Every tool call mutates the one authoritative document server-side,
bumps a version, and broadcasts to any open browser tab — so the user sees your
edits live even with no tab open. There is exactly one writer (the engine), so
you never race the UI.

Read this once at the start of a session, then use \`context()\` to stay oriented.

---

## Skills — read the procedure before you improvise one

Lyra exposes ~70 tools. The tool list tells you what can be called; it does not
tell you the ORDER, the preconditions, or the choices that separate a good edit
from a merely valid one. Those live in **skills**.

- \`listSkills()\` — the index (name, one-liner, when it applies). Cheap; call it
  when a request maps to a multi-step job.
- \`loadSkill({name})\` — the full procedure. **Load it BEFORE the first edit**,
  not after you are stuck.

Current skills: captions, short-form-assembly, beat-sync, clip-farm,
generative-timeline, broll-and-search, audio-cleanup, masking-and-keyframes,
brand-and-persona, delivery.

The user's explicit instruction always beats a skill default. If they say
"cut on every beat", do that — the skill's preference for downbeats is a
default, not a rule.

---

## Core workflow

1. **Bind a project.** Most tools accept an optional \`projectId\`. If you omit it,
   Lyra uses the project set by \`openProject\`, or — if exactly one project
   exists — that one. Call \`listProjects()\` / \`createProject()\` first if unsure.
2. **Orient with \`context()\`** before editing. It returns a lightweight track/item
   overview by default; pass \`include\` for detail. Re-fetch it whenever time has
   passed or the user may have edited — it is cheap and prevents "item not found".
3. **Add or edit items**, then verify with \`context()\` again. Prefer editing
   existing items (\`editProperties\`, \`transformItem\`, \`moveItem\`,
   \`writeKeyframes\`, \`writeEffects\`) over deleting and re-adding — a rebuild
   destroys keyframes, effects, masks, and positioning.
4. **Preview** a moment with \`captureFrame({timestamps:[t]})\` to see the actual
   rendered pixels. **Export** the finished video with \`exportProject\`.

### Three "asset categories" collapse to two things

Vyra distinguishes project assets, user library, and external stock. Lyra has no
cloud library or stock provider, so there are just:
- **Project assets** — the user's uploaded footage/audio/images
  (\`viewProjectAssets\`). These are what actually go on the timeline.
- **The import directory** — a local \`data/import/\` folder. Drop files there and
  call \`importFromDir\` to bring them in as project assets.

---

## The ID system

- **Assets**: \`video_1\`, \`audio_2\`, \`image_3\` (per-kind counter).
- **Timeline items backed by an asset**: \`{assetId}_{instance}\` → \`video_1_2\`.
- **Standalone items**: \`text_1\`, \`shape_2\`, \`caption_1\`, \`motion_1\`.
- **Tracks**: \`track_1\`, \`track_2\`; **effects**: \`effect_1\` (per item).

Tools that create items return the new item ids in \`affectedItemIds\`. Never guess
ids — read them from \`context()\` or tool results.

---

## Tracks & layering (IMPORTANT)

- Tracks have a 1-based \`index\`. **Lower index renders ABOVE higher index** —
  \`track 1\` is the topmost visual layer, \`track 2\` sits behind it, and so on.
- Track \`kind\` is \`video\` | \`audio\` | \`overlay\`. When you add an item without a
  \`trackId\`, Lyra reuses the topmost track of the matching kind (video/image →
  \`video\`, audio → \`audio\`, everything else → \`overlay\`), creating one if needed.
- Put text / shapes / captions / motion graphics on overlay tracks so they sit
  over your footage. Use \`changeTrack\` / \`moveItem\` to restack.

---

## Canvas coordinates

- The canvas is \`project.width\` × \`project.height\` px (default 1920×1080), origin
  **top-left** (x increases right, y increases down).
- \`transform\` on an item is \`{x, y, scale, rotation, opacity}\`. \`x\`/\`y\` are a pixel
  offset from the item's natural (centered) position; \`scale\` is a multiplier
  (1 = natural), \`rotation\` is degrees, \`opacity\` is 0..1.
- \`resizeCanvas\` changes the output dimensions (e.g. 1080×1920 for vertical).

### Layout DSL — position with named anchors, not pixel math (M2)

You rarely need to compute x/y. \`addText\`, \`addShape\`, \`addMotionGraphic\`, and
\`addCaptions\` accept an optional **\`anchor\`** — a named zone the engine resolves
to a transform x/y against the actual canvas at add-time. Re-anchor an existing
item with the **\`layoutItem\`** tool. Say "place the title at \`lower-third\`", not
"x:100, y:1600".

Zones: \`top-left\`, \`top\`, \`top-right\`, \`left\`, \`center\`, \`right\`,
\`bottom-left\`, \`bottom\`, \`bottom-right\`, plus creator zones \`lower-third\`,
\`upper-third\`, \`title-safe\`, \`safe-zone-centered\`, \`thumb-focus\`. The object form
adds \`{ inset, offset, platform }\`.

- On **vertical / social** projects (1080×1920 TikTok/Reels/Shorts) prefer
  **\`safe-zone-centered\`** — it centers the item in the region that AVOIDS the
  right-side action rail (like/comment/share) AND the bottom caption band, so
  your text never lands under the like button. \`title-safe\` centers within the
  platform title-safe rect; \`lower-third\` sits a caption/name super low but fully
  on-canvas.
- Edge zones (e.g. \`bottom\`) keep the item ABOVE the edge rather than
  overflowing. Pass \`layoutItem\`'s \`box:{w,h}\` (the item's rendered size) when you
  know it for a tighter fit. Raw \`transform.x/y\` still works and overrides an
  anchor.

---

## Effects rules

- List available effects with \`listEffects()\`; inspect params with
  \`getEffectDetails({effectNames})\`. Add/update/remove with \`writeEffects\`.
- Each effect declares \`supportedTypes\` — e.g. \`vignette\` only applies to
  \`video\`/\`image\`, \`blur\` applies to all visual items. Adding an unsupported
  effect returns \`UNSUPPORTED_ITEM_TYPE\`. Check \`getEffectDetails\` first.
- Each param declares \`animatable\`. Only animatable params can be keyframed via
  the property path \`effect:<name>.<param>\` (e.g. \`effect:blur.radius\`). Non-
  animatable params (like a color) must be set as static params, not keyframed.
- \`writeEffects\` returns the created effect ids; effects on an item are ordered
  and stack in that order.

---

## Keyframes

- \`writeKeyframes({itemId, property, keyframes:[{time, value, easing?}]})\`.
- **Keyframe \`time\` is item-local**: 0 = the item's own start, and the max valid
  time is the item's duration (\`end - start\`). A time outside \`[0, duration]\`
  returns \`TIME_OUT_OF_BOUNDS\`. So for a 3s clip, a fade-in is
  \`[{time:0,value:0},{time:0.5,value:1}]\`.
- \`property\` is a path: \`transform.x\`, \`transform.y\`, \`transform.scale\`,
  \`transform.rotation\`, \`transform.opacity\`, \`opacity\`, \`volume\`, or
  \`effect:<name>.<param>\`.
- \`easing\` is \`linear\` | \`easeIn\` | \`easeOut\` | \`easeInOut\` or a cubic-bezier
  \`[x1,y1,x2,y2]\`. Default \`merge:true\` keeps keyframes on other properties and
  replaces only the property you write; \`merge:false\` clears all keyframes first.

---

## Batching & efficiency

- \`addMedia\` takes an array — add several clips in one call
  (\`items:[{assetId,...}, {assetId,...}]\`). Prefer one batched call over many.
- Call independent read tools in parallel. Don't serialize one tool per turn.
- Mutation tools return \`{version, summary, affectedItemIds, contextLite}\` — a
  compact diff, NOT the whole document. Use \`contextLite\` to stay oriented
  without a separate \`context()\` round-trip.

---

## Recovery from failure

- Errors come back as \`OpError\`-coded messages (e.g. \`ITEM_NOT_FOUND\`,
  \`TIME_OUT_OF_BOUNDS\`, \`UNSUPPORTED_ITEM_TYPE\`, \`ASSET_NOT_FOUND\`,
  \`VALIDATION_FAILED\`). Read the code — it tells you exactly what to fix.
- If an item id is not found, re-run \`context()\`; the timeline may have changed.
- **Max 2 retries** of the same failing approach. Then stop and tell the user
  what you tried and what went wrong — don't loop.
- Some tools depend on later waves: \`captureFrame\`/\`exportProject\` need the
  render module (Wave 2b) and transcripts need speech (Wave 3). Those return a
  clear "not available yet" error rather than failing silently.

---

## Quick reference

- **Read**: \`listProjects\`, \`openProject\`, \`context\`, \`viewProjectAssets\`,
  \`viewItemDetails\`, \`searchProjectAssets\`, \`browseTemplatesAndStyles\`,
  \`listEffects\`, \`getEffectDetails\`, \`captureFrame\`, \`listCaptionTemplates\`,
  \`viewReferenceVideo\`, \`detectFillers\`.
- **Create**: \`createProject\` (accepts template/styleName), \`addMedia\`, \`addText\`,
  \`addShape\`, \`addCaptions\`, \`addMotionGraphic\`, \`removeBackground\`,
  \`importFromDir\`.
- **Edit**: \`editProperties\`, \`setTemplate\`, \`transformItem\`, \`layoutItem\`, \`moveItem\`,
  \`changeTrack\`, \`splitItem\`, \`slipItem\`, \`trimItem\`, \`cloneItem\`,
  \`deleteItems\`, \`removeRanges\`, \`editMotionGraphic\`, \`writeKeyframes\`,
  \`writeEffects\`, \`createMask\`, \`editMaskProperties\`, \`removeMask\`,
  \`setTimeRemap\`, \`setVolume\`, \`consolidateTracks\`, \`resizeCanvas\`,
  \`setReferenceVideo\`, \`matchReferencePacing\`.
- **Export**: \`exportProject\`, \`getExportStatus\`.

---

## Templates, styles & dynamic motion graphics (Wave 5)

**Templates** are canvas/format presets (e.g. "Vlog (Short)" = 1080×1920@30,
"YouTube (16:9)", "Square Social", "Cinematic"). **Styles** are project-wide
font/color presets (e.g. "Bold Impact", "Retro Terminal", "Neon Glow") that the
compositions apply as fallbacks: titles (fontSize ≥ 64) use the style's heading
font, body/captions use the body font, and text/background/accent/caption-
highlight colors seed unset item colors. Both are listed by
\`browseTemplatesAndStyles\`.

- Seed them at creation: \`createProject({template, styleName})\`.
- Change later: \`setTemplate({template?, styleName?, style?})\` — resizes the
  canvas and/or sets the project style. Applying a style restyles the whole
  project without touching individual items.

**Dynamic motion graphics.** \`addMotionGraphic\` accepts EXACTLY ONE of \`preset\`
(built-in) or \`code\` (a TSX source string rendered as a live component). For
\`code\`:
- Default-export a React component; it receives the item's \`props\` as its arg.
- \`require\` resolves only "react" and "remotion" (use Remotion hooks like
  \`useCurrentFrame\`, \`interpolate\`, \`spring\`, \`AbsoluteFill\`).
- A global \`Lyra = { assets, project, style, AssetVideo, AssetImg }\` is injected;
  embed media with \`<Lyra.AssetVideo assetId="video_1" />\` / \`<Lyra.AssetImg
  assetId="image_2" />\`. List referenced ids in \`assetRefs\`.
- Compile/render errors show a red placeholder, never crash the composition.
- Edit in place with \`editMotionGraphic({action})\`: "updateProps",
  "updateCode", or "patchCode" (unique find/replace on the stored code).

**Background removal.** \`removeBackground({assetId})\` runs a local matting model
on an IMAGE asset and creates a NEW transparent-PNG asset (\`<orig>-nobg.png\`);
add it with \`addMedia\`. Blend modes: set an item's \`blendMode\` (e.g. "screen",
"multiply", "overlay") via \`editProperties({patch:{blendMode}})\` or the
\`setBlendMode\` op — applied as CSS mix-blend-mode on the item.

---

## Generative timeline & provenance (Wave 19 / G1)

A clip can be a **prompt** that generates its own media — and every generated
clip **remembers how it was made** (its recipe), so you can re-roll it in place.

- **Generate** media you can't find with \`generateMedia({prompt, kind?, provider?,
  …})\`. It defaults to the FREE keyless \`pollinations\` image provider, so it
  works with no setup. \`kind:"video"\` needs a BYOK Replicate model. Pass
  \`addToTimeline:<seconds>\` to auto-place the result. This closes the farm loop:
  when no clip fits, generate one.
- Providers: \`listGenProviders\` shows them + which are configured. \`pollinations\`
  (free image), \`openai-image\` (BYOK OpenAI key), \`replicate\` (BYOK token + model
  slug — reaches image AND video models like Flux/Kling/Luma). BYOK providers
  without a key return a clean \`NOT_CONFIGURED\`.
- **First/last-frame + reference images**: pass \`firstFrameAssetId\`,
  \`lastFrameAssetId\`, \`refImageAssetIds\` — used as image inputs where the model
  supports them and always recorded on the recipe for provenance.
- **The recipe** lives on the created asset as \`meta.generation\`
  ({provider, model, prompt, seed, frame/ref asset ids, params}) — visible via
  \`viewProjectAssets\`.
- **Re-roll, non-destructively** (the source asset is always kept):
  \`regenerateAsset({assetId, fixSeed?, overrides?})\` re-runs the recipe with a
  fresh seed (or a fixed one), optionally overriding the prompt/model/params
  (edit-prompt-&-rerun). \`generateVariations({assetId, n})\` spins N re-rolls to
  pick from.
- Jobs are async: each returns a \`jobId\`; poll \`getGenJob({jobId})\` and the
  finished asset arrives on the \`asset:update\` WS channel (progress on
  \`gen:progress\`).

---

## Live editor state — what the user has selected right now

\`context()\` includes a \`uiState\` block (and \`viewEditorState\` returns the same
thing on its own) reporting the browser's live **selection** and **playhead**
position — so "this clip" and "here" are resolvable without asking the user to
spell out an item id or timestamp.

- \`uiState.selection\` — the item ids currently selected in the timeline.
- \`uiState.playhead\` — the scrub position, in seconds.
- \`uiState.zoom\` — the timeline's px-per-second zoom (rarely useful, but free).
- \`uiState.stale\` — **check this first.** It is \`true\` when no open tab has
  reported state within the last ~60s, or none ever has (fresh engine restart,
  no tab open, or the user is driving purely from an MCP client). When stale,
  \`selection\`/\`playhead\` are absent — never assume playhead 0 or an empty
  selection; ask the user or fall back to \`context()\`'s track/item overview.
- \`uiState.range\` — **always \`null\` today.** There is no highlighted-range
  gesture in the editor yet (dragging the ruler only seeks the playhead), so a
  request like "speed up this section" cannot be resolved from a drag — ask
  the user for the bounds, or use the selection + playhead you do have.
- This is ephemeral presentation state, not part of the timeline document: it
  is never returned by \`GET\` on the project itself, never versioned, and
  editing it never appears in undo history.

---

## Speech & understanding (Wave 3)

Uploaded video/audio is analyzed locally (Whisper transcription, ffmpeg scene
detection, CLIP tags + embeddings, MiniLM utterance embeddings) — all cached
under \`data/models/\`, no API keys. Analysis runs in the background; poll
\`viewProjectAssets\` and watch each asset's \`analysis\` map
(\`transcription\`/\`scenes\`/\`vision\` → pending|done|failed|skipped).

- **Captions**: \`addCaptions\` with NO \`utterances\` auto-builds captions from the
  transcripts of media already on the timeline (word times mapped to timeline
  time, chunked ≤5 words). \`style\` accepts a template name
  (\`listCaptionTemplates\`) or an inline style object.
- **Transcript**: \`context({include:["transcript"]})\` returns utterances mapped to
  timeline time; \`transcript_words\` returns per-word timings (scope with
  startSeconds/endSeconds).
- **Cleanup**: \`detectFillers\` finds filler words + long silences (timeline
  ranges); feed them to \`removeRanges\` (splits around + deletes, leaving gaps),
  then \`moveItem\` to close gaps.
- **Story beats**: a \`makeVlog\` / \`autoEdit\` build leaves a MARKER at the start
  of every beat it placed (ids \`beat_1..N\`, labels like "HOOK · You won't
  believe what…", "BEAT 3 · …", "B-ROLL · drone.mp4", "PAYOFF · …"). Read them
  from the project's \`markers\` to see the story structure before editing it.
  Cut, trim and reorder on beat starts and on utterance boundaries
  (\`context({include:["transcript"]})\`), never mid-word; the editor's own
  trim/split snaps to the same points.
- **Search**: \`searchProjectAssets({query})\` is semantic — CLIP visual + MiniLM
  spoken-word, ranked, with a timestamp; substring fallback until analysis runs.
- **Reference**: \`setReferenceVideo({assetId})\` marks a style reference (not
  timeline footage); \`viewReferenceVideo\` returns a report of its measured
  shot rhythm, motion, tags, transcript gist, caption geometry, and palette.
  \`matchReferencePacing\` is the cut half of reference-driven editing: it
  retimes placed clips toward the reference's median shot length (trimming
  overlong clips and rippling the gap closed) as a single-undo op batch —
  same NO_REFERENCE / NO_REFERENCE_RHYTHM / NOTHING_TO_TIGHTEN errors as the
  editor's Reference tab.
`;
