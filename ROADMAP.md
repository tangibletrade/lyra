# Lyra Roadmap

Living index of what's shipped and what's planned. Spec files hold the detail.

## Shipped (on `main`, pushed to github.com/tangibletrade/lyra)
- **Core editor + engine** — timeline doc, Remotion render, MP4 export, MCP (55+ tools),
  local AI (Whisper/CLIP/diarization), semantic search. (waves 0–4, ARCHITECTURE.md)
- **Editor features** — motion-graphic presets (26) + dynamic code MGs, captions,
  masks, keyframes, transitions, undo/redo, checkpoints/history, voice-over,
  recorder, save-as-template. (waves 5–7, 11B, 16)
- **AI/creator** — in-app chat copilot, Claude presence layer, thumbnail studio,
  platform preview overlays, article writer, trend scout, b-roll suggestions,
  auto-ducking + audio cleanup, beat sync, auto-reframe, review links,
  personas + meme toolkit, **Clip Farm**, export matrix, stock media. (waves 8–18)
- **Design** — "Native Studio" v2.1 identity (DESIGN-SPEC / v2 / v2.1). Screenshot-verified.
- **Hosting H1** — multi-user auth + per-user ownership + strict isolation
  (31/31 isolation test), `LYRA_CLOUD` dual-mode. (HOSTING-SPEC.md)

## In progress
- **Hosting H2–H4** — per-user AI keys + MCP tokens; login/signup web UI + cloud
  gating; Docker cloud compose + Caddy + DEPLOY.md; deploy to GCP VM alongside
  Hermes/OpenClaw. (HOSTING-SPEC.md)

## Planned — near term (after hosting)
- **Deferred verification** — real 2-voice diarization end-to-end; live recorder
  mic path (both verified structurally, not with live hardware yet).
- **Generative timeline (Palmier-inspired)** — waves 19–22 (PALMIER-PLAN.md):
  generate image/video/audio AS timeline clips (BYOK providers); first/last-frame
  + reference-image control; "every clip remembers how it was made" provenance +
  regenerate/variations/edit-prompt-rerun; NLE export (Premiere/DaVinci XML + EDL);
  generation-first media panel.

## Planned — Moda-inspired (later; from moda.app architecture)
Ref: langchain.com/blog/how-moda-builds-production-grade-ai-design-agents-with-deep-agents
- **Brand Kit (HIGH value — esp. got2eat)** — upgrade personas into real brand kits:
  ingest logo, exact brand colors, fonts, and voice from a URL / Instagram / brand
  book (a "Brand Kit Agent" like Moda's), then auto-apply across every clip,
  caption, thumbnail, and generated asset. Turns "styled" output into genuinely
  "on-brand" output. Build as a `brandKit` field on personas + an ingestion tool.
- **Multi-agent split** — formalize distinct specialized agents (design/edit agent,
  research agent that fetches+stores external content per-user, brand agent)
  instead of one generalist chat agent. Lyra already has the shape (farm pipeline,
  trend scout are non-chat agents); make it explicit once the chat agent feels
  overloaded.
- **Layout DSL** — higher-level layout vocabulary for the agent ("lower-third",
  "safe-zone-centered", "grid-2x2") instead of raw x/y, à la Flexbox-for-LLMs.
  (Lyra partially has this via presets/MGs; extend to positioning.)
- **Context management** — Moda summarizes big projects and lets the agent pull
  detail on demand. Lyra's `context` tool already does this (lightweight/detail
  + time-range scoping) — validated, no work needed unless projects grow huge.

## Deferred to future paid/public version
Billing, credits/metering, tiers, org/team sharing, resource quotas, email
verification/reset. (Building the private friends version first; HOSTING-SPEC
non-goals.)

## Design polish backlog
- v2.2 (optional): stronger inspector card depth, sweep ~20 lower-traffic drawers
  (export/record/article/scopes/wizard) to the soft-pill active style, decide on
  monitor corner-ticks (taste call).
