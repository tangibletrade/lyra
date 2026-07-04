# Wave 9 — Trending presets automation ("viral format scout")

Runs AFTER Waves 5-7 (needs: dynamic-MG runtime [5B], preset browser [6D],
LLM client + settings [7E]). One agent (I).

## Concept

A recurring engine job uses the configured LLM (Anthropic BYOK, with the
`web_search` server tool when available) to scout currently-viral short-form
visual formats (caption styles, hook cards, meme layouts, stat reveals,
POV titles, etc.), then AUTHORS each as a dynamic-MG preset (TSX code via the
Wave-5B code contract), validates it compiles + renders, and adds it to a
"Trending" category in the preset browser. Presets are data, not builds.

## Engine (`src/trends/`)

- `community_presets` table: id `tp_<nanoid>`, name, title, category
  ("trending"), description, source_note (what trend it's based on, date),
  code TEXT, default_props TEXT, duration_hint, preview_frame, status
  ("active"|"archived"), created_at.
- Scout job `runTrendScout()`:
  1. LLM call (model from chat settings; include Anthropic `web_search` tool if
     the API key is set — degrade to knowledge-only prompt if search tool
     errors): "Identify 5 short-form video graphic/caption formats currently
     popular on TikTok/Reels/Shorts (with a one-line why-it-works each)."
  2. For each: second LLM call generating preset TSX per the dynamic-MG code
     contract (give it the contract doc + 2 example presets + the project-style
     integration rules + determinism rules [Remotion random() only]). Ask for
     title/description/defaultProps/durationHint/previewFrame as JSON alongside.
  3. Validate: `compileMotionGraphic(code)` (exported by @lyra/compositions)
     must compile; then `renderDocStill` a 1-item doc at previewFrame →
     must produce a PNG >5KB. Reject failures (retry once with the error fed
     back to the LLM, then skip).
  4. Dedup by title similarity vs existing active community presets; insert
     new ones; archive (not delete) trending presets older than 60 days;
     cap 24 active.
  5. Log a summary row; broadcast WS `presets:update`.
- Scheduling: on engine boot + every 24h, check settings `trendScout.lastRun`;
  run if >7 days (configurable `trendScout.intervalDays`, `trendScout.enabled`
  default true-if-API-key-set). Also `POST /api/trends/refresh` (manual) and
  status GET. NEVER blocks boot; runs on the AI queue.
- REST: `GET /api/presets/community` (active list incl. code), CRUD delete/
  archive. MCP tools: `refreshTrendingPresets`, and `browsePresets` gains the
  trending category (merge community presets into its response with a
  `source: "trending"` flag).

## Web

- Preset browser: "Trending" tab (flame icon) listing community presets with
  the same live Thumbnail rendering (they're code — render via the dynamic-MG
  path with defaultProps), source_note + date on the card, "Refresh trends"
  button (calls manual refresh; toast with how many were added), per-card ⋯ menu
  (archive). Clicking adds to timeline as a motionGraphic item with `code`
  COPIED onto the item (so timeline items never break if the preset is later
  archived).
- Settings dialog (reuse chat settings): trend scout enable/interval.
- Empty/no-API-key state: tab shows "Connect an Anthropic API key in chat
  settings to enable the trend scout" + docs link.

## Safety/validation rules

- Generated code runs in the existing sandboxed require-whitelist runtime
  (react/remotion only) — no new surface. Still: cap code size 20KB, reject
  code containing `fetch(`, `XMLHttpRequest`, `import(`, `eval(`, `document.`,
  `window.` (string screen; the runtime blocks them anyway).
- Every stored preset must have passed compile + render validation.
- All LLM usage goes through the Wave-7 client (respects model/key settings).

## Verify

With no API key: manual refresh returns NOT_CONFIGURED cleanly; tab shows setup
state. With a stub LLM (inject fake client returning 2 canned preset JSONs, one
valid one broken): valid one lands in DB + renders in browser thumbnail path +
broken one rejected with logged reason; dedup on second run; archive/cap logic
unit-tested. tsc/build green. If a real key is present in env, one real
end-to-end scout run (assert ≥1 preset created and visually verify its PNG).
