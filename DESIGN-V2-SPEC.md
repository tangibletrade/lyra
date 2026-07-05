# Design v2 — "Native Studio" (Palmier-inspired, not a copy)

## Why v2

v1 ("Darkroom Instrument") is good but reads as a *dark-themed web app*. Palmier
reads as a *native macOS pro tool* (Swift/SwiftUI/AppKit on macOS Tahoe): calmer,
softer, more spatial, less "terminal instrument." We keep our identity's bones
(one accent, mono timecode, dark) but re-tune the surface language toward that
native-desktop refinement. NOT a clone — we keep phosphor-green + AI-violet;
Palmier trends blue/neutral. The goal is the *feel*: quiet, tactile, spatial.

## What Palmier does that we adopt (the feel, not the pixels)

1. **Softer, lighter-dark surfaces with real elevation.** Palmier/macOS uses
   layered translucent-feeling panels, not flat near-black. Move our grounds UP
   a few stops (less pure-black chrome), add subtle top-edge highlight hairlines
   (1px inner light line) so panels feel raised like AppKit material. Keep the
   preview stage pure black (only the stage).
2. **Rounded, tactile controls.** macOS controls are pill/rounded-rect with soft
   fills and gentle press states. Increase our control radius (4→7px), give
   buttons a subtle gradient/inner-shadow "pressable" quality, larger hit areas,
   generous padding. Less hairline-severe, more cushioned.
3. **Vibrancy accents, not neon.** Palmier's accent is a saturated-but-soft
   system-blue-like fill on active elements with a faint glow/tint bleed. Keep
   OUR phosphor green but soften it: use it as a *filled* active state with a
   low-alpha tint halo (not a hard 1px line), and a muted resting state. Selection
   = soft accent-tinted fill, not a sharp inset.
4. **Sidebar/inspector as grouped "cards" with headers**, macOS System-Settings
   style: rounded section cards inside panels, SF-like section headers, spacious
   rows with label-left / control-right alignment. Our inspector sections become
   soft cards, not flat dividers.
5. **Traffic-light spatial calm.** More whitespace, larger touch targets,
   fewer visible borders (rely on ground steps + soft shadows for separation),
   a gentle 8→10px grid. Reduce visual density ~15%.
6. **Timeline: rounded clip capsules with soft inner gradient + a thin colored
   spine per kind** (Palmier's clips look like soft capsules, not sharp slabs).
   Waveforms/filmstrips inside a rounded-clip mask. Playhead gets a soft glow
   head. Track headers as a clean sidebar column (not a severe 44px mixer edge —
   widen slightly, soften).

## Typography

Keep IBM Plex Mono for timecode/data (our signature — Palmier likely uses
SF Mono; Plex Mono is our distinct equivalent). For UI, shift from Plex Sans to
a more macOS-neutral humanist: **"Inter"** is too generic/AI-default; use
**"IBM Plex Sans" at a lighter weight tuning** OR adopt **system-ui first**
(`-apple-system, BlinkMacSystemFont, "SF Pro Text"`) so on the user's Mac it
literally renders in SF (native feel), falling back to Plex Sans elsewhere.
Choose: **system-ui-first stack** — this is the single biggest "native" cue and
free. Tune weights lighter (400/500 body, 600 only for emphasis), slightly more
letter-spacing on labels, larger base size (13→13.5).

## Tokens v2 (edit globals.css + tailwind.config)

Grounds move up (softer dark, faint cool-neutral not green-black):
```
--bg-0: #16181D   /* app ground — soft charcoal, cool-neutral */
--bg-1: #1C1F26   /* panels */
--bg-2: #232730   /* raised cards, inputs */
--bg-3: #2C313C   /* hover/active */
--bg-float: #2A2F3A /* menus/popovers, with soft shadow + top highlight */
--line-0: #ffffff0d /* hairlines = low-alpha WHITE (macOS style), not solid grey */
--line-1: #ffffff1a
--hi-edge: #ffffff14 /* 1px inner top highlight on raised surfaces */
--ink-0: #EDEFF2  --ink-1: #A9B0BD  --ink-2: #6B7280
--accent: #3DD6A0      /* phosphor, slightly softer/cooler than v1's #46d48c */
--accent-soft: #3dd6a022  /* tint halo / active fills */
--accent-ink: #04120C
--ai: #A78BFA  --ai-soft: #a78bfa22   /* Claude — softer violet */
--danger:#F0625A --warn:#E6B450 --info:#5BA8E0
--radius-control: 7px  --radius-card: 12px  --radius-clip: 6px  --radius-modal: 16px
--shadow-raise: 0 1px 0 var(--hi-edge) inset, 0 1px 2px #0006
--shadow-float: 0 8px 30px #0009, 0 1px 0 var(--hi-edge) inset
--ease: cubic-bezier(.2,.8,.2,1)  /* macOS-y spring-ish ease */
```
Semantic Tailwind names keep their old spellings (bg-0..3, panel, accent, ink-*,
ai) so component classes mostly DON'T change — only the token *values* + a few
new utilities (hi-edge highlight, accent-soft fills, card radius). This keeps the
diff surface-level and low-risk.

## Execution rules (one agent, apps/web only)

- Edit `globals.css` tokens + add utilities (`.surface-raise` = bg + hi-edge
  inset + shadow-raise; `.card` = bg-2 + radius-card + raise; `.pill-accent`
  active fill = accent-soft bg + accent text/border-soft). Update
  `tailwind.config` values + radii + fontFamily (system-ui-first).
- Sweep components to the softer language: buttons (rounded, cushioned, press
  state), inspector sections → cards with headers, panels get hi-edge + slightly
  lifted grounds, timeline clips → rounded capsules w/ kind spine + soft inner
  gradient + glow playhead, selection → accent-soft fill, drawers/dialogs →
  radius-modal + shadow-float + hi-edge, scrollbars slimmer/softer, focus ring
  → accent-soft 2px glow not hard line.
- Preview stage stays pure #000. AI-violet stays exclusive to Claude surfaces.
- Reduce density ~15%: bump paddings/gaps one step on panels, toolbars, rows.
- Motion: use `--ease`, 140/220ms; keep prefers-reduced-motion. Add gentle
  hover-lift on cards/clips (translateY(-1px)+shadow) — tasteful, not bouncy.
- DO NOT touch engine/packages/logic. Pure presentation. No new deps (system-ui
  needs no font load; keep Plex Mono + Plex Sans fallback already installed).

## Acceptance

- `npm run build -w web` green; tsc clean; no raw palette classes reintroduced.
- Screenshot the editor + project list + one drawer (chat or inspector) via
  headless Chrome (chrome.exe at "C:/Program Files/Google/Chrome/Application")
  against a live dev server on a scratch project; READ the PNGs; iterate until it
  genuinely reads as a refined native-desktop tool (soft raised panels, rounded
  cushioned controls, calm spacing, glow-head playhead, card-style inspector) —
  NOT a flat dark web app. Put shots in a temp dir, delete after, kill servers,
  delete the scratch project.
- Report before/after description of each surface + paste the final token block.
