/**
 * The agent skill layer.
 *
 * Lyra exposes ~70 MCP tools. A flat list tells an agent what CAN be called but
 * not the order, the preconditions, or the choices that separate a competent
 * edit from a technically-valid one — so agents improvise, and the improvised
 * version is worse in the same predictable ways (captions before a transcript
 * exists, cuts on every beat, reframe before the timeline is assembled).
 *
 * A skill is a short procedure for one kind of job, loaded on demand:
 * `listSkills()` to see what exists, `loadSkill({name})` to pull the steps.
 * That keeps the always-on context to one index while the detail stays
 * available. Modeled on Palmier's Agent/Skills catalog and Vyra's loadSkill.
 *
 * Keeping these honest: every tool named in a skill body must actually be
 * registered. A skill that references a tool that does not exist is worse than
 * no skill, because the agent will try to call it.
 */

export interface Skill {
  /** Stable kebab-case id used by loadSkill. */
  name: string;
  /** One line, shown in listSkills — this is what routing decisions are made on. */
  description: string;
  /** Concrete triggers, so an agent can match a user request to this skill. */
  whenToUse: string;
  /** The procedure itself (markdown). */
  body: string;
}

export const SKILLS: readonly Skill[] = [
  {
    name: "captions",
    description:
      "Burned-in word-level captions from an asset's transcript, including style and filler-word cleanup.",
    whenToUse:
      "User asks for captions, subtitles, 'add text on screen for what I said', karaoke/word-pop text, or cleaning up ums and ahs.",
    body: `# Captions

## Preconditions
Captions come from the TRANSCRIPT, so the asset must have finished analysis.
Check \`viewProjectAssets\` → the asset's \`analysis.speech\` should be "done".
If it is "pending"/"queued", wait and re-check; if "failed" or "skipped", there
is no transcript and \`addCaptions\` needs explicit \`utterances\`.

## Steps
1. \`context({include:"transcript"})\` — read what was actually said, and which
   timeline item it belongs to. Do not caption from the user's paraphrase.
2. Pick a style with \`listCaptionTemplates()\`. Only hand-build a style if none
   of the templates is close; the templates are already legible at phone size.
3. \`addCaptions({trackId?, style?})\` with no \`utterances\` uses the stored
   transcript automatically. Pass \`utterances\` only to caption text that was
   never spoken (on-screen labels are \`addText\`, not captions).
4. Verify with \`captureFrame({timestamps:[t]})\` at a moment mid-sentence.

## Judgement
- Captions belong ABOVE the footage — track 1 is the top layer.
- One line of caption at a time on vertical formats. Long utterances that wrap
  to three lines cover the subject's face; split them.
- Filler cleanup is a separate pass: \`detectFillers\` finds the ranges,
  \`removeRanges\` cuts them. Do this BEFORE captions — removing ranges after
  captioning leaves captions pointing at deleted time.`,
  },
  {
    name: "short-form-assembly",
    description:
      "Cut a long source video into a vertical short: find the moment, trim, reframe, caption, deliver.",
    whenToUse:
      "User asks for a TikTok/Reel/Short, 'make a clip out of this', 'cut this down to 30 seconds', or a vertical version of existing footage.",
    body: `# Short-form assembly

## Order matters
Assemble → reframe → caption → deliver. Reframing before the cut wastes work on
footage you are about to discard, and captioning before the cut leaves orphaned
caption items.

## Steps
1. **Find the moment.** \`searchProjectAssets({query})\` searches transcript AND
   visuals semantically. For "where do I talk about X", search the phrasing a
   viewer would use, not keywords.
2. **Set the canvas** with \`resizeCanvas({width:1080, height:1920})\` BEFORE
   placing items — items placed at one aspect need re-transforming after a
   resize.
3. **Place and trim.** \`addMedia\` with \`trimStart\`/\`trimEnd\` to the chosen
   span. Prefer trimming one placed item over placing a pre-cut one.
4. **Reframe.** \`autoReframe({itemId})\` tracks the subject into the new aspect.
   Check a frame after — it is a tracker, not a guarantee.
5. **Caption.** Load the \`captions\` skill.
6. **Deliver.** \`exportProject\`, or \`exportMatrix\` for several platforms at once.

## Judgement
- Open on the strongest sentence. Dead air at the head is the single most common
  reason a short reads as unedited.
- If the user has a persona or brand kit, apply it (\`applyBrandKit\`) before
  captioning so caption styling inherits it.`,
  },
  {
    name: "beat-sync",
    description:
      "Cut a montage to music so every cut lands on a beat or bar, and balance music against speech.",
    whenToUse:
      "User asks for a montage, 'cut this to the music', 'sync to the beat', a music-driven edit, or that music is too loud over the talking.",
    body: `# Beat sync

## Steps
1. Place the music as an AUDIO item first — the beat grid is read from the
   placed item, and mapped through its \`trimStart\` into timeline time.
2. \`analyzeBeats({assetId})\` on the music asset. Read the result:
   - \`source: "beat_this"\` — a learned tracker; \`downbeats\` are real.
   - \`source: "dsp"\` — the built-in fallback; \`downbeatsEstimated: true\` means
     downbeats are "every 4th beat", an assumption. Say so if it matters.
3. \`cutToBeats({audioItemId, videoAssetIds, grid, everyNBeats})\`.

## Judgement
- **Default to \`grid:"downbeats"\`.** Cutting on every beat reads as frantic;
  cutting on bar starts reads as musical. With \`grid:"downbeats"\`,
  \`everyNBeats\` counts bars — 1 is a fast montage, 2 is comfortable.
- A montage over speech needs \`duckMusic\` afterwards, or the music buries the
  voice. Load the \`audio-cleanup\` skill.
- If \`analyzeBeats\` returns 0 BPM the track is ambient or unmetered. Do not
  force a grid onto it — cut on phrases instead.`,
  },
  {
    name: "clip-farm",
    description:
      "Mine a long video for every clip-worthy moment and assemble each into its own short project.",
    whenToUse:
      "User points at a long video and asks for 'all the good bits', several shorts at once, or to find clips without naming one.",
    body: `# Clip farm

## Steps
1. The source asset must have completed analysis (transcript + vision). Check
   \`viewProjectAssets\`.
2. \`runClipFarm({assetId, ...})\` — mines candidate spans and assembles each
   into its own project. It is a long-running job, not a synchronous call.
3. \`getFarmStatus({runId})\` to follow it; \`listFarmClips({runId})\` for the
   results once done.

## Judgement
- The farm produces candidates, not finished shorts. Review with
  \`listFarmClips\` and open the strong ones; do not present all of them to the
  user as finished work.
- Each farm clip records the recipe that produced it — when the user asks "why
  this clip", read it back rather than guessing.
- If the user wants ONE specific clip they can describe, use
  \`short-form-assembly\` instead. The farm is for discovery.`,
  },
  {
    name: "generative-timeline",
    description:
      "Generate image/video/audio as timeline clips, then re-roll, vary, or edit the prompt in place.",
    whenToUse:
      "User asks to generate/create footage that does not exist, wants b-roll no asset covers, or asks to change/re-roll something already generated.",
    body: `# Generative timeline

## Before generating
\`listGenProviders()\` — providers need an API key (yours or the user's). A
missing key returns NOT_CONFIGURED; relay that as "add a key in Settings", not
as a failure of the request. Editing is always free; only generation needs a key.

## Steps
1. \`generateMedia({prompt, kind, provider?, addToTimeline?})\` → a job id.
   Poll \`getGenJob({jobId})\`. The finished media becomes a normal project
   asset and can be placed like any other.
2. **Anchor for consistency.** \`firstFrameAssetId\` / \`lastFrameAssetId\` /
   \`refImageAssetIds\` are what make generated shots cut together instead of
   looking pasted in. Grab a frame from the surrounding footage and pass it.
3. **Re-roll** with \`regenerateAsset({assetId})\` — same recipe, fresh seed,
   NEW asset. \`generateVariations({assetId, n})\` for n at once.

## Judgement
- Every generated asset stores its recipe. To change one, regenerate from the
  recipe with overrides — never delete and start over; that loses the history.
- Regeneration is non-destructive by design. The old asset stays. Do not clean
  up the user's earlier versions unless asked.
- Search the user's OWN footage first (\`searchProjectAssets\`, \`suggestBroll\`).
  Generating a shot they already filmed is a worse answer and costs them money.`,
  },
  {
    name: "broll-and-search",
    description:
      "Find footage semantically — in the project, from suggestions, or from stock — and cut it in.",
    whenToUse:
      "User asks to find a shot, add b-roll, cover a jump cut, or 'do we have anything of X'.",
    body: `# B-roll and search

## Steps
1. \`searchProjectAssets({query})\` — semantic over transcript and visuals.
   Phrase the query as a description of the SHOT ("hands slicing onions"), not
   as keywords; the visual index is a vision-language model.
2. \`suggestBroll({itemId})\` — reads the utterances under a placed item and
   proposes covering shots per line. Use this when the user says "add b-roll"
   without naming shots.
3. Nothing in the project? \`searchStockMedia({query})\` then
   \`importStockMedia\` to bring a result in as a real asset.
4. Place with \`addMedia\` on a track ABOVE the talking head, trimmed to the
   line it covers.

## Judgement
- Visual search only works on assets whose analysis finished AND whose
  embeddings came from the current vision model. If search returns
  \`mode:"substring"\`, the semantic index is unavailable — say so rather than
  presenting keyword hits as semantic results.
- Weak or missing visual hits on footage you know exists: run
  \`visionIndexStatus()\`. A non-zero \`stale\` count means those assets were
  indexed by a superseded model and are being skipped; \`reindexVision({allProjects:true})\`
  queues the fix. Diagnose before concluding the footage isn't there.
- B-roll should cover a specific sentence and get out. Cover the whole clip and
  you have replaced the video rather than illustrated it.`,
  },
  {
    name: "audio-cleanup",
    description:
      "Make speech intelligible: duck music under voice, fix noisy/uneven audio, cut filler words.",
    whenToUse:
      "User says audio is bad, music is too loud, there is background noise, levels jump between clips, or asks to remove ums.",
    body: `# Audio cleanup

## Steps
1. \`fixAudio({itemId})\` — noise reduction and level normalization on a clip.
   Run this before ducking; ducking against un-normalized speech chases a
   moving target.
2. \`duckMusic({musicItemId})\` — lowers music under detected speech
   automatically. This is the fix for "music is too loud", not a flat
   \`setVolume\`, which kills the music where there is no speech too.
3. \`detectFillers({itemId})\` → ranges, then \`removeRanges\` to cut them.
4. \`setVolume({itemId, volume, fadeIn?, fadeOut?})\` for deliberate levels and
   for fading music in/out at the head and tail.

## Judgement
- Do filler removal BEFORE captions and before any beat sync — it changes
  timings downstream.
- Do not remove every filler. A cut on every "um" produces visible jump cuts;
  remove the long pauses and the stumbles.`,
  },
  {
    name: "masking-and-keyframes",
    description:
      "Animate properties over time and composite with masks and effects.",
    whenToUse:
      "User asks to animate, fade, zoom, pan, blur a face/logo, reveal something, or apply an effect over part of a clip.",
    body: `# Masking, keyframes, and effects

## Steps
1. \`listEffects({itemType})\` then \`getEffectDetails({effectNames})\` — read the
   real parameter names and ranges before writing. Do not guess parameter names.
2. \`writeEffects({itemId, effects, mode})\` — \`mode:"add"\` to layer onto what
   is there. \`"replace"\` wipes the item's existing effects; use it only when
   the user asks to start over.
3. \`writeKeyframes({itemId, property, keyframes, merge})\` — times are relative
   to the item, and must fall inside its span. \`merge:true\` preserves existing
   keyframes on other properties.
4. Masks: \`createMask({itemId, shape, points, feather})\`, adjust with
   \`editMaskProperties\`, remove with \`removeMask\`.

## Judgement
- Always prefer editing an existing item over deleting and re-adding. A rebuild
  destroys keyframes, effects, masks, and positioning — this is the single most
  destructive mistake available to you here.
- Feather every mask. A hard-edged mask over a face reads as a mistake.
- Verify motion with \`captureFrame\` at two or three timestamps across the
  animation, not one.`,
  },
  {
    name: "brand-and-persona",
    description:
      "Apply a consistent look — colors, fonts, logo, voice — across a project via brand kits and personas.",
    whenToUse:
      "User mentions their brand, wants it 'on-brand', asks to match a channel's look, or to apply their colors/fonts/logo.",
    body: `# Brand kits and personas

## Steps
1. \`listBrandKits()\` — the user may already have one. Do not create a second.
2. \`ingestBrandKit({url})\` pulls colors, fonts, logo, and voice from a website
   or profile. \`createBrandKit\` is for hand-specified values.
3. \`applyBrandKit({brandKitId})\` propagates it across captions, text, and
   generated assets in the project.
4. Personas (\`listPersonas\`, \`setPersona\`) carry editing STYLE — pacing, meme
   density, caption feel — as distinct from brand VISUALS.

## Judgement
- Apply the brand kit before captioning and thumbnails so both inherit it.
- Brand kit = what it looks like. Persona = how it is cut. A user asking to
  "match my channel" usually wants both.`,
  },
  {
    name: "delivery",
    description:
      "Get the finished edit out: platform exports, thumbnails, and handoff to Premiere/DaVinci.",
    whenToUse:
      "User asks to export, render, download, publish, make a thumbnail, or continue the edit in another NLE.",
    body: `# Delivery

## Steps
1. \`exportProject({width?, height?, crf?})\` → jobId; poll \`getExportStatus\`.
2. \`exportMatrix\` renders several platform variants in one pass — use it when
   the user names more than one destination.
3. \`createThumbnail\` (see \`listThumbnailPresets\`) for a cover image.
4. \`exportNLE({format})\` emits FCPXML / DaVinci XML / EDL so the user can
   finish in a professional NLE. This is the right answer to "can I take this
   into Premiere" — do not tell them to re-edit from the export.

## Judgement
- Confirm the target aspect before exporting; re-rendering because the canvas
  was wrong wastes real minutes.
- Save a checkpoint (\`saveCheckpoint\`) before a big destructive change, not
  after. \`listCheckpoints\` / \`restoreCheckpoint\` to roll back.`,
  },
];

/** Compact index for listSkills / the agent overview. */
export function skillIndex(): Array<Pick<Skill, "name" | "description" | "whenToUse">> {
  return SKILLS.map(({ name, description, whenToUse }) => ({
    name,
    description,
    whenToUse,
  }));
}

export function getSkill(name: string): Skill | undefined {
  const key = name.trim().toLowerCase();
  return SKILLS.find((s) => s.name === key);
}
