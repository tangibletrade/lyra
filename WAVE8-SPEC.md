# Wave 8 — Platform previews, thumbnail studio, article writer

Runs AFTER Wave 7 (article writer reuses Wave 7's LLM client + settings).
Agent G (previews + article UI) and Agent H (thumbnail studio).

## Agent G — Social platform preview overlays + safe zones (mostly web)

PreviewPanel gains a "Preview on…" mode dropdown: None / TikTok / Instagram
Reels / YouTube Shorts / YouTube Mobile (16:9) / LinkedIn Feed.

- Render the canvas inside a phone-frame mock with ACCURATE hand-drawn React/SVG
  UI chrome (no copyrighted screenshots — recreate the layouts):
  - TikTok: right action rail (avatar+follow, ♥ 12.4K, 💬 892, bookmark, share,
    spinning sound disc), bottom-left @username + caption 2 lines + sound row,
    top Following|For You, right-edge progress. Occlusion zones: right rail
    ~12% width, bottom ~20%.
  - IG Reels: right rail (♥, 💬, share paper-plane, ⋯), bottom @user + caption +
    audio chip, top "Reels" + camera.
  - YT Shorts: right rail (like/dislike/comments/share/remix), bottom title +
    channel + subscribe, seekbar.
  - YT Mobile 16:9: bottom title/channel/actions bar below the video (video
    itself unoccluded — show title-safe guides instead).
  - LinkedIn Feed: post card — author header, post text above video, reaction
    bar below; video shown 16:9 or 4:5 in-feed crop with crop-region guides.
- "Safe zones" toggle: translucent red occlusion masks + green title-safe
  rects per platform.
- **Collision warnings**: compute item bounding boxes at the CURRENT frame
  (static transform; keyframed x/y at playhead via interpolateKeyframes is a
  bonus) vs occlusion rects → warning chip listing occluded items ("title_1 is
  under the TikTok action rail"); clicking selects the item.
- Platform mock data static (name "you", plausible counts). Works with any
  canvas aspect (letterbox into the phone).

## Agent G — LinkedIn article writer

- Engine: `POST /api/projects/:id/write-article` {tone: "professional"|
  "casual"|"thought-leader", length: "post"|"article"} → uses Wave 7 chat LLM
  client/settings (NOT_CONFIGURED error if unset) with transcript + tags +
  title + duration → returns markdown: hook line, narrative, 3-5 takeaway
  bullets, CTA, 3-5 hashtags. MCP tool `writeArticle` same params.
- Web: TopBar "Article" button → drawer: tone + length pickers, Generate,
  streaming or spinner, editable textarea result, Copy button, Regenerate.
- Scope G: apps/web/components/preview-overlays/** + PreviewPanel diff +
  article drawer component + TopBar minimal diff; engine: routes additive +
  mcp tool additive.

## Agent H — Thumbnail studio (influencer-grade)

A dedicated `/project/[id]/thumbnail` page reusing the composition engine —
thumbnails are single-frame Lyra docs rendered by the existing still renderer.

- **Engine additions** (additive): `thumbnails` table (id, project_id, name,
  doc TEXT, updated_at); CRUD routes; `POST /api/projects/:id/extract-frame`
  {assetId, tSeconds} → ffmpeg frame grab at full res → new image asset via
  ingestAssetBytes; `render/still.ts` additive `renderDocStill(doc, assets,
  frame)` (doc passed directly, not loaded from projects) + `POST
  /api/thumbnails/:id/render?scale=` → PNG (and "save as asset" option);
  MCP tool `createThumbnail({title, style, assetId?, tSeconds?, subtitle?})` —
  builds a doc from a thumbnail preset, extracts + cuts out the frame subject
  (reuse Wave 5 RMBG), renders, saves as asset, returns the image so the agent
  sees it.
- **Web studio UI**: canvas sizes YT 1280x720 / IG 1080x1350 / TikTok 1080x1920 /
  LinkedIn 1200x627; layer list (reorder/delete); tools: grab-frame picker
  (asset + time scrubber calling extract-frame), one-click "Cut out subject"
  (RMBG → transparent PNG layer), text with THICK stroke/shadow/gradient
  presets, shapes/arrows/circle-highlights, emoji stickers (text items),
  background: frame/blurred-frame/solid/gradient; live preview via
  @remotion/player Thumbnail of the doc; Export PNG (download + save-as-asset).
- **6+ thumbnail presets that must look PRO** (verify rendered PNGs visually,
  iterate until genuinely influencer-grade): "Big Bold" (huge 3-word stroked
  text + cutout subject overlapping text edge + burst shapes), "Tech Clean"
  (left-aligned title, accent underline, subject right, soft gradient),
  "Vlog Pop" (rounded sticker text, arrow to subject, emoji), "Before/After"
  (diagonal split, two frames, VS badge), "Reaction" (zoomed subject face
  circle-cropped + shocked emoji + red arrow), "Minimal Luxe" (serif title,
  dark gradient, thin frame).
- Uses project.style fonts/colors as defaults; subject cutout gets white/accent
  outline via SVG filter or layered stroke (implement in compositions? NO —
  compositions untouched: use image item effects/drop-shadow + a duplicated
  tinted layer trick, or pre-process the outline into the PNG server-side with
  ffmpeg/canvas during cutout — choose and document).
- Scope H: apps/web/app/project/[id]/thumbnail/** + components/thumbnail/**,
  engine additive routes/tables + render/still.ts additive fn + mcp tool.
  packages/compositions read-only.

## Rules
No installs (everything needed exists), no commits, tsc+build green, kill test
processes (H: engine 3408/web 3004; G: 3409/3005). Visual verification with
Read on rendered PNGs is MANDATORY for H's presets and G's overlay accuracy
(screenshot via captureFrame-equivalent or still renders).
