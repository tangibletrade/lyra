# Backlog — drawn from editing the Stan Launchpad application video

Everything here comes from one long session cutting a real 4K HDR vertical video
(`proj_7sswD9B8Ot`, 138s, 65 main clips, 44 B-roll, 187 captions, 42 SFX).
Nothing is speculative: each item is something that cost real time, produced a
wrong output, or had to be done by hand with a throwaway script.

Ordered by how much pain it caused.

---

## P0 — Bugs that silently produced wrong output

These are the dangerous ones. Each shipped a plausible-looking file that was
wrong, and was only caught because something was measured afterwards.

### 1. `width`/`height` replaces the canvas instead of scaling the composition
`render/input-props.ts` does `width: overrides.width ?? row.project.width`. Ask
for 4K and the canvas becomes 2160x3840 while every absolute-px transform and
`fontSize` stays put — so the layout is re-laid-out in a frame with 4x the area.

Measured: a caption pinned at `transform.y = -616` on a 1920-tall canvas landed
at **34% down a 3840 frame instead of 17.9%**, and type rendered half its
intended relative size. Every image with a px offset was misplaced too.

This affects the **2x button in the export dialog**, not just the HDR path — any
4K export of a project that uses px transforms is silently mis-laid-out.

- [x] Added `renderScale` (Remotion's device-pixel-ratio knob) to `ExportOpts`
      and the HTTP body. Layout unchanged, every pixel rendered larger.
- [ ] **Switch the export dialog's resolution control to `renderScale`** and stop
      sending `width`/`height` for plain canvas exports.
- [ ] Consider rejecting `width`/`height` that differ in *aspect* from the
      project, or at least warning, since that silently reflows everything.

### 2. Caption word timings are absolute, and ops did not carry them
`CaptionItemView` compares `words[].start` against the composition clock, so a
caption's words are absolute timeline seconds. `moveItem` moved the item box and
left the words behind — the caption then rendered **completely empty**, because
no word ever fell inside its own window.

This is total, not partial: every caption a ripple shifted went blank, and it
looks identical to "the captions disappeared".

- [x] `moveItem` now shifts `words` with the box.
- [ ] `trimItem` still does **not** clamp words — after a tail trim, words can
      sit past `item.end` (2 captions in this project do).
- [ ] Add an invariant check (dev-mode assert or a lint op) that every caption's
      `words[0].start === item.start`. That one check would have caught this
      instantly; instead it took a rendered frame to notice.

### 3. `skipAnalysis` never reached the queue
`ingestAsset` accepted the flag and then called
`enqueueProcessing(projectId, assetId, originalPath)` — dropping the 4th
argument. So every import ran full AI analysis regardless, and there was no way
to stop it.

- [x] Fixed the call.
- [x] Added `cancelAnalysis` + `POST /:id/assets/cancel-analysis` — there was
      previously **no way to cancel analysis at all**, and `ai_jobs` is replayed
      at boot, so killing the process didn't help either.

### 4. Media served with no cache validators
`media/static.ts` sent `Cache-Control: public, max-age=3600` with no `ETag` and
no `Last-Modified`. Regenerate a proxy, or reuse an asset id, and the browser
serves stale bytes — and because video is fetched with Range requests, it
splices old and new bytes together and the clip silently fails to decode
(`PIPELINE_ERROR_DECODE`).

- [x] Added `ETag` + `Last-Modified` + `must-revalidate`, with 304 handling.

### 5. Ops silently ignore unknown payload shapes
Two separate hours lost to this pattern:

- `importFromDir` takes `path`; passing `dir` was **ignored**, so it imported the
  entire `data/import/` tree — 40 duplicate assets.
- `writeEffects` takes `add`/`update`/`remove`; passing `effects` was **ignored**,
  bumping the document version while writing nothing.

Both returned success. The only reason either was caught was a verification line
printing "0 items changed".

- [ ] **Reject unknown keys** on MCP tool args and op args (zod `.strict()`).
      A loud error is always better than a successful no-op.

---

## P1 — Work that had to be done by hand, repeatedly

### 6. Ripple that understands the whole stack
"Ripple again" came up at least five times, and every time it meant a throwaway
script. A real ripple has to:

- shift **every track** together (main, B-roll, captions), not just one;
- treat items straddling the gap correctly — an item ending *inside* the gap gets
  its tail cut to the gap start, but one spanning *past* the gap only shortens by
  the gap length (getting this wrong cost a caption 0.368s for a 0.038s gap);
- delete items entirely inside the gap (their audio is gone);
- carry caption `words` with the move (see #2).

- [ ] Implement as a first-class op (`rippleGap` / `rippleDeleteRange`) with the
      straddle rules above, and expose it in the UI. There is a "close the gap"
      button's worth of demand here.

### 6b. Incremental re-render — only the frames that changed
Six full overlay passes were run in one session. Every one re-rendered all 4143
frames; the actual change was usually a handful of clips. Adjusting one B-roll
clip's brightness touched **136 frames — 3.3%** — and cost 25 minutes.

ProRes 4444 is all-intra, so a partial render splices into a previous pass with
a stream copy: cut head, concatenate patch, cut tail, no re-encode and no
generation loss. Measured on this project: **under a minute instead of 25**, and
the spliced file verified at exactly 4143 frames with continuous seams.

- [x] `frameRange` wired through `ExportOpts` and the HTTP body.
- [x] Splice step (head + patch + tail, `-c copy`) with a frame-count assert.
- [ ] **Compute the dirty range automatically.** The engine knows the document
      version before and after an edit; diffing the two gives the affected item
      ids, and their spans give the frame range. The UI should then never
      re-render more than it has to — nobody should have to work out which
      frames changed.
- [ ] Cache the last overlay pass per project + document version so the splice
      has a base to build on without the caller tracking file paths.
- [ ] Invalidate correctly: a change to project-level style, canvas size or
      `renderScale` dirties everything; a change to one item dirties its span
      (plus a frame of margin, which is what was used here).

### 7. Overlapping items silently hide each other
Items paint in track order, so a later clip covers an earlier one. The timeline
says a cutaway is 2.26s; it is on screen for 2.03s. This produced a direct user
complaint — "it plays 02:04:02 to 02:06:00 but appears for barely a second" —
where a 1.94s HDR cutaway showed for 0.86s.

- [ ] Show overlap in the timeline UI (hatching, or a badge on the covered clip).
- [ ] Offer "trim to remove hidden time" as an action.
- [ ] At minimum, surface it in the render report: *"N clips have hidden time"*.

### 8. Caption safe-zone fitting is manual and platform-blind
Captions ran off-frame repeatedly. Facts learned the hard way:

- the block does **not** wrap — it overflows horizontally and gets clipped
  (a 48-character line spanned -197..1126 on a 1080 frame);
- Anton's real advance is **0.473 em/char**, not the ~0.42 assumed — a 12%
  error, which is exactly how much type was spilling;
- TikTok's title-safe (`0.76` wide) is tighter than Reels' (`0.78`), and TikTok
  is the default surface.

- [ ] Fit-to-safe-width should be a caption style option, applied on edit, using
      measured font metrics rather than an estimated advance.
- [ ] Warn (don't silently clip) when a caption cannot fit at its floor size.

### 9. One-caption-at-a-time was enforced globally
`captionEndOverrides` clipped any caption overlapping the next one. That is a
*position* problem being solved with *timing*, and it made "hold a stat on screen
while narration continues below" impossible.

- [x] Made it band-aware (buckets by `transform.y`), so captions on different
      rows no longer clip each other.
- [ ] Expose "bands" properly — a caption row/lane concept, rather than everyone
      inferring it from `transform.y`.

### 10. No `createTrack` in the MCP surface
`addTrack` is whitelisted in the ops registry and reachable over HTTP, but there
is no MCP tool, so adding a second video track for B-roll needed a raw op call.

- [ ] Add `createTrack` / `deleteTrack` MCP tools. Also note there is **no
      `removeTrack` op at all** — an empty track cannot be deleted.

### 11. Caption text round-trip via a file worked well — make it real
Exporting captions to a tab-separated file, editing, and re-applying was the
single most efficient interaction in the whole session (52 edits in one pass).
It grew a highlight column too (`Y`/`V`/`.`), which the user edited directly.

- [ ] Ship it: "Export captions for editing" / "Apply edited captions".
- [ ] Re-timing rules are already worked out: same word count keeps every timing
      exactly; a changed count redistributes the span by character weight;
      an emptied line deletes the caption.

---

## P2 — Missing features the session kept bumping into

### 12. HDR export does not exist in the product
The whole HDR path was three hand-run stages (ffmpeg cut -> Remotion alpha
overlay -> ffmpeg composite). The dialog cannot express it, and an "HDR"
checkbox on the normal path would be a lie — Chromium composites in 8-bit sRGB
and cannot produce BT.2020/HLG pixels.

What the working pipeline needs, if productised:

- cut the original HLG with ffmpeg, never decoding to 8-bit;
- render **only** the overlay through Remotion, on alpha;
- exclude HDR B-roll from the overlay and composite it from its original
  (`excludeItemIds`, added this session) — otherwise real HDR footage is
  flattened to SDR for no reason. 7 of 43 B-roll sources here were true HLG;
- convert the overlay BT.709 -> HLG with alpha preserved (`zscale` drops alpha,
  so split it off and `alphamerge` after);
- **`npl` must match the footage, not the standard.** ITU says 203 nits, which
  puts SDR white at code 720 — but this footage's p99 sits at 873, so every
  caption and cutaway read as "dark as hell". `npl=600` (white -> 870) matched.
  Calibrate per project against the base plate's p99, don't hardcode.

### 13. Progress only covers the Remotion stage
Two of the three HDR stages are ffmpeg and completely invisible to the UI — the
user asked "is it exporting?" repeatedly because nothing was shown. A job row
should span all stages of whatever pipeline is running.

### 14. The render inspector doesn't understand its own inputs
It reported, on intermediates:
- `SIZE_MISMATCH: Output is 2160x3840, expected 1080x1920` — it doesn't know
  about `renderScale`;
- `BLACK_FRAMES: 80.9s of black` — it reads an **alpha** pass as a normal video,
  so transparency counts as black;
- `SILENT_STRETCH` / `TOO_QUIET` — an overlay pass has no voiceover by design.

Meanwhile the **actual deliverable gets no inspection at all**, because ffmpeg
produces it outside the queue.

- [ ] Teach the inspector about `renderScale` and `overlayOnly`.
- [ ] Run inspection on any final artifact, however it was produced.

### 15. Preview audio could not play short SFX
Two independent problems:
- Remotion creates the `<audio>` element when a Sequence mounts, then fetches and
  decodes. A 0.24s SFX is **7 frames** — over before that finishes, so short hits
  were silently skipped while long ones played.
- The shared audio-tag pool recycles a handful of `<audio>` elements across
  different sources, which is hostile to anything attaching Web Audio nodes.

- [x] `prefetch(src, {method:"blob-url"})` for every audio asset;
      `numberOfSharedAudioTags={0}`.
- [ ] Do the same for short **video** cutaways, which have the same problem.

### 16. Preview cannot hold 30fps on a real edit
274 items (45 B-roll + 187 captions + 42 audio) and playback runs below realtime,
which reads to the user as "clips play longer than they are". The export was
verified frame-accurate (5 of 6 cut boundaries landed exactly on the timeline),
so this is purely a preview problem.

- [ ] Virtualise offscreen items, or drop to proxy/lower-res during playback.
- [ ] Show a "preview running below realtime" indicator so it isn't mistaken for
      an edit problem. This one genuinely confused the user.

### 17. No exposure/normalise tool for B-roll
14 of 45 cutaways measured below 95 mean luma against 153-177 for the good ones;
the darkest was 45. Fixing it meant measuring every source with ffmpeg and
writing per-clip `brightness` effects by hand.

- [ ] "Match brightness across clips" — measure each clip, lift the dark ones
      toward the median, cap the lift (1.6x was the point where it stopped
      recovering shadow detail and started washing out).

### 18. Chromium crashes at 4K, with no backoff
`Page crashed!` killed two renders — once at progress 0, once at ~33%.
Single-worker completed fine.

- [ ] Detect the crash and automatically retry at lower concurrency instead of
      failing the job.

---

## P3 — Traps worth writing down

### 19. Never let audio define a master's length
Two separate bugs, same root cause, both shipped a broken file:

- `amix` runs as long as its longest input, so the mix came out 2s past the
  picture and the muxer wrote video to match;
- concatenating **65 AAC segments** accumulates ~21ms of encoder priming each —
  measured drift of 26ms at t=5 growing to **1491ms at t=105**. This is what the
  user heard as "audio lag". The per-segment encode was the right fix for a video
  truncation bug; carrying the audio through it was not.

Rules: the **picture** defines length (`-frames:v N` + `-shortest`), and audio for
a cut is built in **one filter pass from the originals** — no encoder in the
chain, seeking with a lead-in so every cut lands on an exact sample. That took
worst-case drift from 1491ms to **13.8ms**.

### 20. Verify by counting, not by asking the container
`format=duration` reported a healthy file for a master whose video stream was
104s against 143.8s of audio — the 1:45 freeze. Counting frames
(`-count_frames`) and comparing stream durations catches it.

There is a reusable check worth shipping as `lyra verify <file>`: resolution,
fps, bit depth, transfer, primaries, **counted** frames, video/audio length
match, audio format.

### 21. Measure the measuring stick first
Three of this session's "findings" were bugs in the measurement, not the video:

- an envelope correlator searching only +-400ms latched onto a spurious peak and
  reported "constant -25ms, confidence 0.99" while the real drift was 1.5s;
- striding 16kHz samples by 4 without a low-pass aliases speech so badly that a
  **pure passthrough** measured as uncorrelated;
- `if (!best)` treated a perfect match (`0`) as falsy and discarded it.

Any diagnostic that claims a defect should first be run against a case where the
answer is known.

---

## P1b — Incrementality: the principle behind §6b, applied everywhere

§6b fixed one instance of a general problem: **the app redoes finished work
because it cannot tell what changed.** The same shape shows up in at least six
other places, and it is the single biggest gap against Premiere, Resolve and
CapCut desktop. None of these is exotic; they are all standard NLE behaviour.

### 19. Layer render cache — the real generalisation
The HDR path already proves it: the talking head and the graphics are rendered
SEPARATELY and composited, so changing a caption never re-renders the footage.
That split is currently hand-built for HDR only. Make it the normal path.

Render each track to its own cached layer, keyed by a hash of the items that
contribute to it. A caption edit then re-renders the caption layer alone and
re-composites — no video decode at all. Today a one-word caption change costs a
full pass over 4143 frames of 4K footage.

- Cache key per layer per frame-range = hash of (item ids, their geometry,
  style, effects, and the asset versions they point at).
- Composite from cached layers; only the dirty layer is re-rendered.
- This is why Premiere can show a caption change instantly on a 4K timeline.

### 20. Timeline render bar (Premiere's red/yellow/green)
There is no indication of what is cached, what is stale, or what would need
rendering. A coloured strip above the ruler showing per-second cache state makes
the incremental system legible — and tells you an export will be fast before you
start it.

### 21. Background rendering while idle
Premiere and Resolve render preview segments during idle time so playback is
realtime and export is near-instant. Lyra does nothing between edits. With the
layer cache in place, idle time should be spent filling it — starting with the
region around the playhead.

### 22. Preview resolution control (1/2, 1/4)
Measured today: the preview cannot hold 30fps with 274 items, and the user read
the resulting slow playback as "clips play longer than they are" — an edit bug
that did not exist. Every NLE solves this with a preview-resolution selector.
Cheap to add, removes a whole class of false bug report.

### 23. Smart passthrough on export
The ProRes splice in §6b is exactly Premiere's "smart rendering": if a segment
is unchanged and its codec already matches the target, stream-copy it instead of
re-encoding. Generalise it — an export after a small change should only encode
the segments that changed, not the whole timeline.

### 24. Text-based editing (Premiere's transcript editing)
The captions-file round-trip was the most efficient interaction of the whole
session, and it is one step from the real thing: **delete a sentence in the
transcript, and the timeline ripples.** That is the same primitive as `rippleGap`
plus a mapping from words to source time, both of which now exist. It would have
replaced most of the manual cutting done today — "can you just cut the pauses,
the silences" was asked directly.

### 25. Incremental analysis, scoped to what is used
Analysis runs per asset over the whole library. It should prioritise what is ON
the timeline, and within that, the trimmed range actually used — a 40-minute
source contributing 3 seconds should not be transcribed in full before those
3 seconds are usable.

### 26. Project consolidate / collect
77 clips were imported and 44 used. There is no way to see which assets are
unused, or to collect only the used media. Premiere's Project Manager does this
and it matters as soon as a project is archived or moved.

---

## Self-check (shipped this session)

`diagnoseProject()` in `packages/timeline/src/diagnose.ts`, exposed as
`GET /api/projects/:id/diagnose` and `POST /api/projects/:id/diagnose/fix`.

Each check corresponds to a failure that actually shipped today and was
invisible in the editor:

| check | what it caught |
| --- | --- |
| `CAPTION_WORDS_DESYNCED` | words left behind by a move — caption renders **blank** |
| `CAPTION_WORDS_PAST_END` | tail of a line silently not shown after a trim |
| `HIDDEN_BY_LATER_ITEM` | "says 2s, plays for 1s" — a later clip covering it |
| `TIMELINE_GAP` | holes in the picture track |
| `SLIVER_ITEM` | sub-200ms clips that read as flicker, not cut |

Occlusion is geometric, not temporal: captions only compete within their own
band, and an inset does not hide what is behind it. A first version ignored that
and reported 24 findings where 20 were real — burying the ones that mattered.

Only provably-invisible repairs are auto-applied. Closing a gap moves the rest
of the video and deleting a 5-frame clip is a taste call, so both are reported
with the fix attached and left to the user.

Still to do:
- [ ] Run it on every document save and surface a badge in the UI.
- [ ] Gate export on `severity: "error"` findings.
- [ ] Add a check for captions wider than the title-safe box (needs real font
      metrics, not the estimated per-character advance used by hand today).
- [ ] Add a check for an audible clip whose source is silent at its trim —
      two clips were set to volume 1.0 over sources measuring -32dB and -43dB.

## Built and validated — §20 render bar, §21 background rendering

Both sit on the layer render cache (§19) and were validated end-to-end on a
synthetic 297-frame project rather than the 4143-frame master, so the same code
path was exercised in minutes instead of an hour.

**§20 — render bar.** `GET /:id/render-status` diffs the stored document against
the one that produced the last render and returns clean/dirty frame spans. A 5px
strip under the ruler paints green (reusable) over amber (needs work), grey when
there is nothing to reuse. `reusable` is deliberately NOT "a cache record
exists": a record of the wrong shape is present and worthless, and reporting it
as a cache paints green over frames nothing will actually reuse.

**§21 — idle pre-render.** Off unless turned on per project, in the export
dialog. After 90s without an edit it renders whatever has gone stale, replaying
the profile of the last real export — a pre-render at a different scale cannot
be spliced into and would burn the machine for nothing. Jobs are `bg_`-prefixed
and filtered out of the user's export lists. A user export evicts one instantly.

Measured: one caption edit on a 297-frame project = 29 dirty frames (9.8%).
Frames outside the dirty span came back byte-identical to the previous render;
frames inside it changed; the spliced file was exactly 297 frames. Boundary
frames were checked individually — every frame the caption occupies changed, and
the padding frames either side re-rendered to identical content. After a
pre-render the dirty fraction was 0: the next export had nothing left to do.

### Bugs this turned up in the existing render queue

Four of these were pre-existing and none had anything to do with the cache. They
surfaced only because cancelling renders became routine.

1. **A cancel was misread as a Chromium crash.** `isPageCrash` matches "target
   closed"/"session closed" — exactly what a cancel's teardown emits. So
   cancelling a render made it RETRY at half concurrency instead of stopping,
   rewriting the row to "rendering 0%" on each pass.
2. **A cancel during setup was observed by nothing.** Between claiming a job and
   entering `renderMedia` the cancelSignal is armed but nothing awaits it; the
   job went on to render with a pre-fired signal and its row stuck on
   "rendering" forever. Now checked explicitly before rendering.
3. **A job was briefly cancellable by nobody.** `drain()` shifts a job out of the
   queue synchronously but `runJob` sets `activeJobId` only after an await, so a
   cancel landing in that window found nothing to stop. The worker now claims the
   job synchronously, and `cancelExport` records intent even with no signal yet.
4. **`activeJobId` leaked on early-return paths**, which reads as "the renderer
   is busy" forever and would have silently disabled the pre-renderer.
5. A backslash escape in a SQL `LIKE` was consumed by the TS template literal,
   leaving `ESCAPE ''` and 500ing the export list. Uses `#` now.

Not covered by tests: the queue's cancel paths are integration-only (they need
Remotion and a browser), so they were verified by running them, not asserted.
The pure parts — diffing, range inversion, cache-shape rejection — have 22 tests.

---

> **Superseded in part by [QUALITY-BACKLOG.md](QUALITY-BACKLOG.md)** — the
> 2026-09-16 audit, what it turned up, and the verification lesson behind it.
> Start there for what to build next.
