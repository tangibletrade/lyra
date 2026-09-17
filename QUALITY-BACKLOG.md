# Quality backlog

From an external code audit of `43ee6af` (2026-09-16) plus what surfaced while
cutting two real videos in the app. Ordered by what blocks trustworthy output,
not by effort.

The theme: **the workflow exists; proving its output is a good video does not.**
Every item below is either a silent-wrong-output bug or a missing way to tell
one from a good render.

---

## 0. The verification lesson (read this before claiming anything works)

Incremental rendering shipped **silently disabled** and was reported as
"verified end-to-end". The verification was:

> frames outside the dirty span came back byte-identical to the previous render

That proves nothing. ProRes 4444 is deterministic and all-intra, so a **full
re-render produces byte-identical unchanged frames too.** The test could not
distinguish "spliced" from "re-rendered everything", and in fact the splice was
throwing on every call (see §1). A feature was reported as working, with
evidence incapable of detecting that it wasn't.

**The rule that follows:** a test must be able to FAIL for the thing it claims
to check. Before trusting a result, ask what the measurement would look like if
the feature were switched off. If the answer is "the same", it is not evidence.

What actually discriminated, once asked properly:

| | cold baseline | after one caption edit |
|---|---|---|
| wall clock | 38.7s | **8.2s** |
| frames re-rendered | 297 | 29 (9.8%) |
| output | 297 frames | 297 frames |

Timing separates the two cases; frame-identity does not.

---

## 1. FIXED — incremental export fell back to a full render

`render/incremental.ts` loaded the ffmpeg binaries with `require()` inside a
`"type": "module"` package. Every splice threw `require is not defined`, the
queue caught it and fell back to a full render. Correctness was preserved, the
entire speedup was not — and nothing surfaced the failure.

Now imports `FFMPEG_PATH` / `FFPROBE_PATH` from `media/ffmpeg.ts`, which already
existed and did this correctly. A broken loader had been hand-rolled next to a
working one.

**Follow-up:** the fallback is still silent. A partial render that fails should
be visible in the export report, not just downgraded.

## 2. FIXED — draft-check crashed when it removed every clip

`ai/draft-check.ts` guards for an empty timeline at the top, then the SLIVER
pass can delete the last clip, and the LEADING_GAP rule dereferenced `pics[0]!`
on the now-empty array. One 0.2s clip reproduced it. Re-checks after repair and
returns `SLIVER, EMPTY`.

**Follow-up:** the same shape exists wherever a repair can empty a collection
that a later rule assumes is populated. Worth a sweep.

## 3. FIXED (guard only) — music could pick a voice recording

`ai/music.ts` accepted any ready audio over five seconds that wasn't tagged as
SFX. A voice-over with a plausible measured tempo could become the bed, mixed
under the dialogue it duplicates. Added a speech guard using the transcript
already on the asset.

**This is a guard, not a classifier.** The real fix is an explicit asset role
(`music` / `voice` / `sfx` / `ambience`) set at ingest, with selection requiring
CONFIRMED music. Until then a music track that happens to transcribe, or a
silent voice recording, still misroutes.

---

## 4. OPEN — "complete" means "some operations produced picture"

`routes/draft.ts`. A draft reports complete when analysis failed and captions,
SFX and music are all missing. The e2e test demonstrates it on every run:

```
analysis:skipped(ANALYSIS_FAILED), captions:skipped(NO_UTTERANCES),
music:skipped(NO_MUSIC), soundDesign:skipped(NO_CUE_POINTS) ... check:applied
```

...and the test passes.

**This is the one to fix first**, because it is what let §1 hide. While
"complete" means "some ops ran", a silently-disabled optimisation and a missing
caption track look identical to a green check.

Split the contract into **draft assembled** / **needs attention** / **export
verified**, with required features derived from the requested style — a caption
style implies captions must exist, not that captions were attempted.

## 5. OPEN — the story selector's decisions get diluted

`ai/story-draft.ts`. After the LLM picks beats, the planner fills remaining time
with heuristic picks and interleaves them among the chosen ones. That can
reintroduce material the director rejected, or split a question from its answer.

Preserve the chosen sequence. When duration needs adjusting, ask the director
for a revised selection rather than padding around it.

## 6. OPEN — the watchdog frees capacity without stopping the work

`ai/queue.ts`. A timed-out inference keeps running while the next job starts,
so the single-job memory limit is not actually enforced. Deadline checks stop
later stages but cannot terminate an in-flight native call.

Run heavy inference in a killable worker process and fence writes by job
attempt, so a zombie job cannot write results after its slot was reused.

---

## Found while cutting real videos (not in the audit)

### 7. OPEN — overlays do not stay attached to the footage they annotate

The biggest practical gap. Every time a clip is moved, extended or retimed, the
captions, graphics and SFX stay where they are. Dish price cards ended up over
people talking; a "SOYA BEAN MILK" card played over someone eating roti; SFX
clicks fired seconds away from the reveals they were placed on. Re-syncing means
mapping every overlay back through the OLD clip layout to source time, then
forward through the new one — done by hand three times in one session.

Overlays need an optional anchor (`assetId` + source time) so the app can
re-place them automatically. This is the single most useful thing left to build.

### 8. OPEN — whisper loses word timestamps on audio longer than `chunk_length_s`

`ai/whisper.ts`. Run on a 25s excerpt the model returns proper word timings. Run
on the same file at 62s, **every word collapses onto its chunk-end boundary** —
51 words sharing 3 timestamps, one of them past the end of the media. The
`return_timestamps: "word"` option is set; chunked long-form is where it breaks.

**Every caption for any clip over 30 seconds is affected**, and the failure is
invisible: the transcript looks populated. Workaround proven manually —
transcribe in sub-30s windows cut at pauses and offset the results — but it is
not in the pipeline, and whisper-base still fails on noisy or accented audio
regardless (it could not read Malay dish names at all).

### 9. OPEN — `transform.y` means different things depending on an unrelated field

`CaptionItemView.tsx`: `alignItems: v ? "center" : "flex-end"`. With a
`style.variation` block the caption is centred and `transform.y` offsets from
the middle; **without one it is pinned to the bottom edge**, so the same `y`
pushes it off-frame. Captions built programmatically hit this immediately —
invisible in render, visibly misplaced in the editor, nothing in the data
looking wrong.

### 10. OPEN — presets sized type in `vw` (fixed, worth keeping written down)

CSS `vw` resolves against the browser viewport, never the composition. At export
the headless viewport equals the composition so it looked right; in the editor
it resolved against the window and type burst out of frame. Fixed by publishing
composition-relative `--vw` / `--vh` at the composition root. **Any future use
of viewport units in a composition is the same bug.**

### 11. OPEN — media clips shorter than ~10 frames break Player playback

Five 0.235s (7-frame) SFX threw "The browser threw an error while playing the
video". The clip ends before fetch/decode completes. Nothing warns at placement
time; `diagnose` flags slivers for picture but not this failure mode for audio.

---

## Editorial quality (the actual goal)

- **Build around a story brief** — what happened, why it matters, the payoff,
  the intended mood. Selection, B-roll, music and graphics should all serve the
  same brief rather than optimise separately.
- **Use visuals in editorial decisions.** The story judge currently receives
  speech text only. It cannot see a reaction, a reveal, an obstructed camera, or
  a meaningful silence — and those are what make a vlog worth watching.
- **Restraint by default** — one caption treatment, occasional purposeful
  graphics, selective sound accents. The bigger `statCounter` labels are a
  readability fix, not a licence to fill the frame.
- **Review the finished render.** Timeline arithmetic cannot tell you whether
  captions are readable, dialogue is intelligible, framing works, or the ending
  lands. Every real defect this session was found by looking at a rendered
  frame, never by inspecting the document.

## Benchmark to build

A small real-footage set, run end to end with real transcription and a real
export — not the current smoke test, which tolerates transcription failure and
skips export by default:

- a talking vlog (clean speech)
- noisy outdoor footage
- mixed portrait / landscape clips
- two speakers
- a silent montage

Each should assert the FEATURES the requested style implies, not just that ops
ran.

---

## Order

1. **Completion contract** (§4) — it is what lets everything else hide.
2. **Export reliability** (§1 follow-up, §11) — surface fallbacks and reject
   unplayable clips.
3. **Overlay anchoring** (§7) — the biggest day-to-day cost when editing.
4. **Preserve the director's story** (§5).
5. **Asset roles and audio mixing** (§3 proper fix).
6. **Transcription** (§8) — windowed ASR in the pipeline, and a better model.
7. **Evaluate finished videos** (benchmark + visual review).

---

## Status — 2026-09-17

Worked in the order below. Everything here is tested and typechecks; nothing
is verified against a rendered video yet (see "Evaluate finished videos").

| item | state |
|---|---|
| §1 incremental export | **fixed + proven** — 38.7s cold vs 8.2s after one caption edit, 297 frames |
| §2 draft-check crash | **fixed** — re-checks after repair, returns `SLIVER, EMPTY` |
| §3 music picks a voice | **fixed properly** — `audioRole` on the asset; declared music wins, stated non-music is refused |
| §4 completion contract | **fixed** — `status` + `missing`; judges the document, not stage reports |
| §5 director's story diluted | **fixed** — judged body stays contiguous; fill appends after it, and `selection` reports the split |
| §6 sliver crash | same as §2 |
| §7 overlay anchoring | **built** — `anchor` on items, `sourceAt`/`timelineAt`/`resyncAnchored`, three routes |
| §8 whisper long-form | **fixed** — windowed ASR in the pipeline |
| §11 undecodable media | **fixed** — `MEDIA_TOO_SHORT_TO_DECODE` diagnosis |
| detach audio | **built** — `detachAudio` op, video assets now build waveforms |

**§8 measured.** The 167s file went from 51 words sharing **3** timestamps to
**135 words with 134 distinct timings**, ending inside the media instead of past
it. Windows whose output collapses are DROPPED, not merged — 2 of 8 on that
file — because confidently-wrong captions are worse than absent ones. Expect
fewer words than before on noisy material, all of them correctly placed.

**§7 proven** against the failure it exists to prevent: 21 overlays pinned, a
clip extended 2.5s, all 13 stranded overlays detected at exactly +2.50s and put
back, drift zero. Footage trimmed away reports ORPHANED rather than being
parked somewhere plausible.

### Still open

- **§5 second half** — when the target is missed, ask the director for a revised
  selection rather than appending heuristic beats at all.
- **§10 watchdog** — heavy inference still runs in-process and cannot be killed.
- **Asset roles at ingest** — `audioRole` exists and is honoured, but nothing
  sets it automatically yet, so the speech heuristic still carries unknowns.
- **Anchors are not automatic** — ops do not pin new overlays, and nothing calls
  resync after an edit. The machinery works; the wiring into the editor does not
  exist.
- **Everything above is still document-level.** No finished render has been
  reviewed. That remains the largest gap.

### Round 2 — 2026-09-17

| item | state |
|---|---|
| anchors automatic | **done** — `autoAnchor` runs inside `applyOps` |
| `audioRole` at ingest | **done** — set from what is known (sfx, speech); unknown stays unknown |
| §6 watchdog | **partly** — writes fenced, zombies counted; still not killable |

**Anchors are now automatic.** `applyOps` pins a newly added overlay to the
footage under it and drags anchored overlays along when the picture is retimed.
Two rules, and the distinction is the design: an overlay the USER moved is
re-aimed (its anchor is rewritten — dragging it back would make the feature an
obstacle), while a PICTURE change moves everything else that is anchored.
Un-anchored items are never touched, so existing projects are unaffected until
something pins them. Verified through the HTTP path: a card auto-pinned on add,
then followed a clip extension from 12s to 16s with its duration intact.

**`audioRole` is set at analysis** from what is actually known — a library SFX,
or audio that came back with real speech. Instrumentals and silent voice memos
stay unknown rather than guessed, because a wrong role is worse than none, and
unknowns still fall through to the speech guard.

**Watchdog, honestly.** The native call still cannot be killed — that needs the
worker process the audit asked for. What changed: a timed-out job can no longer
WRITE. Transcription is the long call and was the one gap, since by the time it
returns the queue may have re-run the same asset in the slot it vacated, and
the stale result would have silently overwritten the newer one. The queue also
exposes `abandoned` — timed-out work still running outside the concurrency
limit — so "the memory limit is not really a limit" is now visible instead of
being a thing you have to know.

### Still open after round 2

- **Killable inference worker** (§6 proper fix).
- **§5 second half** — ask the director for a revised selection instead of
  appending heuristic beats when the target is missed.
- **No finished render has been reviewed.** Unchanged, and still the largest
  gap: every fix above is verified at the document or API level.
