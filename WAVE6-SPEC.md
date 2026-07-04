# Wave 6 — Preset library, voice-over, editor beauty & smoothness

Goal: match Vyra's preset browser (categorized gallery with real rendered
thumbnails), add voice-over recording, and make the editor feel fast and
polished. Two agents: C (compositions/presets) then/parallel D (web UI/UX +
voice-over + engine bits). C's preset registry is D's data source — C lands the
registry shape first (it's small); D codes against the contract below.

## Preset registry contract (Agent C, packages/compositions)

`src/items/preset-registry.ts`:
```ts
type PresetDef = {
  name: string;                // "boldStatement"
  title: string;               // "Bold Statement"
  category: "text" | "lower-thirds" | "info-cards" | "panels" | "collages" | "misc";
  description: string;         // one-liner for MCP + tooltip
  defaultProps: Record<string, unknown>;
  durationHint: number;        // seconds
  previewFrame: number;        // frame to thumbnail at (representative moment)
  usesAssets?: boolean;        // collages/panels that embed user media
};
export const PRESET_REGISTRY: PresetDef[];
export function renderPreset(name, props, ctx): ReactNode  // existing dispatch, extended
```

## Agent C — presets (packages/compositions/** only)

Extend the 6 existing presets to **~22** across categories. All spring/interpolate
animated, style-aware (project.style fonts/colors as defaults), quality bar =
the Vyra screenshot (these must look DESIGNED, not programmer-art):

- **text**: boldStatement (huge word + small sub, staggered slam-in),
  titleDuo (two headings slide from opposite edges), boldItalicDuo (serif italic
  pair w/ offset reveal), elegantTitleSplit (script heading, small caps sub,
  hairline rule draws in), kineticWords (words pop sequentially), quoteBlock
  (big quotation mark, fading attribution).
- **lower-thirds**: lowerThird (existing, restyle), lowerThirdMinimal (name +
  hairline), lowerThirdBadge (accent chip + name slide), lowerThirdSocial
  (@handle with icon-ish glyph).
- **info-cards**: slideUpPanel (numbered bullet points 01/02/03 sliding up on a
  card — like Vyra's), statCounter (existing count-up, restyle), statRow (3 KPI
  numbers count up together), checklistCard (items tick in sequentially).
- **panels**: sidePanel (third-width card slides in, title+body, optional
  Lyra.AssetImg), framedMedia (user video in a rounded frame w/ caption bar,
  usesAssets), pipCircle (circular PiP of a user video, usesAssets).
- **collages**: photoGrid (2x2 of user images w/ staggered scale-in, usesAssets),
  filmstripRow (3 user media in a row sliding across, usesAssets), splitDuo
  (two user videos side-by-side w/ diagonal divider, usesAssets).
- **misc**: progressBar (existing), endCard (existing, restyle), countdownRing
  (SVG ring + number), confettiBurst (deterministic pseudo-random particles —
  seed from frame math only, NO Math.random at module/render scope... Remotion
  requires determinism: use Remotion's random(seed)).

Rules: deterministic (Remotion `random()` only), fractional-fps safe, all
compile under tsc strict, every preset renders correctly at its previewFrame
(verify a sample of ≥6 via renderStill smoke like Wave 5B did, READ the PNGs,
confirm they look right; fix until they do). Keep `PRESET_NAMES` export in sync.
Export PRESET_REGISTRY from the package index.

## Agent D — web UX + voice-over + engine glue

1. **Preset browser** (replaces the basic Graphics tab): category tab row
   (All/Text/Lower Thirds/Info Cards/Panels/Misc/Collages), grid of cards w/
   **live rendered thumbnails** via `@remotion/player`'s `<Thumbnail>` component
   (composition = a tiny wrapper rendering renderPreset(name, defaultProps) with
   project style; frameToDisplay = previewFrame; lazy-mount thumbnails with
   IntersectionObserver; memo aggressively). Card hover = subtle lift + play a
   short scrub? (skip scrub if heavy — hover lift is enough). Click = add at
   playhead with durationHint. usesAssets presets: after add, Inspector shows
   asset pickers (dropdown of project image/video assets) for each assetRef prop.
2. **Right icon rail** (Vyra-style): vertical rail on the right edge of the
   editor: Text (adds title), Graphics (opens preset browser), Captions (opens
   caption quick-add: runs addCaptions REST equivalent via ops on assets w/
   transcripts... if no transcript yet show hint), Layouts (DISABLED w/ "soon"
   tooltip), Effects (focuses Inspector effects section), Media (focuses asset
   panel), Audio/Music (focuses audio assets), **Voice Over** (see 3), Resize
   (existing canvas dropdown relocated). Left panel keeps Footage/Reference/
   Transcript tabs; Graphics moves into the rail-opened modal/drawer.
3. **Voice-over recording**: rail button → drawer: mic picker (enumerateDevices),
   record/stop with elapsed timer + live level meter (WebAudio AnalyserNode),
   preview playback, "Add to timeline" → uploads WebM/Opus blob as asset via
   existing multipart endpoint (engine: ensure .webm/.opus audio kind detection —
   tiny additive change to media/assets.ts detectKind if missing + ffmpeg
   waveform pipeline handles webm: verify, it's ffmpeg so yes) and places an
   audio item at the playhead when ready. Transcription pipeline picks it up
   automatically (existing hook).
4. **Smoothness & beauty pass** (measurable, not vibes):
   - Playhead updates must not re-render clips: audit zustand selectors;
     playhead line + time readout in isolated components; clips use shallow/
     memo selectors keyed by item identity.
   - Drags: pointer-move math in refs + rAF, commit op on pointerup only
     (optimistic local patch during drag is OK if cheap); no layout thrash
     (transform: translateX not left where possible).
   - Timeline virtualization not needed at personal scale — but avoid rendering
     waveform/filmstrip re-fetches on every state change (cache by URL).
   - Micro-polish: consistent 8px spacing grid, hover/active states everywhere,
     150ms ease transitions, focus rings, custom scrollbars, snap guides
     (vertical line flash when snapping), selection glow on clips, skeleton
     loaders for assets, empty states with helpful copy, toast on every
     long-running action (upload/analysis/export) with progress where known.
   - Keyboard: add J/K/L shuttle, Home/End, +/- zoom.
5. **MCP**: `browsePresets` tool (returns PRESET_REGISTRY info by category) —
   goes in engine mcp/tools.ts; update addMotionGraphic description to mention
   categories + usesAssets props. (Engine scope for D: mcp/tools.ts additive,
   media/assets.ts detectKind additive ONLY.)

## Scopes & rules

- Agent C: packages/compositions/** only. Agent D: apps/web/** + the two small
  engine additive changes above. No installs, no commits. Ports: C renders on
  3406; D tests engine 3407 / web 3003.
- Both: tsc clean, web build green, timeline tests untouched/green.
- D acceptance: preset browser shows all categories w/ real thumbnails; VO
  records + lands on timeline (verify with a scripted fake-audio if headless mic
  unavailable — at minimum verify the upload path with a pre-made webm and the
  UI code paths compile/render); rail navigates; no console errors on editor load.
