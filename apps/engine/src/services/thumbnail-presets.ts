import { Project, type Item, type Track } from "@lyra/timeline";
import { nanoid } from "nanoid";

/**
 * Thumbnail preset doc builders (Wave 8H).
 *
 * A thumbnail is a single-frame Lyra Project doc rendered by `renderDocStill`.
 * Compositions are READ-ONLY here, so every visual is expressed with the
 * existing item vocabulary (text with stroke, shapes/arrows, images) positioned
 * via `transform` — where item boxes are full-canvas and centered, so
 * `transform.x/y` is a pixel offset from center and `transform.scale` scales
 * about center.
 *
 * Presets are `project.style`-aware: they seed fonts/colors from the passed
 * style (falling back to bold defaults) so a thumbnail matches the project.
 *
 * Background modes (frame / blurred-frame / solid / gradient) are pre-rendered
 * to PNG assets by the caller (see thumbnails.ts `buildBackgroundAsset`) and
 * passed in as `bgAssetId`; the frame/subject cutout come in as asset ids too.
 * These builders only assemble the doc — they never touch the DB or ffmpeg.
 */

/* -------------------------------------------------------------------------- */
/* Canvas sizes                                                               */
/* -------------------------------------------------------------------------- */

export interface CanvasSize {
  key: string;
  label: string;
  width: number;
  height: number;
}

export const CANVAS_SIZES: CanvasSize[] = [
  { key: "yt", label: "YouTube 1280×720", width: 1280, height: 720 },
  { key: "ig", label: "Instagram 1080×1350", width: 1080, height: 1350 },
  { key: "tiktok", label: "TikTok 1080×1920", width: 1080, height: 1920 },
  { key: "linkedin", label: "LinkedIn 1200×627", width: 1200, height: 627 },
];

export function canvasSize(key: string): CanvasSize {
  return CANVAS_SIZES.find((s) => s.key === key) ?? CANVAS_SIZES[0]!;
}

/* -------------------------------------------------------------------------- */
/* Style resolution                                                           */
/* -------------------------------------------------------------------------- */

export interface ThumbStyle {
  headingFont: string;
  bodyFont: string;
  text: string;
  background: string;
  accent: string;
  /** A secondary accent for gradients / VS badges (derived when absent). */
  accent2: string;
}

const HEAVY_FONT =
  "Impact, 'Arial Black', 'Haettenschweiler', 'Franklin Gothic Bold', sans-serif";
const SERIF_FONT = "Georgia, 'Times New Roman', Times, serif";

/** Merge a project style (if any) into the fields a preset needs. */
export function resolveThumbStyle(
  style:
    | {
        headingFont: string;
        bodyFont: string;
        colors: { text: string; background: string; accent: string };
      }
    | undefined,
  overrides: Partial<ThumbStyle> = {},
): ThumbStyle {
  const base: ThumbStyle = {
    headingFont: style?.headingFont ?? HEAVY_FONT,
    bodyFont: style?.bodyFont ?? "Arial, 'Helvetica Neue', sans-serif",
    text: style?.colors.text ?? "#ffffff",
    background: style?.colors.background ?? "#0b0b12",
    accent: style?.colors.accent ?? "#ffd400",
    accent2: shift(style?.colors.accent ?? "#ff2d6b"),
  };
  return { ...base, ...overrides };
}

/** Produce a distinct partner color for a base hex (hue-shift-ish). */
function shift(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return "#ff2d6b";
  const n = parseInt(m[1]!, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  // Rotate channels for a contrasting partner tone.
  return rgb(b, r, g);
}
function rgb(r: number, g: number, b: number): string {
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

/* -------------------------------------------------------------------------- */
/* Item builders                                                              */
/* -------------------------------------------------------------------------- */

/** The single visible frame lives on [0, DUR) — 1s at 30fps. */
const DUR = 1;

interface Ctx {
  w: number;
  h: number;
  trackId: string;
}

function id(prefix: string): string {
  return `${prefix}_${nanoid(6)}`;
}

/** A full-canvas cover image (background frame / gradient / blurred frame). */
function coverImage(assetId: string, ctx: Ctx, scale = 1): Item {
  return {
    id: id("image"),
    type: "image",
    assetId,
    start: 0,
    end: DUR,
    trackId: ctx.trackId,
    locked: false,
    effects: [],
    keyframes: [],
    transform: { x: 0, y: 0, scale, rotation: 0, opacity: 1 },
  } as Item;
}

/** Cover a source frame across the whole canvas (accounting for aspect). */
function coverScale(
  ctx: Ctx,
  src: { width?: number; height?: number } | undefined,
): number {
  if (!src?.width || !src?.height) return 1;
  // ImageItemView uses objectFit:contain in a full-canvas box, so the image is
  // letterboxed to fit. Scale up by the larger ratio to fully cover.
  const fit = Math.min(ctx.w / src.width, ctx.h / src.height);
  const cover = Math.max(ctx.w / src.width, ctx.h / src.height);
  return cover / fit;
}

/** A placed subject cutout (transparent PNG), sized as a fraction of canvas h. */
function subjectImage(
  assetId: string,
  ctx: Ctx,
  opts: {
    heightFrac: number;
    x: number;
    y: number;
    outline?: boolean;
    outlineColor?: string;
    src?: { width?: number; height?: number };
  },
): Item[] {
  const src = opts.src;
  // Base contain-fit scale to make the subject `heightFrac` of canvas height.
  const targetH = ctx.h * opts.heightFrac;
  let scale = 1;
  if (src?.width && src?.height) {
    const fit = Math.min(ctx.w / src.width, ctx.h / src.height);
    const drawnH = src.height * fit;
    scale = targetH / drawnH;
  } else {
    scale = opts.heightFrac;
  }

  const items: Item[] = [];

  // Outline: a stack of duplicated tinted layers behind, each nudged, giving a
  // hand-cut sticker edge. (compositions are read-only; drop-shadow at 8
  // directions approximates a solid outline without new engine code.)
  if (opts.outline) {
    const oc = opts.outlineColor ?? "#ffffff";
    items.push({
      id: id("image"),
      type: "image",
      assetId,
      start: 0,
      end: DUR,
      trackId: ctx.trackId,
      locked: false,
      keyframes: [],
      transform: { x: opts.x, y: opts.y, scale: scale * 1.03, rotation: 0, opacity: 1 },
      effects: outlineEffects(oc),
    } as Item);
  }

  items.push({
    id: id("image"),
    type: "image",
    assetId,
    start: 0,
    end: DUR,
    trackId: ctx.trackId,
    locked: false,
    keyframes: [],
    transform: { x: opts.x, y: opts.y, scale, rotation: 0, opacity: 1 },
    effects: [
      {
        id: "effect_1",
        name: "drop-shadow",
        params: { offsetX: 0, offsetY: 18, blur: 40, color: "#000000", opacity: 0.55 },
        enabled: true,
      },
    ],
  } as Item);

  return items;
}

/**
 * Cardinal-direction drop-shadow stack that reads as a solid sticker outline.
 *
 * Each `drop-shadow` becomes a chained CSS `filter` convolution over the whole
 * (large) subject image. Under the software GL renderer (swiftshader) used for
 * stills/export, chaining many of these over a full-height cutout is
 * pathologically slow and blows the render timeout, so we use 4 cardinal
 * offsets (not 8) with a slightly larger blur to keep the ring visually solid
 * while staying an order of magnitude cheaper to rasterize.
 */
function outlineEffects(color: string) {
  const R = 9;
  const dirs = [
    [R, 0],
    [-R, 0],
    [0, R],
    [0, -R],
  ];
  return dirs.map((d, i) => ({
    id: `effect_${i + 1}`,
    name: "drop-shadow" as const,
    params: { offsetX: d[0]!, offsetY: d[1]!, blur: 3, color, opacity: 1 },
    enabled: true,
  }));
}

/** Left margin (px) for left-aligned text so it doesn't touch the canvas edge. */
function LEFT_MARGIN(ctx: Ctx): number {
  return Math.round(ctx.w * 0.05);
}

/**
 * Cap a left-aligned title's font size so the widest LINE fits within the
 * available width (canvas minus the left margin minus a right gutter). Heavy
 * condensed display fonts average ~`avgCharW`×fontSize per glyph.
 */
function fitLeftFontSize(
  text: string,
  ctx: Ctx,
  desired: number,
  rightGutterFrac = 0.5,
  avgCharW = 0.52,
): number {
  const longest = text
    .split(/\n/)
    .reduce((m, line) => Math.max(m, line.length), 1);
  const avail = ctx.w * (1 - 0.05 - rightGutterFrac);
  const maxByWidth = avail / (longest * avgCharW);
  return Math.max(24, Math.round(Math.min(desired, maxByWidth)));
}

/** Cap a CENTERED title's font size so it fits the given usable width fraction. */
function fitCenterFontSize(
  text: string,
  ctx: Ctx,
  desired: number,
  widthFrac = 0.9,
  avgCharW = 0.52,
): number {
  const longest = text
    .split(/\n/)
    .reduce((m, line) => Math.max(m, line.length), 1);
  const avail = ctx.w * widthFrac;
  const maxByWidth = avail / (longest * avgCharW);
  return Math.max(24, Math.round(Math.min(desired, maxByWidth)));
}

interface TextOpts {
  x?: number;
  y?: number;
  fontSize: number;
  fill: string;
  font: string;
  align?: "left" | "center" | "right";
  strokeColor?: string;
  strokeWidth?: number;
  shadow?: boolean;
  bg?: { color: string; padding: number; radius: number };
  rotation?: number;
}

function textItem(text: string, ctx: Ctx, o: TextOpts): Item {
  const effects = o.shadow
    ? [
        {
          id: "effect_1",
          name: "drop-shadow",
          params: { offsetX: 0, offsetY: 8, blur: 18, color: "#000000", opacity: 0.8 },
          enabled: true,
        },
      ]
    : [];
  return {
    id: id("text"),
    type: "text",
    text,
    start: 0,
    end: DUR,
    trackId: ctx.trackId,
    locked: false,
    keyframes: [],
    effects,
    fontFamily: o.font,
    fontSize: o.fontSize,
    fill: o.fill,
    align: o.align ?? "center",
    stroke:
      o.strokeWidth && o.strokeWidth > 0
        ? { color: o.strokeColor ?? "#000000", width: o.strokeWidth }
        : undefined,
    background: o.bg,
    transform: {
      x: o.x ?? 0,
      y: o.y ?? 0,
      scale: 1,
      rotation: o.rotation ?? 0,
      opacity: 1,
    },
  } as Item;
}

function rectShape(
  ctx: Ctx,
  o: { fill: string; scale: number; x?: number; y?: number; rotation?: number; opacity?: number },
): Item {
  return {
    id: id("shape"),
    type: "shape",
    shape: "rect",
    fill: o.fill,
    start: 0,
    end: DUR,
    trackId: ctx.trackId,
    locked: false,
    keyframes: [],
    effects: [],
    transform: {
      x: o.x ?? 0,
      y: o.y ?? 0,
      scale: o.scale,
      rotation: o.rotation ?? 0,
      opacity: o.opacity ?? 1,
    },
  } as Item;
}

function arrowShape(
  ctx: Ctx,
  from: { x: number; y: number },
  to: { x: number; y: number },
  color: string,
  width = 22,
): Item {
  return {
    id: id("shape"),
    type: "shape",
    shape: "arrow",
    fill: color,
    stroke: { color, width },
    points: [from, to],
    start: 0,
    end: DUR,
    trackId: ctx.trackId,
    locked: false,
    keyframes: [],
    effects: [
      {
        id: "effect_1",
        name: "drop-shadow",
        params: { offsetX: 0, offsetY: 6, blur: 12, color: "#000000", opacity: 0.5 },
        enabled: true,
      },
    ],
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
  } as Item;
}

function lineShape(
  ctx: Ctx,
  from: { x: number; y: number },
  to: { x: number; y: number },
  color: string,
  width = 8,
): Item {
  return {
    id: id("shape"),
    type: "shape",
    shape: "line",
    fill: color,
    stroke: { color, width },
    points: [from, to],
    start: 0,
    end: DUR,
    trackId: ctx.trackId,
    locked: false,
    keyframes: [],
    effects: [],
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
  } as Item;
}

function ellipseShape(
  ctx: Ctx,
  o: { fill: string; strokeColor?: string; strokeWidth?: number; scale: number; x?: number; y?: number },
): Item {
  return {
    id: id("shape"),
    type: "shape",
    shape: "ellipse",
    fill: o.fill,
    stroke:
      o.strokeWidth && o.strokeWidth > 0
        ? { color: o.strokeColor ?? "#ffffff", width: o.strokeWidth }
        : undefined,
    start: 0,
    end: DUR,
    trackId: ctx.trackId,
    locked: false,
    keyframes: [],
    effects: [],
    transform: { x: o.x ?? 0, y: o.y ?? 0, scale: o.scale, rotation: 0, opacity: 1 },
  } as Item;
}

/* -------------------------------------------------------------------------- */
/* Preset registry                                                            */
/* -------------------------------------------------------------------------- */

export interface PresetInput {
  title: string;
  subtitle?: string;
  /** Full-canvas background image asset id (frame/gradient/blur/solid). */
  bgAssetId?: string;
  /** Subject cutout (transparent PNG) asset id. */
  subjectAssetId?: string;
  /** Raw frame asset id (before cutout) — used by Before/After split. */
  frameAssetId?: string;
  /** Source dimensions of the subject cutout, for accurate sizing. */
  subjectSrc?: { width?: number; height?: number };
  emoji?: string;
}

export interface ThumbnailPresetDef {
  name: string;
  label: string;
  description: string;
  /** Whether this preset benefits from a subject cutout. */
  usesSubject: boolean;
  build: (
    input: PresetInput,
    ctx: Ctx,
    style: ThumbStyle,
  ) => Item[];
}

/** Split words into ~N lines for big stacked titles. */
function topWords(title: string, n: number): string {
  const words = title.trim().split(/\s+/).slice(0, n);
  return words.join(" ");
}

export const THUMBNAIL_PRESETS: ThumbnailPresetDef[] = [
  {
    name: "big-bold",
    label: "Big Bold",
    description:
      "Huge stacked stroked title with a cutout subject overlapping the text edge and a burst accent shape.",
    usesSubject: true,
    build: (input, ctx, s) => {
      const items: Item[] = [];
      if (input.bgAssetId) items.push(coverImage(input.bgAssetId, ctx));
      // Accent burst behind text (a rotated square reading as a starburst block).
      items.push(
        rectShape(ctx, {
          fill: s.accent,
          scale: 0.9,
          x: -ctx.w * 0.18,
          y: -ctx.h * 0.22,
          rotation: 12,
          opacity: 0.92,
        }),
      );
      // Subject on the right, large, overlapping.
      if (input.subjectAssetId) {
        items.push(
          ...subjectImage(input.subjectAssetId, ctx, {
            heightFrac: 0.92,
            x: ctx.w * 0.26,
            y: ctx.h * 0.04,
            outline: true,
            outlineColor: "#ffffff",
            src: input.subjectSrc,
          }),
        );
      }
      // Big three-word title, left, stacked, thick black stroke. Font size is
      // capped by the longest word so it never runs off the canvas edge.
      const words = topWords(input.title, 3).toUpperCase();
      const fs = fitLeftFontSize(words, ctx, ctx.h * 0.2, 0.6);
      items.push(
        textItem(words, ctx, {
          x: LEFT_MARGIN(ctx),
          y: -ctx.h * 0.12,
          fontSize: fs,
          fill: s.text,
          font: s.headingFont,
          align: "left",
          strokeColor: "#000000",
          strokeWidth: Math.round(fs * 0.08),
          shadow: true,
        }),
      );
      if (input.subtitle) {
        items.push(
          textItem(input.subtitle.toUpperCase(), ctx, {
            x: LEFT_MARGIN(ctx),
            y: ctx.h * 0.26,
            fontSize: Math.round(ctx.h * 0.07),
            fill: "#111111",
            font: s.bodyFont,
            align: "left",
            bg: { color: s.accent, padding: 18, radius: 10 },
          }),
        );
      }
      return items;
    },
  },
  {
    name: "tech-clean",
    label: "Tech Clean",
    description:
      "Left-aligned title with an accent underline, subject on the right, soft gradient background.",
    usesSubject: true,
    build: (input, ctx, s) => {
      const items: Item[] = [];
      if (input.bgAssetId) items.push(coverImage(input.bgAssetId, ctx));
      if (input.subjectAssetId) {
        items.push(
          ...subjectImage(input.subjectAssetId, ctx, {
            heightFrac: 0.98,
            x: ctx.w * 0.28,
            y: ctx.h * 0.02,
            outline: false,
            src: input.subjectSrc,
          }),
        );
      }
      const fs = fitLeftFontSize(input.title, ctx, ctx.h * 0.14, 0.42);
      const titleY = -ctx.h * 0.08;
      items.push(
        textItem(input.title, ctx, {
          x: LEFT_MARGIN(ctx),
          y: titleY,
          fontSize: fs,
          fill: s.text,
          font: s.headingFont,
          align: "left",
          shadow: true,
        }),
      );
      // Accent underline: a bold horizontal line beneath the title, from the
      // left margin across the estimated title width.
      const underlineY = ctx.h / 2 + titleY + fs * 0.72;
      const titleW = Math.min(ctx.w * 0.5, input.title.length * fs * 0.52);
      items.push(
        lineShape(
          ctx,
          { x: ctx.w * 0.05, y: underlineY },
          { x: ctx.w * 0.05 + titleW, y: underlineY },
          s.accent,
          Math.max(6, Math.round(ctx.h * 0.014)),
        ),
      );
      if (input.subtitle) {
        items.push(
          textItem(input.subtitle, ctx, {
            x: LEFT_MARGIN(ctx),
            y: ctx.h * 0.14,
            fontSize: Math.round(ctx.h * 0.06),
            fill: s.accent,
            font: s.bodyFont,
            align: "left",
          }),
        );
      }
      return items;
    },
  },
  {
    name: "vlog-pop",
    label: "Vlog Pop",
    description:
      "Rounded sticker title, a bold arrow pointing at the subject, and an emoji.",
    usesSubject: true,
    build: (input, ctx, s) => {
      const items: Item[] = [];
      if (input.bgAssetId) items.push(coverImage(input.bgAssetId, ctx));
      if (input.subjectAssetId) {
        items.push(
          ...subjectImage(input.subjectAssetId, ctx, {
            heightFrac: 0.9,
            x: ctx.w * 0.2,
            y: ctx.h * 0.06,
            outline: true,
            outlineColor: s.accent,
            src: input.subjectSrc,
          }),
        );
      }
      // Arrow from title toward subject.
      items.push(
        arrowShape(
          ctx,
          { x: ctx.w * 0.36, y: ctx.h * 0.34 },
          { x: ctx.w * 0.56, y: ctx.h * 0.46 },
          s.accent,
          Math.round(ctx.h * 0.03),
        ),
      );
      const fs = fitCenterFontSize(input.title, ctx, ctx.h * 0.11, 0.6);
      items.push(
        textItem(input.title, ctx, {
          x: -ctx.w * 0.12,
          y: -ctx.h * 0.28,
          fontSize: fs,
          fill: "#111111",
          font: s.headingFont,
          align: "center",
          bg: { color: s.accent, padding: 26, radius: 40 },
          shadow: true,
        }),
      );
      if (input.emoji) {
        items.push(
          textItem(input.emoji, ctx, {
            x: -ctx.w * 0.3,
            y: ctx.h * 0.28,
            fontSize: Math.round(ctx.h * 0.18),
            fill: "#ffffff",
            font: s.bodyFont,
          }),
        );
      }
      if (input.subtitle) {
        items.push(
          textItem(input.subtitle, ctx, {
            x: -ctx.w * 0.12,
            y: -ctx.h * 0.12,
            fontSize: Math.round(ctx.h * 0.05),
            fill: "#ffffff",
            font: s.bodyFont,
            strokeColor: "#000000",
            strokeWidth: 3,
          }),
        );
      }
      return items;
    },
  },
  {
    name: "before-after",
    label: "Before / After",
    description:
      "Diagonal split of two frames with a VS badge in the middle.",
    usesSubject: false,
    build: (input, ctx, s) => {
      const items: Item[] = [];
      // Right half: the frame (or background), full cover.
      const frame = input.bgAssetId ?? input.frameAssetId;
      if (frame) items.push(coverImage(frame, ctx));
      // Left half: a solid/subject panel clipped diagonally via a rotated rect.
      items.push(
        rectShape(ctx, {
          fill: s.background,
          scale: 3,
          x: -ctx.w * 0.55,
          y: 0,
          rotation: 12,
          opacity: 0.96,
        }),
      );
      if (input.subjectAssetId) {
        items.push(
          ...subjectImage(input.subjectAssetId, ctx, {
            heightFrac: 0.86,
            x: -ctx.w * 0.24,
            y: ctx.h * 0.06,
            outline: false,
            src: input.subjectSrc,
          }),
        );
      }
      // Labels.
      items.push(
        textItem("BEFORE", ctx, {
          x: -ctx.w * 0.26,
          y: -ctx.h * 0.36,
          fontSize: Math.round(ctx.h * 0.08),
          fill: s.text,
          font: s.headingFont,
          strokeColor: "#000000",
          strokeWidth: 5,
        }),
      );
      items.push(
        textItem("AFTER", ctx, {
          x: ctx.w * 0.26,
          y: -ctx.h * 0.36,
          fontSize: Math.round(ctx.h * 0.08),
          fill: s.accent,
          font: s.headingFont,
          strokeColor: "#000000",
          strokeWidth: 5,
        }),
      );
      // VS badge: an accent circle + VS text, centered.
      items.push(ellipseShape(ctx, { fill: s.accent2, strokeColor: "#ffffff", strokeWidth: 8, scale: 0.34 }));
      items.push(
        textItem("VS", ctx, {
          x: 0,
          y: 0,
          fontSize: Math.round(ctx.h * 0.13),
          fill: "#ffffff",
          font: s.headingFont,
          strokeColor: "#000000",
          strokeWidth: 4,
        }),
      );
      if (input.title) {
        items.push(
          textItem(input.title.toUpperCase(), ctx, {
            x: 0,
            y: ctx.h * 0.38,
            fontSize: Math.round(ctx.h * 0.06),
            fill: "#ffffff",
            font: s.bodyFont,
            bg: { color: "#000000cc", padding: 16, radius: 8 },
          }),
        );
      }
      return items;
    },
  },
  {
    name: "reaction",
    label: "Reaction",
    description:
      "Zoomed subject face in a circle crop with a shocked emoji and a red arrow.",
    usesSubject: true,
    build: (input, ctx, s) => {
      const items: Item[] = [];
      if (input.bgAssetId) items.push(coverImage(input.bgAssetId, ctx));
      // Big red arrow first (behind circle) pointing at the face.
      items.push(
        arrowShape(
          ctx,
          { x: -ctx.w * 0.36, y: ctx.h * 0.34 },
          { x: -ctx.w * 0.12, y: ctx.h * 0.12 },
          "#ff2020",
          Math.round(ctx.h * 0.035),
        ),
      );
      // Circle ring around the subject.
      items.push(
        ellipseShape(ctx, {
          fill: "#00000000",
          strokeColor: s.accent,
          strokeWidth: Math.round(ctx.h * 0.02),
          scale: 1.25,
          x: ctx.w * 0.16,
          y: -ctx.h * 0.04,
        }),
      );
      if (input.subjectAssetId) {
        // Circle-crop the subject via an ellipse mask on the image item.
        const sub = subjectImage(input.subjectAssetId, ctx, {
          heightFrac: 1.15,
          x: ctx.w * 0.16,
          y: -ctx.h * 0.04,
          outline: false,
          src: input.subjectSrc,
        });
        for (const it of sub) {
          (it as { mask?: unknown }).mask = {
            shape: "ellipse",
            points: [
              { x: 0.3, y: 0.18 },
              { x: 0.7, y: 0.62 },
            ],
            feather: 2,
            inverted: false,
            keyframes: [],
          };
        }
        items.push(...sub);
      }
      // Shocked emoji.
      items.push(
        textItem(input.emoji ?? "😱", ctx, {
          x: -ctx.w * 0.28,
          y: -ctx.h * 0.26,
          fontSize: Math.round(ctx.h * 0.22),
          fill: "#ffffff",
          font: s.bodyFont,
        }),
      );
      const fs = fitCenterFontSize(input.title.toUpperCase(), ctx, ctx.h * 0.12, 0.6);
      items.push(
        textItem(input.title.toUpperCase(), ctx, {
          x: -ctx.w * 0.16,
          y: ctx.h * 0.34,
          fontSize: fs,
          fill: "#fff200",
          font: s.headingFont,
          align: "center",
          strokeColor: "#000000",
          strokeWidth: Math.round(fs * 0.09),
          shadow: true,
        }),
      );
      return items;
    },
  },
  {
    name: "minimal-luxe",
    label: "Minimal Luxe",
    description:
      "Serif title on a dark gradient with a thin elegant frame border.",
    usesSubject: false,
    build: (input, ctx, s) => {
      const items: Item[] = [];
      if (input.bgAssetId) items.push(coverImage(input.bgAssetId, ctx));
      if (input.subjectAssetId) {
        items.push(
          ...subjectImage(input.subjectAssetId, ctx, {
            heightFrac: 1.0,
            x: 0,
            y: ctx.h * 0.02,
            outline: false,
            src: input.subjectSrc,
          }),
        );
      }
      // Thin frame border: a large accent ellipse? No — use two thin rects as a
      // border via an outlined rect. Simplest: an outlined ellipse is wrong for
      // a frame; use a big rect with only stroke.
      items.push({
        id: id("shape"),
        type: "shape",
        shape: "rect",
        fill: "#00000000",
        stroke: { color: s.accent, width: Math.max(2, Math.round(ctx.h * 0.006)) },
        start: 0,
        end: DUR,
        trackId: ctx.trackId,
        locked: false,
        keyframes: [],
        effects: [],
        transform: { x: 0, y: 0, scale: 2.15, rotation: 0, opacity: 0.9 },
      } as Item);
      const fs = fitCenterFontSize(input.title, ctx, ctx.h * 0.11, 0.78, 0.5);
      items.push(
        textItem(input.title, ctx, {
          x: 0,
          y: -ctx.h * 0.02,
          fontSize: fs,
          fill: s.text,
          font: SERIF_FONT,
          align: "center",
          shadow: true,
        }),
      );
      if (input.subtitle) {
        items.push(
          textItem(input.subtitle.toUpperCase(), ctx, {
            x: 0,
            y: ctx.h * 0.14,
            fontSize: Math.round(ctx.h * 0.04),
            fill: s.accent,
            font: s.bodyFont,
            align: "center",
          }),
        );
      }
      return items;
    },
  },
];

export function getThumbnailPreset(name: string): ThumbnailPresetDef | undefined {
  return THUMBNAIL_PRESETS.find((p) => p.name === name);
}

/* -------------------------------------------------------------------------- */
/* Doc assembly                                                               */
/* -------------------------------------------------------------------------- */

export interface BuildDocOptions {
  projectId: string;
  presetName: string;
  input: PresetInput;
  width: number;
  height: number;
  fps?: number;
  style?: {
    headingFont: string;
    bodyFont: string;
    colors: { text: string; background: string; accent: string; captionHighlight: string };
    name: string;
    captionTemplate?: string;
  };
  /** Assets to embed in the doc (so renderDocStill can resolve them). */
  assets?: Project["assets"];
}

/**
 * Build a complete single-frame Project doc from a preset. The doc carries all
 * needed assets inline so it renders standalone. Everything on one overlay
 * track. Parsed through the schema so it is guaranteed valid.
 */
export function buildThumbnailDoc(opts: BuildDocOptions): Project {
  const preset = getThumbnailPreset(opts.presetName) ?? THUMBNAIL_PRESETS[0]!;
  const fps = opts.fps ?? 30;
  const ctx: Ctx = { w: opts.width, h: opts.height, trackId: "overlay_1" };
  const style = resolveThumbStyle(opts.style);
  const items = preset.build(opts.input, ctx, style);

  const track: Track = {
    id: "overlay_1",
    index: 1,
    kind: "overlay",
    items,
  };

  const doc = {
    id: opts.projectId,
    name: "thumbnail",
    fps,
    width: opts.width,
    height: opts.height,
    durationOverride: DUR,
    tracks: [track],
    assets: opts.assets ?? [],
    style: opts.style,
    version: 0,
  };
  return Project.parse(doc);
}

export { DUR as THUMBNAIL_FRAME_DURATION };
