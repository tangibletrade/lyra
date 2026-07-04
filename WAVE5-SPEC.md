# Wave 5 — Vyra parity: templates, styles, setup wizard, dynamic MGs, editor gaps

Two agents build this concurrently. Shared schema contract below is LAW — both
code against it. Agent A implements the schema in packages/timeline FIRST thing.

## Shared schema additions (packages/timeline/src/schema.ts — Agent A owns)

```ts
ProjectStyle {
  name: string,                      // preset name or "custom"
  headingFont: string,               // CSS font stack (web-safe — no font loading)
  bodyFont: string,
  colors: { background: string, text: string, accent: string, captionHighlight: string },
  captionTemplate?: string           // name from caption-templates
}
ProjectTemplate { name: string, description: string,
                  canvas: { width: number, height: number, fps: number } }
Project += { style?: ProjectStyle, template?: string /* template name */ }
ItemBase += { blendMode?: "normal"|"multiply"|"screen"|"overlay"|"darken"|"lighten"|
              "color-dodge"|"difference"|"hue"|"saturation"|"color"|"luminosity" }
Asset meta += { isReference?: boolean, backgroundRemoved?: { url: string } }
```

New ops (Agent A): `setProjectStyle(project, {style})`, `setBlendMode(project, {itemId, blendMode})`.
(`setReferenceVideo` op + referenceAssetId already exist.)

## Preset data (Agent A, packages/timeline/src/)

- `style-presets.ts` — 8 presets w/ web-safe stacks: Lyra Default (Inter/system-ui,
  violet accent, dark), Elegant Editorial (Georgia serif, warm cream), Artistic
  Script (Brush Script MT/cursive + Georgia), Bold Impact (Impact/Arial Black,
  red accent, max contrast), Clean Light (system-ui on near-white), Retro
  Terminal (Courier New, amber-on-dark 8-bit vibe), Neon Glow (Arial Black,
  cyan/magenta on black), Minimal Mono (Consolas, grayscale).
- `template-presets.ts` — 6: "YouTube (16:9)" 1920x1080@30, "Vlog (Short)"
  1080x1920@30, "Square Social" 1080x1080@30, "Podcast Clip" 1080x1920@30,
  "Cinematic" 2560x1080@24, "Presentation" 1920x1080@30. Each w/ description
  text an agent can use.

## How style is APPLIED (Agent B, packages/compositions)

- TextItem: when item doesn't specify fontFamily/fill explicitly non-default,
  fall back to project.style bodyFont/text color; titles (fontSize ≥ 64) use
  headingFont. Simple rule, document it.
- CaptionItemView: default colors/highlight from style when item style fields
  are absent; captionTemplate default.
- Motion presets: accentColor prop defaults to style.colors.accent; fonts from style.
- blendMode: apply as CSS `mixBlendMode` on the item wrapper (all visual items).

## Dynamic motion graphics (Agent B)

MotionGraphicItem.code (TSX source string) renders as a live component:
- `sucrase` (installed in @lyra/compositions) transforms TSX→CJS in-memory
  (transforms: ["typescript","jsx"]). `new Function("exports","require","module",
  "React","Remotion","Lyra", compiled)` — `require` resolves ONLY "react" and
  "remotion" (whitelist map); `Lyra` = `{assets, project, style, AssetVideo,
  AssetImg}` where AssetVideo/AssetImg are ready-made components taking
  `assetId` + style props (resolve src from the assets map, render Remotion
  OffthreadVideo/Video/Img). Component = module.exports.default ?? exports.default.
- Cache compiled components by hash of code (module-level Map).
- Errors (compile or render) → red-bordered placeholder with the error message
  + item id; NEVER crash the composition. Wrap in an error boundary.
- The code contract for agents (document in MCP tool description): default-export
  a React component; may use hooks from "remotion" (useCurrentFrame,
  useVideoConfig, spring, interpolate, Sequence, AbsoluteFill...);
  props = item.props; embed user media via `<Lyra.AssetVideo assetId="video_1"/>`.
- Works identically in @remotion/player AND server render (sucrase is pure JS;
  chrome + node both fine).

## MCP/engine (Agent A)

- Tools: `browseTemplatesAndStyles()` (returns both preset lists),
  `setTemplate({template?, styleName? , style?})` (applies canvas via resizeCanvas
  + sets style via setProjectStyle), upgraded `addMotionGraphic` accepting
  `{code?, preset?, props, assetRefs?}` (validate: exactly one of code|preset;
  pass code through to the item), `editMotionGraphic` `{action: "patchCode"|
  "updateCode"|"updateProps", find?, replace?, code?, props?}` (patchCode =
  find/replace on the stored code), `removeBackground({assetId})`,
  `searchProjectAssets` unchanged.
- REST: `GET /api/projects/:id/search?q=` → same semantic search the MCP tool
  uses (for the UI search box). `POST /api/projects/:id/assets/:assetId/remove-background`.
- Background removal job (engine ai/): `briaai/RMBG-1.4` via transformers.js
  (`AutoModel` + `AutoProcessor`, trust_remote_code-free ONNX port — use
  `Xenova/modnet` if RMBG fails to load; images only in v1) → writes
  `bg-removed.png` next to original, sets meta.backgroundRemoved.url, broadcasts
  asset:update. New uploads of the processed asset NOT needed — the editor/agent
  can addMedia with the same assetId and the UI offers a toggle? NO — keep
  simple: removal creates a NEW image asset (`image_N`) via the existing
  ingestAssetBytes pipeline, named `<orig>-nobg.png`. Simpler and composable.
- Project creation accepts `{template?, styleName?}` (REST + createProject MCP tool).

## UI (Agent A, apps/web)

1. **Project Setup wizard** on New Project (modeled on Vyra's): step 1 = optional
   Template card grid + Style card grid (mini live previews: heading/body/caption
   sample + color dots, like Vyra's) + reference upload dropzone; step 2 (or
   same screen) = name. Skippable entirely ("Both are optional — pick what fits,
   or skip entirely").
2. **Style/Template badges** in TopBar (like Vyra's "Vlog (Short) · Retro VHS"),
   click to reopen picker; changing style re-renders preview live.
3. **Reference tab** in left panel (next to Footage/Graphics/Transcript):
   upload/mark reference (uses isReference; excluded from Footage tab), shows
   the AI style report (from the existing reference analysis via a small REST
   passthrough or computed client-side from meta), "Reference videos guide the
   AI's style — they never appear on your timeline" note.
4. **Footage search box** in AssetPanel → GET /search (semantic, debounced),
   results show asset + timestamp chips; click chip = seek + select asset;
   drag/click-add uses the matched timestamp as trimStart default.
5. **Inspector**: Blend Mode dropdown (visual items), Lock Ratio toggle for
   scale (single scale scrubber when locked — schema uses uniform scale already;
   if scale is already uniform, add scaleX/scaleY? NO — keep uniform scale,
   Lock Ratio applies to width/height of masks only... If scale is a single
   number in schema, SKIP lock-ratio and note it), Remove Background button on
   image items (calls REST, toast progress, new asset appears).
6. **Caption style quick-picks** in caption inspector: the 4 caption templates
   + "match project style" reset.

## Rules

- Agent A scope: packages/timeline/**, apps/web/**, apps/engine/** EXCEPT render/.
- Agent B scope: packages/compositions/** ONLY.
- No npm installs (sucrase pre-installed by orchestrator). No git commits.
- All timeline tests + new ones green; web build green; engine+compositions tsc clean.
- Test ports: A: engine 3405 / web 3002; B: none (typecheck + a tiny node
  render-smoke via @remotion/renderer is allowed on port 3406 if needed).
