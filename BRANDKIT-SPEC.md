# Brand Kit — Moda-inspired brand consistency (M1)

Goal: upgrade personas into real BRAND KITS. Ingest a brand's logo, exact colors,
fonts, and voice from a URL (website / Instagram / brand page), store it, and
AUTO-APPLY it across every clip, caption, thumbnail, motion-graphic, and Clip-Farm
output — so output is genuinely ON-BRAND, not just "styled." Moda's finding:
"designs created with a brand kit are significantly better and more consistent."
Primary use: the user's **got2eat** food brand.

## Schema (additive)

`BrandKit` (new, engine-side table `brand_kits`, owner-scoped per H1):
```
{ id (bk_<nanoid>), ownerId, name, sourceUrl?,
  logoUrl? (ingested asset), logoMarkUrl? (icon-only variant if found),
  colors: { primary, secondary, accent, background, text, extra: string[] },
  fonts: { heading, body },   // web-safe stack names (no font-file loading in v1)
  voice: { tonePrompt, doWords: string[], dontWords: string[], emojiPolicy },
  hashtags: string[], cta?, tagline?,
  captionStyle?, // resolved CaptionStyle applying brand colors/fonts
  createdAt, updatedAt }
```
- `Persona` gains optional `brandKitId?` — a persona in a project can point at a
  brand kit; the kit's colors/fonts/voice OVERRIDE the persona's generic style
  defaults when set. (Persona = tone+format+meme-intensity; BrandKit = identity.)
- `Project.brandKitId?` optional direct attach too (a project can have a brand
  kit without a full persona).

## Ingestion (the "Brand Kit Agent")

`src/brand/ingest.ts` — `POST /:_/brand-kits/ingest {url}` (owner-scoped):
1. Fetch the page (server-side fetch; handle Instagram/website). Extract:
   - **Colors**: parse inline styles, CSS custom props, `<meta name=theme-color>`,
     and the dominant colors from the logo/OG image (downscale + simple k-means
     in pure Node on the decoded pixels via ffmpeg-static → rawvideo, no dep).
     Rank → primary/secondary/accent/bg/text.
   - **Fonts**: scan `font-family` in CSS + `<link>` Google-Fonts hrefs → map to
     web-safe stack names; heading vs body by usage/size heuristic.
   - **Logo**: OG image / `<link rel=icon>` / `<img>` near the top → download via
     ingestAssetBytes as a brand asset; if it has transparency keep it; else offer
     RMBG cutout (reuse Wave-13 removeBackground) to get a logo mark.
   - **Voice/tagline/hashtags**: page title, meta description, visible headline,
     and (if an Anthropic key is set) ONE LLM call to summarize brand voice into
     tonePrompt + do/dont words + emoji policy from the scraped copy. Keyless →
     derive a basic tonePrompt from meta text.
2. Return a DRAFT BrandKit the user can edit; `POST /brand-kits` saves it.
   Also `listBrandKits`, `getBrandKit`, `updateBrandKit`, `deleteBrandKit`.
- Reuse Wave-15 stock/Pexels fetch patterns for HTTP; respect NOT_CONFIGURED for
  the LLM-voice step; NEVER block ingestion on the LLM (colors/fonts/logo are the
  core, voice is a bonus).

## Application (the consistency payoff)

When a project/persona has a brand kit, apply it everywhere the persona style is
used today (this is mostly wiring the kit into existing resolvers):
- **Captions** (`addCaptions`): brand colors (text + highlight) + heading font.
- **Text items / motion graphics**: `accentColor`/fonts default from the kit
  (compositions style-apply already falls back to project.style — thread the
  brand kit into that resolution, kit wins over generic style).
- **Thumbnail studio**: brand colors as the default palette, logo auto-placed as
  a corner watermark option, brand fonts.
- **Clip Farm assembly** (`farm/assemble.ts`): hook card + captions + end card use
  the brand kit; logo watermark optional per kit; hashtags/CTA from the kit.
- **Chat/agent** (`getAgentOverview` + chat system prompt injection, like personas):
  inject a brand block ("This project uses the <name> brand kit: primary <hex>,
  accent <hex>, heading font <x>, voice: <tonePrompt>, always end with CTA <cta>,
  hashtags <...>. Apply it to every creative decision.").
- **MCP tools**: `ingestBrandKit {url}`, `listBrandKits`, `applyBrandKit
  {projectId, brandKitId}`, `createBrandKit`, `updateBrandKit`.

## Web UI

- **Brand Kits manager** (in settings / a new "Brand" area): create-from-URL
  (paste got2eat's page → shows ingested draft: color swatches, font samples,
  logo preview, voice — all editable), save, list, edit, delete.
- **Project attach**: a "Brand" chip in the TopBar (near the persona chip) to
  attach/switch the project's brand kit; when set, a small brand-color row shows.
- **Live application**: attaching a kit re-renders preview with brand colors/fonts;
  a "Apply brand to all captions/text" action for existing items.

## Rules
- apps/engine `src/brand/**` + routes + `mcp/tools-brand.ts` (optional-loader
  pattern) + additive schema (BrandKit table owner-scoped, Persona.brandKitId,
  Project.brandKitId) + wire into caption/farm/chat/thumbnail resolvers +
  compositions brand-aware style resolution; apps/web brand manager + attach UI +
  client. Owner-scoped per H1 (a user's brand kits are private).
- No new deps (ffmpeg for color extraction; global fetch for pages; existing
  RMBG/LLM). No commits. Run `npm run verify` before declaring done.

## Verify (acceptance)
- Ingest a real brand page (use a stable public site, e.g. a well-known food
  brand or a local test HTML with known colors/fonts/logo served by the engine)
  → assert extracted colors (≥3), fonts (heading+body), a logo asset created.
  For got2eat specifically: note it may be Instagram (JS-heavy) — if the fetch
  can't get colors from IG's HTML, document the limitation and support pasting a
  brand page URL or manual entry; the manual/edit path MUST work.
- Save kit → attach to a project → addCaptions uses brand colors (assert caption
  item style == kit colors); a farm clip assembled with the kit uses brand colors
  + hashtags (assert doc) + captureFrame READ shows brand-colored captions/hook.
- Chat/getAgentOverview contains the brand block when attached.
- MCP tools in tools/list; owner-scoping holds (another user can't see the kit).
- `npm run verify` green; isolation still 31/31.
