import { z } from "zod";

/**
 * Lyra timeline document model.
 *
 * Everything here mirrors ARCHITECTURE.md "Timeline document model". These Zod
 * schemas are the single source of truth: types are inferred from them, and
 * every op / boundary (REST, WS, MCP) validates against them.
 *
 * ID conventions (Vyra-style):
 *   - assets:          `video_1`, `image_3`, `audio_2`
 *   - timeline items:  `{assetId}_{instance}` -> `video_1_2`
 *   - standalone items: `text_1`, `shape_2`, `caption_1`, `motion_1`
 * Track index 1 renders ABOVE track 2 (lower index = higher visual priority).
 */

/* -------------------------------------------------------------------------- */
/* Primitives                                                                 */
/* -------------------------------------------------------------------------- */

/** A time value in seconds along the timeline (or within a clip). */
export const TimeSeconds = z.number().finite();

/** Non-negative time value. */
export const NonNegativeTime = z.number().finite().nonnegative();

export const Transform = z.object({
  x: z.number().default(0),
  y: z.number().default(0),
  scale: z.number().positive().default(1),
  rotation: z.number().default(0),
  opacity: z.number().min(0).max(1).default(1),
});
export type Transform = z.infer<typeof Transform>;

export const DEFAULT_TRANSFORM: Transform = {
  x: 0,
  y: 0,
  scale: 1,
  rotation: 0,
  opacity: 1,
};

/* -------------------------------------------------------------------------- */
/* Easing / Keyframes                                                         */
/* -------------------------------------------------------------------------- */

/** Named easing presets, or a custom cubic-bezier [x1,y1,x2,y2]. */
export const NamedEasing = z.enum(["linear", "easeIn", "easeOut", "easeInOut"]);
export type NamedEasing = z.infer<typeof NamedEasing>;

export const CubicBezierEasing = z.tuple([
  z.number(),
  z.number(),
  z.number(),
  z.number(),
]);
export type CubicBezierEasing = z.infer<typeof CubicBezierEasing>;

export const Easing = z.union([NamedEasing, CubicBezierEasing]);
export type Easing = z.infer<typeof Easing>;

/**
 * Animatable property path. Examples:
 *   "transform.x", "transform.y", "transform.scale", "transform.rotation",
 *   "transform.opacity", "opacity", "volume",
 *   "effect:blur.radius", "mask.feather"
 */
export const KeyframeProperty = z.string().min(1);

export const Keyframe = z.object({
  property: KeyframeProperty,
  time: NonNegativeTime,
  value: z.number(),
  easing: Easing.default("linear"),
});
export type Keyframe = z.infer<typeof Keyframe>;

/* -------------------------------------------------------------------------- */
/* Effects                                                                    */
/* -------------------------------------------------------------------------- */

export const EffectParamValue = z.union([
  z.number(),
  z.string(),
  z.boolean(),
]);
export type EffectParamValue = z.infer<typeof EffectParamValue>;

export const Effect = z.object({
  /** Stable per-item effect instance id, e.g. `effect_1`. */
  id: z.string().min(1),
  /** Registry key, e.g. "brightness", "blur", "vignette". */
  name: z.string().min(1),
  params: z.record(EffectParamValue).default({}),
  enabled: z.boolean().default(true),
});
export type Effect = z.infer<typeof Effect>;

/* -------------------------------------------------------------------------- */
/* Masks                                                                      */
/* -------------------------------------------------------------------------- */

export const MaskShape = z.enum(["rect", "ellipse", "path"]);
export type MaskShape = z.infer<typeof MaskShape>;

/** A single point in normalized-or-pixel space; interpretation is downstream. */
export const Point = z.object({ x: z.number(), y: z.number() });
export type Point = z.infer<typeof Point>;

/**
 * A single time-stamped contour sample for an animated mask (Wave N: mask
 * tracking). `points` must have the same length across every sample in a
 * given `pointTrack` — that invariant is enforced by `setMask`, not here in
 * the schema, because Zod has no cross-array-element arity check. `time` is
 * item-local seconds, the same timebase as `Keyframe.time`.
 */
export const MaskPointSample = z.object({
  time: NonNegativeTime,
  points: z.array(Point),
  easing: Easing.default("linear"),
});
export type MaskPointSample = z.infer<typeof MaskPointSample>;

export const Mask = z.object({
  shape: MaskShape,
  /** Required for "path"; optional bounding hint for rect/ellipse. */
  points: z.array(Point).optional(),
  feather: z.number().nonnegative().default(0),
  inverted: z.boolean().default(false),
  keyframes: z.array(Keyframe).default([]),
  /**
   * Wave N: animated contour, sampled at fixed point-count over time (see
   * `interpolateMaskPoints` in animation.ts and `resampleContour` in the
   * engine's contour-resample.ts for how samples get a consistent length and
   * winding). MUST stay `.optional()`, never `.default([])` — `ops.ts#finalize`
   * re-parses and persists the whole Project on every op, so a defaulted key
   * would silently materialize `pointTrack: []` on every mask in every
   * existing project the moment any unrelated op ran. `.optional()` keeps an
   * absent key absent through parse, so old docs render byte-identically.
   */
  pointTrack: z.array(MaskPointSample).optional(),
});
export type Mask = z.infer<typeof Mask>;

/* -------------------------------------------------------------------------- */
/* Time remapping                                                             */
/* -------------------------------------------------------------------------- */

export const TimeRemap = z.object({
  /** Playback speed multiplier (1 = realtime, 0.5 = slow-mo, 2 = fast). */
  speed: z.number().positive().default(1),
  /** Play the source in reverse. */
  reverse: z.boolean().default(false),
});
export type TimeRemap = z.infer<typeof TimeRemap>;

/* -------------------------------------------------------------------------- */
/* Item base                                                                  */
/* -------------------------------------------------------------------------- */

export const ItemType = z.enum([
  "video",
  "audio",
  "image",
  "text",
  "shape",
  "caption",
  "motionGraphic",
]);
export type ItemType = z.infer<typeof ItemType>;

/**
 * CSS `mix-blend-mode` value applied to a visual item's wrapper by the
 * compositions renderer. "normal" is the implicit default (field omitted).
 */
export const BlendMode = z.enum([
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "difference",
  "hue",
  "saturation",
  "color",
  "luminosity",
]);
export type BlendMode = z.infer<typeof BlendMode>;

/* -------------------------------------------------------------------------- */
/* Transitions (Wave 16-Q1)                                                   */
/* -------------------------------------------------------------------------- */

/**
 * First-class boundary transition kinds. Rendered by the compositions layer
 * around each item's Sequence edges (opacity / clip-path / transform / filter):
 *   - crossfade   : cross-dissolve with the neighbouring clip (both visible mid-transition)
 *   - fade-black  : dip to black (fade from/into the black canvas backdrop)
 *   - wipe-left   : reveal from a directional clip-path wipe
 *   - wipe-right
 *   - push-up     : the incoming edge slides up into place
 *   - blur        : ramp a gaussian blur across the edge
 */
export const TransitionKind = z.enum([
  "crossfade",
  "fade-black",
  "wipe-left",
  "wipe-right",
  "push-up",
  "blur",
]);
export type TransitionKind = z.infer<typeof TransitionKind>;

/** A boundary transition applied to an item's IN edge or OUT edge. */
export const Transition = z.object({
  kind: TransitionKind,
  /** Transition length in seconds (clamped by the renderer to the item length). */
  duration: z.number().positive().default(0.5),
});
export type Transition = z.infer<typeof Transition>;

const itemBaseShape = {
  id: z.string().min(1),
  type: ItemType,
  /** Timeline start (seconds). */
  start: NonNegativeTime,
  /** Timeline end (seconds), exclusive. Must be > start (enforced per item). */
  end: NonNegativeTime,
  trackId: z.string().min(1),
  locked: z.boolean().default(false),
  effects: z.array(Effect).default([]),
  keyframes: z.array(Keyframe).default([]),
  mask: Mask.optional(),
  /** CSS mix-blend-mode for this item's wrapper (visual items). */
  blendMode: BlendMode.optional(),
  /**
   * Wave 16-Q1: boundary transitions on this item's edges. `transitionIn`
   * animates the head (item start), `transitionOut` the tail (item end). Both
   * are additive + optional — items without them render exactly as before. The
   * compositions renderer handles neighbour overlap for `crossfade`.
   */
  transitionIn: Transition.optional(),
  transitionOut: Transition.optional(),
  /**
   * What this item annotates, in SOURCE time.
   *
   * Overlays are positioned in timeline seconds, but what they mean is tied to
   * a moment in the footage: a price card belongs on the dish, a caption on the
   * words. Move or extend the clip underneath and the timeline second no longer
   * points at that moment — the card ends up over a different dish and the
   * caption over different words. Re-syncing by hand means mapping every
   * overlay back through the OLD clip layout to source time and forward through
   * the new one, which is both tedious and easy to get wrong.
   *
   * Recording the anchor makes that automatic and, more importantly, makes the
   * intent inspectable: "this belongs at 60.05s of video_2" survives any number
   * of edits to the cut. Optional and purely additive — an item without one
   * behaves exactly as before.
   */
  anchor: z
    .object({
      assetId: z.string().min(1),
      /** Seconds into the asset that this item is pinned to. */
      sourceTime: NonNegativeTime,
    })
    .optional(),
};

/* -------------------------------------------------------------------------- */
/* Concrete item types                                                        */
/* -------------------------------------------------------------------------- */

/**
 * NOTE: The per-type schemas below are raw `z.object(...)` (no `.refine`), which
 * is a hard requirement for `z.discriminatedUnion`. Cross-field invariants
 * (`end > start`, `trimEnd > trimStart`) are enforced once on the `Item` union
 * via `.superRefine` (see below), so parsing any item still validates them.
 */

export const VideoItem = z.object({
  ...itemBaseShape,
  type: z.literal("video"),
  assetId: z.string().min(1),
  /** Seconds into the source asset where playback begins. */
  trimStart: NonNegativeTime.default(0),
  /** Seconds into the source asset where playback ends. */
  trimEnd: NonNegativeTime,
  transform: Transform.default(DEFAULT_TRANSFORM),
  volume: z.number().min(0).max(2).default(1),
  timeRemap: TimeRemap.optional(),
  /**
   * Wave 15-P1 (audio cleanup): when true, the composition plays the backing
   * asset's cleaned-up variant (`meta.audioFixedUrl`) instead of the original.
   * Additive + default false — items without it are unchanged. Honored in both
   * preview and export (the engine resolves the fixed src into the AssetRef).
   */
  useFixedAudio: z.boolean().optional(),
});
export type VideoItem = z.infer<typeof VideoItem>;

export const AudioItem = z.object({
  ...itemBaseShape,
  type: z.literal("audio"),
  assetId: z.string().min(1),
  trimStart: NonNegativeTime.default(0),
  trimEnd: NonNegativeTime,
  volume: z.number().min(0).max(2).default(1),
  fadeIn: NonNegativeTime.optional(),
  fadeOut: NonNegativeTime.optional(),
  timeRemap: TimeRemap.optional(),
  /**
   * Wave 15-P1 (audio cleanup): when true, the composition plays the backing
   * asset's cleaned-up variant (`meta.audioFixedUrl`) instead of the original.
   * Additive + default false. Honored in both preview and export.
   */
  useFixedAudio: z.boolean().optional(),
});
export type AudioItem = z.infer<typeof AudioItem>;

export const ImageItem = z.object({
  ...itemBaseShape,
  type: z.literal("image"),
  assetId: z.string().min(1),
  transform: Transform.default(DEFAULT_TRANSFORM),
});
export type ImageItem = z.infer<typeof ImageItem>;

export const TextAlign = z.enum(["left", "center", "right"]);
export type TextAlign = z.infer<typeof TextAlign>;

export const TextItem = z.object({
  ...itemBaseShape,
  type: z.literal("text"),
  text: z.string(),
  fontFamily: z.string().default("Inter"),
  fontSize: z.number().positive().default(64),
  fill: z.string().default("#ffffff"),
  stroke: z
    .object({ color: z.string(), width: z.number().nonnegative() })
    .optional(),
  align: TextAlign.default("center"),
  transform: Transform.default(DEFAULT_TRANSFORM),
  background: z
    .object({
      color: z.string(),
      padding: z.number().nonnegative().default(0),
      radius: z.number().nonnegative().default(0),
    })
    .optional(),
});
export type TextItem = z.infer<typeof TextItem>;

export const ShapeKind = z.enum(["rect", "ellipse", "arrow", "line"]);
export type ShapeKind = z.infer<typeof ShapeKind>;

export const ShapeItem = z.object({
  ...itemBaseShape,
  type: z.literal("shape"),
  shape: ShapeKind,
  fill: z.string().default("#ffffff"),
  stroke: z
    .object({ color: z.string(), width: z.number().nonnegative() })
    .optional(),
  /** Optional explicit vertices for line/arrow/custom shapes. */
  points: z.array(Point).optional(),
  transform: Transform.default(DEFAULT_TRANSFORM),
});
export type ShapeItem = z.infer<typeof ShapeItem>;

export const CaptionWord = z.object({
  text: z.string(),
  start: NonNegativeTime,
  end: NonNegativeTime,
  /**
   * Set by the engine from vocal stress (ai/cue-points.ts). When ANY word in
   * a caption carries the flag the renderer uses the flags verbatim; when
   * none does it falls back to the text-only detectCaptionEmphasis rule, so
   * captions built before this field existed render unchanged.
   */
  emphasis: z.boolean().optional(),
});
export type CaptionWord = z.infer<typeof CaptionWord>;

/**
 * Caption animation preset applied by the renderer's caption view. Additive +
 * defaulted — captions without an explicit renderMode render exactly as
 * "default" always has.
 */
export const CaptionRenderMode = z.enum([
  "default",
  "highlight",
  "word-by-word",
  "slide-up",
  "slide-left",
  // Phrase builds up a word at a time and holds — "we're" / "we're turning" /
  // "we're turning a" — then the next caption clears it. Distinct from
  // word-by-word (which shows ONE word and swaps) and from default (which
  // shows the whole line from the item's first frame).
  "accumulate",
]);
export type CaptionRenderMode = z.infer<typeof CaptionRenderMode>;

export const CaptionStyle = z.object({
  fontFamily: z.string().default("Inter"),
  fontSize: z.number().positive().default(48),
  fill: z.string().default("#ffffff"),
  activeFill: z.string().default("#ffe600"),
  stroke: z
    .object({ color: z.string(), width: z.number().nonnegative() })
    .optional(),
  /**
   * Soft drop shadow behind the type. Separate from `stroke` on purpose: an
   * outline reads as "subtitle", while a blurred shadow lifts coloured type off
   * a busy plate without changing its silhouette — which is what saturated
   * fills (a mid violet on a dark shirt, say) need to stay legible.
   */
  shadow: z
    .object({
      color: z.string().default("rgba(0,0,0,0.55)"),
      blur: z.number().nonnegative().default(18),
      x: z.number().default(0),
      y: z.number().default(6),
    })
    .optional(),
  background: z.string().optional(),
  align: TextAlign.default("center"),
  /** Words shown at once (karaoke windowing); 0 = all. */
  maxWords: z.number().int().nonnegative().default(0),
  uppercase: z.boolean().default(false),
  /**
   * Render the type italic. Only meaningful on a face that ships a true italic
   * (Playfair Display does); elsewhere the browser synthesises an oblique.
   *
   * Optional rather than defaulted: a `.default()` here would make the field
   * REQUIRED on the parsed type, so every existing place that builds a caption
   * style literal would have to add `italic: false` for no behavioural reason.
   */
  italic: z.boolean().optional(),
  /**
   * Per-word variation ("big word chaos" look: each word its own size, colour,
   * tilt and height rather than one uniform block). Optional and additive —
   * captions without it render exactly as before.
   *
   * Every value is derived from `seed` + the word's index, NEVER from a live
   * random source. The renderer re-runs on every frame, so `Math.random()` here
   * would re-roll each word ~30×/sec (strobing) and make the export differ from
   * the preview. Same seed + same index => same look, forever.
   */
  variation: z
    .object({
      /** Colours cycled per word. Empty => use `fill`. */
      palette: z.array(z.string()).default([]),
      /** Font families cycled per word. Empty => use `fontFamily`. */
      fontFamilies: z.array(z.string()).default([]),
      /** Size spread as a fraction of fontSize (0.4 => 0.6×–1.4×). */
      sizeJitter: z.number().min(0).max(1).default(0),
      /** Max tilt in degrees, applied ±. */
      rotateJitter: z.number().min(0).max(45).default(0),
      /** Vertical drift as a fraction of frame height, applied ±. */
      positionJitter: z.number().min(0).max(0.5).default(0),
      /** Changing this re-rolls the whole look deterministically. */
      seed: z.number().int().default(1),
    })
    .optional(),
  renderMode: CaptionRenderMode.default("default"),
});
export type CaptionStyle = z.infer<typeof CaptionStyle>;

export const CaptionItem = z.object({
  ...itemBaseShape,
  type: z.literal("caption"),
  words: z.array(CaptionWord).default([]),
  style: CaptionStyle.default({}),
  transform: Transform.default(DEFAULT_TRANSFORM),
  /**
   * Wave 14D: the diarized speaker label this caption belongs to
   * (e.g. "SPEAKER_1"), when the source utterance was attributed to a speaker.
   * Purely informational on the item — style stays per-item, so per-speaker
   * styling is expressed by giving each speaker's captions a different `style`.
   * The UI reads this to color chips and batch-restyle captions by speaker.
   */
  speaker: z.string().optional(),
});
export type CaptionItem = z.infer<typeof CaptionItem>;

export const MotionGraphicItem = z.object({
  ...itemBaseShape,
  type: z.literal("motionGraphic"),
  /** TSX component source rendered live on canvas + at export. */
  code: z.string(),
  props: z.record(z.unknown()).default({}),
  /** Asset ids the component references (for dependency tracking). */
  assetRefs: z.array(z.string()).default([]),
  transform: Transform.default(DEFAULT_TRANSFORM),
});
export type MotionGraphicItem = z.infer<typeof MotionGraphicItem>;

/** Enforce cross-field time invariants shared by every item type. */
function refineItemTimes(
  i: {
    start: number;
    end: number;
    trimStart?: number;
    trimEnd?: number;
  },
  ctx: z.RefinementCtx,
): void {
  if (i.end <= i.start) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "end must be greater than start",
      path: ["end"],
    });
  }
  if (
    i.trimStart !== undefined &&
    i.trimEnd !== undefined &&
    i.trimEnd <= i.trimStart
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "trimEnd must be greater than trimStart",
      path: ["trimEnd"],
    });
  }
}

export const Item = z
  .discriminatedUnion("type", [
    VideoItem,
    AudioItem,
    ImageItem,
    TextItem,
    ShapeItem,
    CaptionItem,
    MotionGraphicItem,
  ])
  .superRefine(refineItemTimes);
export type Item = z.infer<typeof Item>;

/* -------------------------------------------------------------------------- */
/* Track                                                                      */
/* -------------------------------------------------------------------------- */

export const TrackKind = z.enum(["video", "audio", "overlay"]);
export type TrackKind = z.infer<typeof TrackKind>;

export const Track = z.object({
  id: z.string().min(1),
  /** 1-based. index 1 renders ABOVE index 2. */
  index: z.number().int().positive(),
  kind: TrackKind,
  items: z.array(Item).default([]),
  /** Optional human name shown on the track header rail (UI only). */
  name: z.string().optional(),
  /** When true, the track's audible items render at volume 0. */
  muted: z.boolean().optional(),
  /** When true, the track (and all its items) is skipped at render. */
  hidden: z.boolean().optional(),
  /** When true, the UI rejects drags/edits that would move items on this track. */
  locked: z.boolean().optional(),
});
export type Track = z.infer<typeof Track>;

/* -------------------------------------------------------------------------- */
/* Asset                                                                      */
/* -------------------------------------------------------------------------- */

export const AssetKind = z.enum(["video", "audio", "image"]);
export type AssetKind = z.infer<typeof AssetKind>;

export const AssetStatus = z.enum(["processing", "ready"]);
export type AssetStatus = z.infer<typeof AssetStatus>;

export const Asset = z.object({
  id: z.string().min(1), // `video_1` style
  kind: AssetKind,
  filename: z.string(),
  duration: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: z.number().positive().optional(),
  proxyPath: z.string().optional(),
  thumbPath: z.string().optional(),
  waveformPath: z.string().optional(),
  transcript: z.unknown().optional(),
  tags: z.array(z.string()).optional(),
  sceneCuts: z.array(z.number()).optional(),
  clipEmbeddings: z.unknown().optional(),
  status: AssetStatus.default("processing"),
  /**
   * True when this asset is a style/inspiration reference — it guides the AI's
   * style but never appears on the timeline and is hidden from the Footage tab.
   */
  isReference: z.boolean().optional(),
  /**
   * When background removal has run on an image asset, points at the derived
   * transparent PNG. (v1 also creates a separate `<orig>-nobg.png` image asset;
   * this field records the URL on the source asset for UI affordances.)
   */
  backgroundRemoved: z.object({ url: z.string() }).optional(),
});
export type Asset = z.infer<typeof Asset>;

/* -------------------------------------------------------------------------- */
/* Brand Kit (M1 — Moda-inspired brand consistency)                           */
/* -------------------------------------------------------------------------- */

/**
 * A BrandKit is the project's IDENTITY: exact brand colors, fonts, logo, voice,
 * hashtags, CTA and tagline — ingested from a URL (website / Instagram / brand
 * page) or created/edited by hand. When a project (or its persona) points at a
 * kit, the engine derives a {@link ProjectStyle} from it and applies it across
 * every caption, text item, motion graphic, thumbnail and Clip-Farm output, so
 * the result is genuinely on-brand.
 *
 * The kit record itself lives in the engine `brand_kits` table (owner-scoped per
 * H1); only its shape is declared here so the timeline package stays the single
 * source of truth for the data model while remaining dependency-free.
 */
export const BrandColors = z.object({
  primary: z.string().default("#111111"),
  secondary: z.string().default("#444444"),
  accent: z.string().default("#ff5a1f"),
  background: z.string().default("#ffffff"),
  text: z.string().default("#111111"),
  /** Additional ranked palette colors beyond the five named roles. */
  extra: z.array(z.string()).default([]),
});
export type BrandColors = z.infer<typeof BrandColors>;

export const BrandFonts = z.object({
  /** CSS font stack for headings/titles (web-safe — no font-file loading in v1). */
  heading: z.string().default("Georgia, 'Times New Roman', serif"),
  /** CSS font stack for body/caption text. */
  body: z.string().default("Inter, system-ui, sans-serif"),
});
export type BrandFonts = z.infer<typeof BrandFonts>;

export const BrandEmojiPolicy = z.enum(["none", "sparing", "expressive", "food"]);
export type BrandEmojiPolicy = z.infer<typeof BrandEmojiPolicy>;

export const BrandVoice = z.object({
  /** The core brand-voice directive injected into the agent prompt. */
  tonePrompt: z.string().default(""),
  /** Words/phrases to lean into. */
  doWords: z.array(z.string()).default([]),
  /** Words/phrases to avoid. */
  dontWords: z.array(z.string()).default([]),
  emojiPolicy: BrandEmojiPolicy.default("sparing"),
});
export type BrandVoice = z.infer<typeof BrandVoice>;

export const BrandKit = z.object({
  id: z.string().min(1),
  ownerId: z.string().default("local"),
  name: z.string().min(1),
  sourceUrl: z.string().optional(),
  /** Ingested logo asset URL (full logo). */
  logoUrl: z.string().optional(),
  /** Icon-only / cutout mark variant, when one was found or produced via RMBG. */
  logoMarkUrl: z.string().optional(),
  colors: BrandColors,
  fonts: BrandFonts,
  voice: BrandVoice,
  hashtags: z.array(z.string()).default([]),
  cta: z.string().optional(),
  tagline: z.string().optional(),
  /**
   * Resolved CaptionStyle carrying the brand colors/fonts, applied by addCaptions
   * and the farm when this kit is active. Optional — derived from colors/fonts.
   */
  captionStyle: CaptionStyle.optional(),
  /**
   * When true, auto-extraction from the source URL could not find usable colors
   * (e.g. a JS-heavy Instagram page) and sensible defaults were substituted — the
   * UI shows a "couldn't auto-extract, edit manually" flag.
   */
  autoExtractFailed: z.boolean().optional(),
  createdAt: z.number().default(0),
  updatedAt: z.number().default(0),
});
export type BrandKit = z.infer<typeof BrandKit>;

/* -------------------------------------------------------------------------- */
/* Project style & template                                                   */
/* -------------------------------------------------------------------------- */

/**
 * A project-wide visual style. Fonts are CSS font stacks (web-safe — no font
 * loading). Compositions fall back to these when an item does not specify its
 * own font/color, so applying a style restyles the whole project at once.
 */
export const ProjectStyle = z.object({
  /** Preset name, or "custom". */
  name: z.string().min(1),
  /** CSS font stack for titles (fontSize >= 64). */
  headingFont: z.string().min(1),
  /** CSS font stack for body/caption text. */
  bodyFont: z.string().min(1),
  colors: z.object({
    background: z.string(),
    text: z.string(),
    accent: z.string(),
    captionHighlight: z.string(),
  }),
  /** Default caption template name (from caption-templates). */
  captionTemplate: z.string().optional(),
});
export type ProjectStyle = z.infer<typeof ProjectStyle>;

/** A canvas/format preset an agent or the setup wizard can apply. */
export const ProjectTemplate = z.object({
  name: z.string().min(1),
  description: z.string(),
  canvas: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().positive(),
  }),
});
export type ProjectTemplate = z.infer<typeof ProjectTemplate>;

/* -------------------------------------------------------------------------- */
/* Markers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * A user-placed pin on the timeline ruler flagging a moment of interest
 * (e.g. "hook", "beat drop"). Purely informational — markers never affect
 * playback or render; they exist for navigation/annotation only.
 */
export const Marker = z.object({
  id: z.string().min(1),
  time: NonNegativeTime,
  label: z.string().default(""),
  color: z.string().optional(),
});
export type Marker = z.infer<typeof Marker>;

/* -------------------------------------------------------------------------- */
/* Project                                                                    */
/* -------------------------------------------------------------------------- */

export const Project = z.object({
  id: z.string().min(1),
  name: z.string().default("Untitled"),
  fps: z.number().positive().default(30),
  width: z.number().int().positive().default(1920),
  height: z.number().int().positive().default(1080),
  /** Force a duration; otherwise derived from item ends. */
  durationOverride: z.number().nonnegative().optional(),
  tracks: z.array(Track).default([]),
  assets: z.array(Asset).default([]),
  /**
   * Optional asset id designated as the project's style reference video
   * (Wave 3b). Its analysis (scene rhythm, tags, transcript gist) is surfaced
   * by the `viewReferenceVideo` MCP tool for style guidance — it is inspiration,
   * not timeline content.
   */
  referenceAssetId: z.string().optional(),
  /**
   * Optional project-wide visual style (fonts/colors/caption default) that
   * compositions apply as fallbacks. Set via the setup wizard or setProjectStyle.
   */
  style: ProjectStyle.optional(),
  /** Name of the template the project was created from (informational badge). */
  template: z.string().optional(),
  /**
   * Wave 17: the id of the active persona ("mode") this project is edited in.
   * Additive + optional — projects without it behave exactly as before. When
   * set, the engine injects the persona's tone/caption/meme guidance into the
   * chat system prompt and getAgentOverview, and meme/caption tools default to
   * the persona's style. The persona record itself lives in the engine
   * `personas` table (not embedded here) so it stays editable independently.
   */
  personaId: z.string().optional(),
  /**
   * M1 (Brand Kit): the id of the brand kit this project is attached to.
   * Additive + optional — projects without it behave exactly as before. When
   * set, the engine derives a ProjectStyle from the kit's colors/fonts and
   * applies it everywhere (captions/text/MG/thumbnail/farm), and injects a brand
   * block into the chat prompt + getAgentOverview. The kit record lives in the
   * engine `brand_kits` table (owner-scoped) so it stays editable independently.
   * A kit set here (or on the active persona) OVERRIDES the generic project style.
   */
  brandKitId: z.string().optional(),
  /**
   * Timeline ruler pins flagging moments of interest (Vyra parity). Additive +
   * defaulted — existing project docs without a `markers` key parse to `[]`
   * and render identically.
   */
  markers: z.array(Marker).default([]),
  /** Monotonic version, bumped by the engine on each op. */
  version: z.number().int().nonnegative().default(0),
});
export type Project = z.infer<typeof Project>;

/* -------------------------------------------------------------------------- */
/* Effect registry types                                                      */
/* -------------------------------------------------------------------------- */

export const EffectParamType = z.enum(["number", "boolean", "enum", "color"]);
export type EffectParamType = z.infer<typeof EffectParamType>;

export const EffectParamDef = z.object({
  key: z.string(),
  label: z.string(),
  type: EffectParamType,
  default: EffectParamValue,
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().optional(),
  /** For enum params. */
  options: z.array(z.string()).optional(),
  /** Whether this param can be keyframed. */
  animatable: z.boolean().default(false),
});
export type EffectParamDef = z.infer<typeof EffectParamDef>;

export const EffectDef = z.object({
  name: z.string(),
  label: z.string(),
  category: z.string(),
  description: z.string().optional(),
  params: z.array(EffectParamDef),
  /** Item types this effect applies to. */
  supportedTypes: z.array(ItemType),
});
export type EffectDef = z.infer<typeof EffectDef>;

export const EffectRegistry = z.record(EffectDef);
export type EffectRegistry = z.infer<typeof EffectRegistry>;

/* -------------------------------------------------------------------------- */
/* Helpers to construct empty documents                                       */
/* -------------------------------------------------------------------------- */

export function emptyProject(id: string, name = "Untitled"): Project {
  return Project.parse({ id, name, tracks: [], assets: [], version: 0 });
}
