# Wave 10 — Agent presence: visualize Claude editing live

Runs AFTER Wave 8 (TopBar/Timeline files settle). One agent (J).

## Engine (small, additive)

- `applyOps` accepts optional `source: {kind: "ui"|"mcp"|"chat", label?: string}`
  from callers (REST ops route passes "ui"; MCP tool layer passes "mcp" with
  the tool name as label; chat loop passes "chat"). Include in the WS
  `project:update` payload: `{source, ops: [{op, itemIds}]}` (itemIds =
  affected item ids per op — the ops layer mostly knows them; best-effort).
- Same enrichment on undo/redo/restore broadcasts (source kind "ui" unless
  triggered via MCP tools).

## Web — the presence layer

All under a master toggle in TopBar: sparkle icon "Follow Claude" (default ON;
persisted in localStorage). When an update arrives with source.kind mcp|chat:

1. **Claude chip**: TopBar shows an animated "● Claude is editing…" chip
   (violet pulse) that appears on first agent op and fades 3s after the last.
2. **Item spotlight**: affected clips flash a violet glow ring (600ms ease-out,
   stacking-safe) in the Timeline; if the item is a canvas-visible type, a
   matching outline pulses on the Preview at its bounding box.
3. **Ghost cursor**: a small labeled cursor ("Claude ✦") that ANIMATES (150ms
   spring) from its previous position to the centroid of the affected clip(s)
   in timeline space, lingers, fades after idle 4s. Pure divs, no library.
4. **Auto-follow camera**: if the edited region is outside the current timeline
   scroll/zoom viewport, smoothly scroll it into view (never change zoom);
   if an added/edited item's time range doesn't contain the playhead, DON'T
   move the playhead (user owns it) — instead flash the ruler segment.
5. **Activity feed**: collapsible ticker (bottom-left, above timeline): last ~8
   agent actions as compact rows "✂ split video_1_2 at 3.0s", "＋ added 3
   captions", derived from op names + a tiny op→friendly-verb map; click a row
   → select + scroll to those items. Feed also captures export events.
6. **Interaction safety**: while the user is mid-drag, suppress auto-scroll
   (queue the spotlight only). Presence layer is render-cheap: portal
   components subscribed to a small zustand slice; zero cost when idle or
   toggled off.

## Verify

Engine: unit-ish curl test that WS payload now carries source+ops (ui + a
scripted MCP call). Web: build green; runtime smoke with a scripted MCP session
(reuse an MCP client script: addText → splitItem → writeEffects) while watching
via a headless capture? Visual runtime check is hard headless — at minimum:
attach a ws client asserting enriched payloads; run web dev and verify no
console errors with the presence layer active during the scripted session; code
review the animation paths. Keep everything tsc-clean. No installs, no commits.
Ports: engine 3410 / web 3006.
