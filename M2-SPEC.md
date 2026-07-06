# M2 — Layout DSL + lightweight agent router (Moda-inspired, 80/20)

Two parts. Layout DSL is the high-value/low-risk core; the agent router is the
light version of Moda's multi-agent split (route to specialized prompts/toolsets
without destabilizing the working chat loop — full multi-agent is a v2).

## Part A — Layout DSL (the real win)

Give the agent + presets a higher-level POSITIONING vocabulary instead of raw x/y
pixels — "Flexbox for LLMs" per Moda. Today addText/addShape/motion-graphics take
absolute transform x/y; agents must know canvas dims and do math. Add named
anchors resolved server-side to the actual canvas.

`packages/timeline/src/layout.ts` (new, pure): `resolveLayout(spec, canvas, box?) →
{x,y}` where spec is a `LayoutAnchor`:
- Named zones: `top-left|top|top-right|left|center|right|bottom-left|bottom|
  bottom-right`, plus creator-specific: `lower-third`, `upper-third`,
  `title-safe` (centered within platform title-safe rect), `safe-zone-centered`
  (centered avoiding TikTok/IG action-rail + caption band — reuse the
  preview-overlays occlusion rects from Wave 8G), `thumb-focus`.
- Optional `{ inset: number|{x,y}, offset:{x,y} }` for nudging.
- Resolves against canvas w/h AND the item's own box when known (so "bottom"
  means the item sits ABOVE the bottom edge, not overflowing).

Wire-in (additive, back-compatible — raw x/y still works):
- `addText`/`addShape`/`addMotionGraphic`/`addCaptions` MCP + REST accept an
  optional `anchor: LayoutAnchor` (mutually exclusive-ish with explicit
  transform.x/y; anchor resolves to x/y at add-time). Document in tool
  descriptions so the agent prefers anchors ("place the title at `lower-third`"
  not "x:100,y:1600").
- A `layoutItem` MCP tool + `setLayout` op to re-anchor an existing item.
- getAgentOverview: teach the anchor vocabulary + when to use it (esp. safe-zone
  anchors for vertical/social so text never lands under the like button — ties to
  the Wave 8G collision system).
- Compositions: nothing required (anchors resolve to x/y which render as today),
  but expose the occlusion rects to the engine layout resolver (share the data
  from preview-overlays/platforms.ts — move the rect table to a shared
  location importable by both engine and web, or duplicate the small constant).

## Part B — Lightweight agent router (light multi-agent)

Not a full multi-agent rebuild. Add a router that, per chat request, picks a
"mode" and gives the SAME chat loop a specialized system-prompt + a focused tool
subset. Cheap, reversible, most of the benefit.

`src/chat/router.ts`:
- Modes: `edit` (default — full toolset, current behavior), `research` (search/
  stock/b-roll/transcript tools + a "find & fetch" prompt), `brand` (brand-kit
  ingest/apply + persona tools + a "make it on-brand" prompt), `design` (layout/
  motion-graphic/caption tools + a "compose the frame" prompt).
- Route by: explicit `mode` param on the chat request if given, else a fast
  heuristic on the user's message (keywords: "find/search/b-roll"→research,
  "brand/logo/on-brand/got2eat"→brand, "layout/title/caption/lower third/
  position"→design, else edit). Keep it a simple keyword scorer — NO extra LLM
  call to route (speed).
- Each mode = {systemPromptAddon, allowedToolNames?}. The chat loop already
  builds tool defs; filter to the mode's subset when set (edit = all). Inject the
  mode's prompt addon after the persona/brand blocks.
- Surface the active mode in the SSE stream (an event) so the web chat can show a
  small "research mode" chip. Web: a mode selector in the chat drawer (Auto /
  Edit / Research / Brand / Design), default Auto (heuristic).
- This is additive to chat/config + chat/loop; do not break the existing loop
  (edit mode == today). No new agent processes.

## Rules
- apps/engine (chat/router.ts, layout wiring in mcp tools + ops-registry),
  packages/timeline (layout.ts + setLayout op + tests), apps/web (chat mode
  selector, optional anchor use in any add UI). No new deps. No commits.
- Run `npm run verify` (full) before done — must be 7/7 incl isolation 31/31.

## Verify
- Layout: `resolveLayout` unit tests (each named zone → expected x/y for a
  1080x1920 canvas + a known item box; safe-zone-centered avoids the IG action
  rail rect; back-compat: no anchor → unchanged). addText with `anchor:
  "lower-third"` on a vertical project → item x/y matches the resolver (assert);
  captureFrame READ shows the text in the lower third, clear of the bottom band.
- Router: unit-test the heuristic (5 sample messages → expected mode); a chat
  request with `mode:"research"` (stubbed model) → only research tools offered +
  the research prompt present (assert); default heuristic routes a "find b-roll"
  message to research. SSE emits the mode.
- `npm run verify` 7/7.

Return: the anchor vocabulary + resolver approach, the router modes + heuristic,
where each wired in, verify board + captureFrame finding, files, honest gaps.
