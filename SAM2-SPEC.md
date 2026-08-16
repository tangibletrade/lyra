# SAM2 smart masks — spec

The last large capability gap against Vyra: *"describe what to mask ('the person
on the left') and it detects and tracks it across up to 30 seconds of video."*
We have shape masks and whole-frame background removal; nothing that finds a
subject or follows it.

Written from a read of the existing code, not from scratch — three things
already in the tree make this much smaller than it looks.

## Why this is not a new subsystem

**1. We already run a raw ONNX model outside transformers.js.**
`ai/text-regions.ts` loads PP-OCRv5's detection head directly via
`await import("onnxruntime-node")`, feeds it a preprocessed tensor, and
post-processes the raw output into boxes. SAM2 is the same shape of problem:
a pair of ONNX graphs (image encoder + mask decoder, split by SamExporter),
a fixed 1024×1024 input, and a 256×256 mask output to post-process. Follow that
file's structure and there is no new runtime, no new dependency, and it stays
consistent with the "local models, no API keys" position.

**2. The mask schema already has the shape we need.**
`MaskShape` is `["rect", "ellipse", "path"]` and `Mask` already carries
`points`. A SAM2 result does not need a new mask kind — it needs the 256×256
probability map traced to a polygon contour and written as a `path` mask. That
means it inherits feather, inversion, and the existing `clip-path` rendering in
`render-item.tsx` for free.

**3. Masks are already keyframed.**
`maskStyle()` calls `interpolateKeyframes(mask.keyframes, "mask.feather", …)`,
so the keyframe plumbing reaches masks today. Tracking a subject across frames
is therefore "write keyframes on the mask's points", not "invent animated
masks". Confirm whether `mask.points` specifically is an interpolable property
before building on this — if only scalars interpolate today, extending the
interpolator to point arrays is the one genuinely new piece.

## Shape of the work

1. **`ai/sam2.ts`** — lazy-load encoder + decoder ONNX (mirroring
   `getWhisper()`/`getVisionEncoder()` lazy singletons in `ai/pipelines.ts`, and
   `text-regions.ts` for the raw-ort call convention). Input: a frame + a prompt
   (point, box, or text). Output: a 256×256 mask.

2. **Mask → contour.** Marching squares over the probability map at a threshold,
   then simplify (Douglas–Peucker) to a point count a `path` mask can carry
   without bloating the document. This is the step most likely to look right in
   a unit test and wrong on screen — verify by rendering a frame, not by
   counting points.

3. **Tracking.** SAM2's video mode propagates a mask across frames. Sample at an
   interval rather than every frame (a 30s clip at 30fps is 900 frames; even at
   SAM2's quoted ~44fps on a GPU, we are on CPU here) and write keyframes
   between samples. Be explicit in the tool description about the sampled
   interval — a mask that visibly lags a fast-moving subject is worse than one
   the user placed by hand.

4. **`smartMask` MCP tool + Inspector action.** Text prompt → mask on the
   selected item. Note the registration wart recorded in the markers commit:
   optional MCP modules register via inline blocks in `mcp/tools.ts`, so a new
   `tools-masks.ts` needs an edit there.

## Model choice

SamExporter produces split encoder/decoder ONNX graphs; `onnx-community` also
publishes SAM2 variants. Prefer the smallest checkpoint that tracks acceptably —
this runs CPU-only alongside Whisper, SigLIP2 and PP-OCR, and the box has had
under 2GB free during development. Add the files to `scripts/fetch-models.ps1`
in the same style as the other repos, listing optional filenames tolerantly
(the loop reports and skips missing ones).

## What to verify, and how

Not "the tool returns a mask" — that will pass while the mask is garbage. The
check is a rendered frame: run `smartMask` on a clip with an obvious subject,
render at a timestamp, and look at whether the masked region actually follows
the subject. Every mask defect found so far in this codebase (caption placement,
grade fogging, letterboxing) was invisible to its metrics and obvious in a
frame.

## Real video propagation: measured, and rejected

Shipped tracking is per-frame re-prompting, not SAM2's actual video mode. The
obvious next step was to adopt the memory graphs, so that was investigated and
then **benchmarked before designing anything** — and the benchmark killed it.

A published export with the memory graphs does exist:
`square-zero-labs/sam2.1-tiny-video-onnx` (Apache-2.0), from Hugging Face
`transformers`' `Sam2VideoModel`. Worth noting SamExporter **cannot** produce
these graphs, so the fallback this spec originally suggested ("export them
ourselves with SamExporter") was never actually available.

Measured here, CPU, onnxruntime-node, inputs corrected until the sessions
accepted them:

| graph | steady state |
| --- | --- |
| `memory_encoder.onnx` (5.4MB) | **60 ms/frame** |
| `memory_attention.onnx` (30.8MB) | **2031 ms/frame** |

**~2.1 s per frame for the memory path alone**, on top of the 134MB vision
encoder that already runs per sampled frame. At 2 samples/sec, ten seconds of
video costs ~42 s of memory-graph time before any segmentation happens.

Two details that remove the obvious escapes:

- `memory` has a **static** first axis of 28736 = 7×4096 + 64 (seven spatial
  blocks plus 64 object-pointer tokens). You cannot run a cheaper one-block
  bank to trade accuracy for speed — the size is baked into the graph.
- `high_res_mask` must be 1024×1024, while the decoder emits 256×256, so a
  caller also pays an upsample per frame.

So real propagation is not viable CPU-only here. The route back is a GPU
execution provider, not a better state machine.

### The seeding fallback was tried, measured, and NOT shipped

The obvious consolation — better seeding — was built and then reverted, because
rendered frames said it did not help. Recording why, so it is not rebuilt
identically.

Built: box seeding from the previous contour's bounding box dilated 15%,
plausibility rejection (area ratio > 3.5x, centroid displacement > 0.35 of the
frame diagonal, bbox IoU < 0.05), and reacquisition resetting to the user's
original seed after 3 consecutive rejections.

Measured on the same handheld walking clip the original failure was found on:
the mask was correct at only 2 of 8 valid timestamps. The mid-window lock-on was
unchanged.

Three findings that should shape any retry:

1. **The tight box is the problem, not the box idea.** Feeding `smartMask` the
   exact seed the code computes (previous bbox + 15%) reproduces the bad sliver;
   feeding it the original generous box on the *same frame* works. Dilation is
   the lever, and 15% is far too tight.
2. **Geometric guards cannot catch this.** On the first bad sample the numbers
   were area ratio 0.57, displacement 0.12, IoU 0.40 — every signal comfortably
   inside its threshold while the mask was visibly wrong. A wrong mask can be
   perfectly plausible in bbox space.
3. **Accepting one bad sample poisons the baseline.** The wrong region becomes
   what the next frame is compared against, so a correct return to the real
   subject then looks like the implausible jump and gets rejected. Any guard
   comparing only against the previous accepted sample has this trap.

Reacquisition did fire correctly (3 skips, seed reset) and still failed, because
by then the subject had moved and the original box no longer covered it.

## Deliberately out of scope

Real-time/interactive masking in the browser. WebGPU SAM2 implementations exist
and are impressive, but our masks are produced server-side and rendered by
Remotion; a browser-side model would be a second inference path to keep in sync
with the one that actually renders.

Sources: [SamExporter](https://github.com/vietanhdev/samexporter) ·
[SAM2 video docs](https://huggingface.co/docs/transformers/v4.56.0/model_doc/sam2_video) ·
[webgpu-sam2](https://github.com/lucasgelfond/webgpu-sam2)
