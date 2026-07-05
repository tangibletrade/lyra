# "Palmier for the web" — the 80/20 to adopt

Palmier's thesis: **generation lives ON the timeline; every clip remembers how it
was made; you never leave the project.** Lyra's thesis today is the mirror image:
it *understands and assembles* footage you already have, with Claude driving.
The wedge that makes Lyra the best AI web editor = **Palmier's generative-timeline
loop + Lyra's understanding/farm engine, in the browser (no macOS download).**

Below: what to steal, ranked by impact/effort. Waves 19–22 (after the clip farm).

## The four things Palmier does that Lyra should adopt

### 1. Generative clips on the timeline (THE big one) — Wave 19
Palmier's core: a timeline item can be a *prompt*, not just uploaded footage.
Generate image/video/audio in place, set duration/aspect/first+last frame, and
the clip renders into the cut. Lyra already renders code-based MG items live;
extend that to **generated media items**:
- New asset kind `generated` + item that stores {prompt, model, firstFrameRef?,
  lastFrameRef?, refImages[], seed, status}. On create → job → provider →
  downloaded mp4/png becomes the item's source (ingest pipeline already exists).
- Providers behind one interface (BYOK, like chat): image (e.g. an SDXL/Flux
  endpoint or fal.ai/Replicate), video (Kling/Seedance/Luma via their APIs),
  TTS/music we already have locally. Keyless → clear NOT_CONFIGURED; the
  *editor stays 100% free* (Palmier's model: edit free, generate = paid/BYOK).
- **First/last frame + reference images**: pass a grabbed frame (extract-frame
  exists) or an asset as the gen's first/last/style anchor. This is the
  consistency trick that makes AI video usable.
- MCP `generateMedia`/`regenerateItem` so Claude generates b-roll it couldn't
  find — closes the loop with the farm ("no clip fits → generate one").

### 2. "Every clip remembers how it was made" — provenance & re-roll — Wave 19
Palmier's most-loved detail: click any generated clip → see its prompt, frames,
refs → tweak → rerun, or spin variations, all in place.
- Store the full generation recipe on the item; Inspector "Recipe" panel shows
  it; **Regenerate** (same prompt, new seed), **Variations** (N at once → pick),
  **Edit prompt & rerun**. Non-destructive: old version kept in history.
- Applies to our MG code items too (already have the code) and to farm clips
  (each farm clip already stores its recipe — surface it).

### 3. NLE interchange export (XML/EDL) — Wave 20 (cheap, high-cred)
Palmier exports Premiere/DaVinci XML so pros finish elsewhere. For Lyra this is
a **credibility unlock** and trivial relative to its value: emit FCPXML +
DaVinci-compatible XML from the timeline doc (map items→clips, transitions,
speed, transforms). Ships Lyra footage into any pro NLE. Also EDL for the
minimalists.

### 4. The generation-first media panel & viewer — Wave 20 (UX)
Palmier's media library organizes *generations in folders*, and the viewer
inspects the prompt/frames. Adopt: asset panel folders/collections, a
generation queue strip (live thumbnails as gens complete), and a viewer that
shows provenance. Fits our Darkroom identity.

## What we should NOT copy (deliberate divergence)
- macOS desktop app → we stay **web**, sharable, friends-ready. That's the whole
  point ("Palmier for the web").
- Palmier is generation-first / understanding-thin. Lyra keeps its moat:
  transcription, semantic search, diarization, beat sync, the **Clip Farm**,
  personas, scopes. Generation *joins* that; it doesn't replace it.

## UI/UX lessons to fold into the design pass (ongoing)
- **One project, no leaving it**: every action (generate, regenerate, reframe,
  caption, share) happens in-place with inline status — never a separate tool.
  Audit Lyra for anything that yanks you out; keep drawers/inline.
- **Clip = live recipe**: selecting a clip should always answer "what is this and
  how do I change it?" — our Inspector reorg started this; extend to provenance.
- **Generation feedback**: skeleton/streaming thumbnails on the timeline while a
  gen runs (we have the presence layer + WS — reuse for gen progress).

## The strategic 80/20 (what actually makes Lyra best-in-class)
Lyra after waves 0–18 already beats Palmier on *understanding, automation, and
web-native sharing*. The three additions that close the gap and pull ahead:
1. **Generative timeline (W19)** — reach parity on the thing Palmier is loved for.
2. **Provenance/re-roll (W19)** — match their signature feel.
3. **NLE export (W20)** — pro credibility Palmier has and we lack.
Everything else (farm, personas, scopes, diarization, review links, local AI)
is already ahead or unique. Net: **Lyra = Palmier's generative loop + a semantic
understanding/farm engine + web sharing**, which is a strictly larger product.

Waves: 19 (generative timeline + provenance/re-roll), 20 (NLE export + media
panel/viewer polish), then optional 21 (provider breadth: more gen models,
inpaint/outpaint, style-lock), 22 (design polish sweep applying Palmier UX
lessons across all surfaces). Sequence AFTER the clip farm (W18) since the farm
is the current headline and generation composes with it.
