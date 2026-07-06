# Design v2.1 — BOLD depth pass (fix the timid v2)

## The verdict on v2 (be honest)
v2 moved token values but the result is WASHED OUT and FLAT. Real problems, from
a screenshot of a populated project:
1. **No elevation hierarchy** — app ground, panels, timeline, top bar all read as
   nearly the same dark. Nothing feels layered. This is the #1 failure.
2. **Top bar = flat web nav** — a row of same-weight text buttons. Palmier's
   toolbar has GROUPING, segmented controls, and clear primary actions.
3. **Accent nearly invisible** — green almost never appears; the UI reads grey.
4. **Density over-eased into sparse/cheap** — vast empty preview + inspector dead
   space with no structure to fill or frame it.
5. **Panels bleed into each other** — weak borders + near-equal grounds = no
   crisp separation between sidebar / stage / inspector / timeline.

## Mandate: BE BOLDER. Premium = confident depth + structure + restraint-with-punch.

### 1. Real elevation ladder (make grounds visibly step)
Widen the value gaps so hierarchy is OBVIOUS at a glance:
```
--bg-0:#0E0F13   /* app ground / gutters — darkest */
--bg-1:#15171C   /* timeline + secondary panels */
--bg-2:#1B1E24   /* left/right panels (sidebars) — clearly lighter than stage gutter */
--bg-3:#242830   /* cards, inputs, raised rows */
--bg-4:#2E333D   /* hover/active raised */
--bg-float:#31363F
```
Sidebars sit ABOVE the stage gutter (which frames the black preview). Every
panel edge gets a crisp `--line-1` (#ffffff1f) hairline PLUS the hi-edge top
highlight. You should be able to see exactly where each region begins.

### 2. Toolbar restructure (the top bar is the face of the app)
- Group into visually distinct clusters separated by real dividers: [back |
  project name+meta] · [format · style · mode segmented pills] · [Follow-Claude
  toggle] · [status] · [tool buttons: Article/Thumbnail/Comments/Share] ·
  [Save Template] · [Connect Claude] · [**Export MP4** — the one bold primary].
- Format/Style/Mode become **segmented-control pills** (macOS style: grouped in
  one rounded container with dividers, active segment filled), not 3 loose cards.
- Give the toolbar its own slightly-raised surface (bg-2 + bottom hi-edge +
  subtle shadow) so it reads as a distinct bar, taller (h-52px), with real
  padding. Icon+label buttons get hover fills.
- Export MP4 = confident filled accent gradient, the clear primary.

### 3. Make the accent EARN its keep (confident, still tasteful)
- Active tab (Footage), active tool-rail icon, playhead, selection, primary
  button, focus, in/out points, the Follow-Claude active state — all wear a
  CONFIDENT phosphor, not a faint tint. Use filled accent (not just soft halo)
  on the single most-important active element per region.
- Keep violet EXCLUSIVE to Claude. Keep semantic colors separate.
- Rule of thumb: on any given screen the eye should find green in ~3-5 places,
  not zero. Right now it's ~zero.

### 4. Structure the empty/sparse zones
- **Inspector empty state**: instead of one centered grey line in a void, show a
  proper empty state — an icon, "Nothing selected", and a short hint, vertically
  centered in a bordered inset — so the panel reads intentional, not unfinished.
- **Preview letterbox**: frame the black stage with a subtle inset border/ring on
  the gutter so the video area reads as a "monitor," not a hole. Add faint corner
  ticks or a thin frame (broadcast-monitor cue) — tasteful.
- Tighten panel widths slightly (left 264, inspector 300) so the stage dominates
  and dead space shrinks.

### 5. Timeline polish (already capsules — push further)
- Track header rail: give it bg-1 with a clear right divider and the kind icons
  in a tidy column; the ruler sits on bg-1 with crisp ticks.
- Clip capsules: keep spines, but add a subtle top-sheen and a clear 1px border
  so adjacent clips separate; selected clip = filled accent-soft + 1.5px accent
  border + the spine brightens. Playhead: bright accent line + glow head that
  clearly stands out against clips.
- Alternate track-lane background tint (odd/even) very subtly so lanes read.

### 6. Depth via shadow, used sparingly but real
Panels and the toolbar cast a soft shadow onto the ground; drawers/dialogs/menus
float clearly (stronger shadow + blur backdrop). Cards in the inspector have a
real raised feel. Don't be shy — one confident shadow tier for panels, one
stronger for floats.

## Execution
- apps/web ONLY, presentation only, no logic/engine/packages. No new deps
  (system-ui stack stays). No commits.
- Rework globals.css tokens (the ladder above) + utilities; then ACTUALLY
  restructure TopBar.tsx into grouped clusters + segmented pills (this is
  structural, not just classes), Inspector empty-state, PreviewPanel monitor
  frame, panel borders/shadows, timeline lane tints + clip borders.
- Keep our identity (phosphor, Plex Mono timecode, violet=Claude, pure-black
  stage). Don't reintroduce raw palette classes.

## Acceptance — verify on a POPULATED project (v2's mistake was an empty one)
Boot engine+web, create a scratch project, and SEED IT (via ops/batch) with a
real spread: at least one video asset (generate an mp4 with ffmpeg-static +
upload so a filmstrip clip + inspector-with-selection render), 3-4 text/shape/
caption clips across tracks, an audio clip. Then screenshot via headless Chrome
(chrome.exe path in repo notes) with a clip SELECTED (so the inspector is
populated — drive a click via CDP or set selection through the store if exposed;
if you cannot select, at minimum seed enough that the timeline is full and shoot
the populated timeline + toolbar). READ the PNGs. CRITIQUE against problems 1-6
above — specifically: can you SEE the elevation ladder? does the toolbar read as
grouped clusters? is green visible in 3+ places? is the inspector empty-state
intentional? ITERATE at least 3 times until it reads genuinely premium, like a
shipped native pro app. Put shots in a temp dir in-repo, READ them, delete after,
kill servers, delete scratch project.

Return: the token ladder, the TopBar restructure described, before/after per
problem 1-6 with what the FINAL screenshots showed, build/tsc/grep results, and
an honest "great vs still-weak" list.
