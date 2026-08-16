# You don't need most of the features. Start with one flow.

Lyra has a lot of surface area — masks, beat sync, brand kits, motion graphics,
an agent API, ~90 MCP tools. Almost none of it matters on day one. This is the
path that works, and where everything else fits once you need it.

## First, pick which of these you're doing

Most confusion comes from being in the wrong one.

| | |
| --- | --- |
| **Match a reference** *(start here)* | You have raw footage and a video whose style you want. Lyra cuts your footage to match its pacing, captions and colour. |
| **Clip Farm** | You have one long video and want several shorts out of it, without picking the moments yourself. |
| **Edit it yourself** | A normal timeline editor, with an AI you can talk to when you want it. Good for precise work. |

## The reference flow, start to finish

Seven steps. Steps 2 and 4 are the ones people skip.

**1. Create the project at the size you'll publish.** Vertical is 1080×1920. Set
it now — changing the canvas later means re-positioning everything already placed.

**2. Upload your footage, then let it finish thinking.** Every clip is
transcribed, tagged, scanned for scene cuts, and measured for motion and colour.
That analysis is what everything else runs on.

> This is the big one. Search, drafts and captions all quietly do nothing useful
> until analysis completes. The asset rows name the stage each clip is on —
> "queued for analysis", "transcribing", "tagging frames". Wait for them to go
> quiet. The first run also downloads the AI models, so it is slower than every
> run after it.

**3. Add your reference video.** The **Ref** tab. It gets analysed the same way.
It never appears in your edit — it is only ever a guide.

**4. Press "Build draft from reference".** One action on the reference card. It
picks which of your clips go where, trims each to the reference's shot lengths,
writes captions in the reference's caption style, grades your footage toward its
colour, and levels the audio. You get a full rough cut as a single undo step —
if you don't like it, undo and build again.

**5. Watch it once before touching anything.** The cut will match the
reference's rhythm closely. What usually needs your eye is framing on individual
clips: select one and drag its corners in the preview.

**6. Fix the two or three things that bother you.** Use the map below rather
than exploring the whole app.

**7. Export.** Full source resolution. A four-minute vertical project takes
roughly 10–15 minutes; the progress bar is accurate, and you can close the
dialog and come back to it.

## Where every other feature fits

Look up the thing you want to do, not the menu you think it's under.

| When you want to… | Use |
| --- | --- |
| Find a specific moment | Search your footage in plain language — "hands slicing onions", or something that was said. Searches inside clips, returns timestamps, spans every project you own, and can be narrowed by when or where it was shot. |
| Cut to music | Analyse the track's beats, then cut to them. Prefer bar starts over every beat — beat-rate cuts read as frantic. |
| Isolate a person or object | Smart mask. Point at a subject and it cuts them out; it can follow them for a few seconds, though it drifts on fast or cluttered motion. |
| Keep a consistent look | A brand kit carries colours, fonts and logo across captions, titles and thumbnails. A persona carries editing style — pacing, caption feel. |
| Add titles and graphics | The preset browser, or describe what you want and get animated graphics generated as code. Those change by asking, not by dragging. |
| Clean up the audio | Fix noisy or uneven clips, and duck music under speech automatically instead of flattening it everywhere. |
| Flag a moment to return to | Markers on the timeline ruler. |
| Publish to several places | Export several aspect ratios at once — vertical and square are reframed to follow the subject rather than centre-cropped. |
| Finish in Premiere or Resolve | Export FCPXML or EDL and carry the cut over. You don't have to rebuild it. |
| Undo something drastic | Checkpoints. Save one before any big change; the history drawer restores safely. |

## When something looks broken

**Search returns nothing useful, or only filename matches.** Analysis hasn't
finished, or those clips were indexed by an older vision model. Check the vision
index and re-index if it reports stale assets.

**The draft button does nothing.** The reference needs its own analysis to have
completed — its scene cuts are what the shot rhythm is derived from.

**Export looks stuck.** It is slow, not stuck; rendering happens on the CPU.
Watch the percentage rather than the bar. If you closed the dialog, reopening it
shows renders already in progress.

**An export failed with "interrupted by an engine restart".** The server
restarted while it was rendering — which is what happens every time you save a
file, if you are running from source. Nothing is wrong with the edit; press
re-run. If you are editing the code, finish your renders first.

**Something says "not configured".** Only generating new media from a prompt
needs an API key. Editing, transcription, search and export never do.

## Driving it from Claude

Connect Lyra as an MCP server (see [CONNECT-AGENTS.md](CONNECT-AGENTS.md)) and
you can edit by asking. Your browser tab updates live, and the agent can capture
frames to check its own work.

Tell it to run `listSkills` first. Lyra exposes around ninety tools, and the
skills carry the right order for a given job — captions after filler removal,
reframe after the cut is assembled. An agent that skips them produces
technically valid, visibly worse edits.

## What's free

Everything here runs on your machine: transcription, search, captions, masks,
colour, export. No account, no metering. The single exception is generating new
media from a prompt, which calls a paid third-party API with your own key.

---

If you only remember two things: **let the analysis finish**, and **build the
draft before you start editing by hand**.
