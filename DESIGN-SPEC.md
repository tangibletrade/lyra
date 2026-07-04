# Lyra Design System — "Darkroom Instrument" (Wave 11)

The visual identity for the Lyra editor. Two agents execute: A (design system +
reskin), then B (UX mechanics). This spec is LAW; deviations need a reason in
the report.

## Concept

Video editors work in dark rooms where the **canvas is the light source**.
Lyra's chrome is a precision instrument around that light: quiet, machined,
legible at a glance — like a camera body or a broadcast scope, not a website.
The current look (zinc surfaces + violet accent + rounded-lg everywhere) is the
generic AI-tool template; replace it with a considered identity drawn from the
craft's own world: waveform monitors, timecode, tungsten practicals.

Single-theme by design: a video editor commits to dark so the canvas reads
neutrally. This is a deliberate choice, not an omission (the marketing/README
side may go light later; the tool is dark).

## Tokens (CSS custom properties on :root; Tailwind reads from these)

Color — neutrals are warm-black with a faint green-cool bias (chosen, not
inherited); ONE instrument accent; semantic colors are separate; violet is
RESERVED for the AI/Claude presence only.

```
--bg-0: #0B0D0C     /* app ground — warm black, faint green bias */
--bg-1: #111514     /* panels */
--bg-2: #181D1B     /* raised: cards, inputs, timeline lanes */
--bg-3: #222927     /* hover/active raised */
--line-0: #262D2A   /* hairlines */
--line-1: #37403C   /* strong borders, focus ring base */
--ink-0: #E8ECEA    /* primary text */
--ink-1: #A8B3AE    /* secondary */
--ink-2: #6C7772    /* muted/disabled */
--accent: #46D48C   /* "phosphor" — scope-green signal. Interactive/brand */
--accent-ink: #0A2C1B  /* text on accent fills */
--accent-dim: #2A5C43  /* accent borders/quiet states */
--ai: #9D8CFF       /* Claude presence, chat, agent activity — ONLY that */
--danger: #E5564C  --warn: #E0A93E  --info: #5BA8E0  /* semantic, not accent */
--sel: #46D48C33    /* selection washes */
```

Type — instrument-grade, not Inter-default:
- **UI face: "IBM Plex Sans"** (400/500/600) — labels, controls, copy.
- **Data face: "IBM Plex Mono"** (400/500) — timecode, durations, frame
  numbers, coordinates, all tabular figures (`font-variant-numeric:
  tabular-nums` everywhere digits align). Timecode is a signature element:
  Plex Mono 500, letter-spacing 0.02em.
- Self-host via `next/font` (google source, self-hosted at build) or
  @fontsource files — no runtime CDN. Fallback stacks defined.
- Scale: 11 (micro labels, uppercase +0.06em tracking), 12.5 (UI default),
  14 (emphasis/inputs), 16/20/28 (headings, `text-wrap: balance`). No text
  below 11px.

Shape & depth:
- Radii: 4px controls, 6px cards/panels, 10px modals, full for pills. Kill the
  everything-rounded-lg look; clips on the timeline get 3px (they're material,
  not buttons).
- Depth comes from **ground steps (bg-0→3) + hairlines**, not drop shadows.
  One shadow tier only for floating layers (menus/modals):
  `0 8px 24px rgb(0 0 0 / .45)`.
- Focus: 1.5px `--accent` ring outside a 1px `--line-1` border,
  `:focus-visible` only.

Motion: 120ms ease-out for state changes, 200ms for panels/drawers;
`prefers-reduced-motion` collapses all to instant. No springy UI chrome —
save motion for the canvas content. One orchestrated moment allowed: the
project-open sequence (panels settle in 250ms staggered 40ms).

## Application rules (Agent A)

1. **Tokens first**: `app/globals.css` defines all tokens; `tailwind.config`
   maps semantic names (bg-panel, ink-muted, accent…) to the vars. Components
   use semantic classes only — no raw hex/zinc/violet classes anywhere
   (`grep -r "violet\|zinc-" apps/web` should end near zero; violet only via
   `--ai` tokens).
2. **Timeline is the hero instrument**: ruler = Plex Mono micro labels on
   hairline ticks; playhead = 1px accent line with a small solid grab handle;
   clips = 3px radius slabs with kind-tinted headers (video: neutral +
   filmstrip, audio: waveform in `--accent-dim`, captions/text: ink chip,
   MG: `--ai`-tinted only if agent-generated else neutral); selection = 1.5px
   accent inset + `--sel` wash (kill glow-blur); snap guide = 1px accent flash.
   Track headers get a fixed 44px rail (see Agent B) — style it like a mixer
   edge.
3. **Panels**: bg-1 with hairline dividers; uppercase micro-labels for section
   heads; 8px spacing grid throughout (4/8/12/16/24); inputs bg-2 with inner
   hairline, mono for numeric fields with unit suffixes (px, s, %).
4. **State encoded in form**: processing = pulsing hairline underline (not
   spinners everywhere); ready = no badge (quiet default); error = danger
   stripe on the card edge + message. Export progress = thin accent bar under
   the TopBar (global), plus the dialog.
5. **AI presence**: everything Claude does stays in `--ai` violet — chat
   accents, ghost cursor, activity feed, spotlights, "Claude is editing" chip,
   agent-generated trending presets. Nothing else may use it. This is the one
   place personality is spent; keep it quiet elsewhere.
6. **Copy pass**: controls say what they do ("Export MP4", toast "Exported —
   Open file"); errors say what to fix; empty states teach one thing each
   ("Drop footage here — or ask Claude to search your library"). No jargon
   (`asset` → "media" in user-facing copy; keep IDs in tooltips).
7. **Both pages**: project grid + wizard get the same identity (the wizard's
   preview cards are a good place for the one bold moment); thumbnail studio
   and all drawers/dialogs/pickers reskinned to tokens; scrollbars, toasts
   (sonner theme), tooltips, focus states all tokenized.
8. Preview stage: pure black (#000) letterbox behind the canvas — the chrome's
   warm black must never contaminate color judgment on the image.

## UX mechanics (Agent B — after A lands)

1. **Command palette** (Ctrl+K): actions (split, export, add text, open
   thumbnail studio, save checkpoint…), preset/asset search, project switch;
   fuzzy match; shortcut hints in results; recent-first.
2. **Context menus** (right-click): clip (split at playhead, duplicate,
   delete, mute, speed…, copy properties), track lane (add track, paste),
   asset card (add at playhead, mark reference, remove bg, delete), canvas
   item (arrange z, mask, effects).
3. **Track header rail** (44px): kind icon, name, per-track mute/solo (audio)
   or hide (video), lock. Wire mute/hide/lock through existing ops
   (editItemProperties per item is wrong — add track-level fields to the
   timeline schema via a tiny additive op if needed; keep it minimal).
4. **Panel splitters**: draggable resize between left panel / preview /
   inspector, and timeline height; persisted in localStorage; double-click
   resets.
5. **Tooltips everywhere** with shortcut hints; a "?" shortcuts overlay
   listing all bindings (grouped: playback, editing, tools).
6. **Inspector reorganization**: sticky header naming the selection (type icon
   + label + timecode range, mono); collapsible sections (Transform, Audio,
   Effects, Keyframes, Mask, Item-specific) remembering open state; multi-select
   shows shared ops (align, delete) instead of blank.
7. **Timeline QoL**: hover timecode ghost on the ruler; alt-drag to duplicate;
   edge auto-scroll while dragging; ripple-delete option (shift+Del closes the
   gap via existing moveItem batch); marquee multi-select on empty lane space.
8. **First-run onboarding**: three dismissible hint cards (drop media / press
   Ctrl+K / connect Claude) shown once (localStorage), plus a "Starter tour"
   entry in the help menu.

## Acceptance (both agents)

tsc + build green; no console errors; before/after screenshots impossible
headless — instead each agent must render the key screens via the dev server
and `captureFrame`-style DOM checks where feasible, and describe the result
against this spec section by section. Grep-checks: no `violet-`/`zinc-` raw
classes outside the ai-token mapping; tabular-nums on all numeric readouts;
focus-visible ring present on every interactive element type.
