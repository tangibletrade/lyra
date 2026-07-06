import { z } from "zod";

/**
 * Layout DSL (M2, Moda-inspired) — a higher-level POSITIONING vocabulary so the
 * agent + presets can say "put the title at `lower-third`" instead of computing
 * raw x/y from the canvas dimensions ("Flexbox for LLMs").
 *
 * `resolveLayout(spec, canvas, box?)` maps a {@link LayoutAnchor} to the SAME
 * `{x, y}` transform offset every add tool already accepts — a pixel offset from
 * the item's natural (centered) position, origin top-left, matching
 * `transform.x`/`transform.y` semantics used by the compositions renderer and
 * the preview-overlay collision math (see apps/web/components/preview-overlays).
 *
 * Pure + dependency-free: canvas is `{width,height}`, the optional item `box` is
 * `{w,h}` in canvas pixels (its rendered content size). When a box is known,
 * edge zones keep the item fully ON canvas (e.g. `bottom` sits the box ABOVE the
 * bottom edge instead of overflowing); without a box the anchor still resolves
 * to a sensible offset (box treated as zero-size / a point).
 */

/* -------------------------------------------------------------------------- */
/* Shared social occlusion rects (moved here from preview-overlays so BOTH the  */
/* web preview and the engine layout resolver read ONE table).                  */
/* -------------------------------------------------------------------------- */

/** A rectangle expressed as FRACTIONS (0..1) of the canvas/video rect. */
export interface FracRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A labelled fractional occlusion region (platform UI covering the video). */
export interface FracOcclusion extends FracRect {
  label: string;
}

/**
 * Vertical-social occlusion + title-safe geometry, as fractions of the video
 * rect. This is the single source of truth shared by:
 *   - the web platform-preview overlays (apps/web/.../platforms.ts re-imports it)
 *   - the engine layout resolver (`safe-zone-centered` / `title-safe` anchors)
 * so text never lands under the like button / caption band.
 */
export interface SocialSurface {
  /** Regions where platform chrome covers the video (right rail, caption band…). */
  occlusions: FracOcclusion[];
  /** Title-safe rectangle — keep key content inside. */
  titleSafe: FracRect;
}

export const SOCIAL_SURFACES = {
  tiktok: {
    occlusions: [
      { x: 0.85, y: 0.4, w: 0.15, h: 0.5, label: "TikTok action rail" },
      { x: 0, y: 0.8, w: 0.86, h: 0.2, label: "TikTok caption area" },
      { x: 0.2, y: 0, w: 0.6, h: 0.08, label: "TikTok top tabs" },
    ],
    titleSafe: { x: 0.06, y: 0.12, w: 0.76, h: 0.6 },
  },
  reels: {
    occlusions: [
      { x: 0.86, y: 0.42, w: 0.14, h: 0.42, label: "Reels action rail" },
      { x: 0, y: 0.82, w: 0.86, h: 0.18, label: "Reels caption area" },
      { x: 0, y: 0, w: 0.7, h: 0.08, label: "Reels top bar" },
    ],
    titleSafe: { x: 0.06, y: 0.12, w: 0.78, h: 0.62 },
  },
  shorts: {
    occlusions: [
      { x: 0.85, y: 0.44, w: 0.15, h: 0.44, label: "Shorts action rail" },
      { x: 0, y: 0.82, w: 0.86, h: 0.18, label: "Shorts title / subscribe" },
      { x: 0, y: 0.95, w: 1, h: 0.05, label: "Shorts seek bar" },
    ],
    titleSafe: { x: 0.06, y: 0.1, w: 0.78, h: 0.64 },
  },
} as const satisfies Record<string, SocialSurface>;

export type SocialSurfaceId = keyof typeof SOCIAL_SURFACES;

/**
 * The default social surface the layout resolver uses for `safe-zone-centered`
 * and `title-safe` when no explicit `platform` is given. TikTok has the most
 * aggressive right-rail + caption band, so honoring it keeps content clear on
 * every vertical platform (the union is dominated by TikTok's rects).
 */
export const DEFAULT_SOCIAL_SURFACE: SocialSurfaceId = "tiktok";

/* -------------------------------------------------------------------------- */
/* LayoutAnchor spec                                                          */
/* -------------------------------------------------------------------------- */

/** Named positioning zones understood by {@link resolveLayout}. */
export const LayoutZone = z.enum([
  // 3×3 grid.
  "top-left",
  "top",
  "top-right",
  "left",
  "center",
  "right",
  "bottom-left",
  "bottom",
  "bottom-right",
  // Creator-specific.
  "lower-third",
  "upper-third",
  "title-safe",
  "safe-zone-centered",
  "thumb-focus",
]);
export type LayoutZone = z.infer<typeof LayoutZone>;

const insetSchema = z.union([
  z.number(),
  z.object({ x: z.number(), y: z.number() }),
]);

/**
 * A layout anchor: a named `zone` plus optional nudges. `inset` pulls the item
 * IN from the edges of its zone (a single number = both axes, or `{x,y}`).
 * `offset` is a final raw pixel nudge added after resolution.
 */
export const LayoutAnchor = z.object({
  zone: LayoutZone,
  inset: insetSchema.optional(),
  offset: z.object({ x: z.number(), y: z.number() }).optional(),
  /** Which social surface's safe zone to honor (safe-zone-centered/title-safe). */
  platform: z.enum(["tiktok", "reels", "shorts"]).optional(),
});
export type LayoutAnchor = z.infer<typeof LayoutAnchor>;

export interface Canvas {
  width: number;
  height: number;
}

/** The item's rendered content size (canvas px). Optional — defaults to a point. */
export interface ItemBox {
  w: number;
  h: number;
}

export interface LayoutResult {
  x: number;
  y: number;
}

/* -------------------------------------------------------------------------- */
/* Resolver                                                                   */
/* -------------------------------------------------------------------------- */

function normInset(inset: LayoutAnchor["inset"]): { x: number; y: number } {
  if (inset == null) return { x: 0, y: 0 };
  if (typeof inset === "number") return { x: inset, y: inset };
  return { x: inset.x, y: inset.y };
}

/** Pixel-space occlusion rect for a fractional rect on this canvas. */
function fracToPx(r: FracRect, canvas: Canvas) {
  return {
    x: r.x * canvas.width,
    y: r.y * canvas.height,
    w: r.w * canvas.width,
    h: r.h * canvas.height,
  };
}

/**
 * Resolve a {@link LayoutAnchor} against the canvas (and the item's box, when
 * known) to a `{x, y}` transform offset — the SAME offset the add tools accept.
 *
 * The item's natural position is CENTERED on the canvas (this is how the
 * compositions renderer places items: full-canvas wrapper, content flex-centered,
 * then translated by (x,y)). So a returned offset moves the item's CENTER to the
 * target center: `offset = targetCenter − canvasCenter`. Edge zones account for
 * the box's half-extent so the box sits fully on-canvas.
 */
export function resolveLayout(
  spec: LayoutAnchor | LayoutZone,
  canvas: Canvas,
  box?: ItemBox,
): LayoutResult {
  const anchor: LayoutAnchor =
    typeof spec === "string" ? { zone: spec } : spec;
  const { width: W, height: H } = canvas;
  const bw = box?.w ?? 0;
  const bh = box?.h ?? 0;
  const halfW = bw / 2;
  const halfH = bh / 2;
  const cx = W / 2;
  const cy = H / 2;
  const inset = normInset(anchor.inset);

  // targetCx / targetCy = where we want the item's CENTER to land (canvas px).
  let targetCx = cx;
  let targetCy = cy;

  // Edge extents: the closest a box CENTER can get to an edge and stay on-canvas.
  const leftC = halfW + inset.x;
  const rightC = W - halfW - inset.x;
  const topC = halfH + inset.y;
  const bottomC = H - halfH - inset.y;

  switch (anchor.zone) {
    case "top-left":
      targetCx = leftC;
      targetCy = topC;
      break;
    case "top":
      targetCx = cx;
      targetCy = topC;
      break;
    case "top-right":
      targetCx = rightC;
      targetCy = topC;
      break;
    case "left":
      targetCx = leftC;
      targetCy = cy;
      break;
    case "center":
      targetCx = cx;
      targetCy = cy;
      break;
    case "right":
      targetCx = rightC;
      targetCy = cy;
      break;
    case "bottom-left":
      targetCx = leftC;
      targetCy = bottomC;
      break;
    case "bottom":
      targetCx = cx;
      targetCy = bottomC;
      break;
    case "bottom-right":
      targetCx = rightC;
      targetCy = bottomC;
      break;
    case "upper-third":
      // Center of the item sits at 1/6 down (middle of the top third), but never
      // let the box overflow the top edge.
      targetCx = cx;
      targetCy = Math.max(topC, H / 6);
      break;
    case "lower-third":
      // Center of the item sits at 5/6 down (middle of the bottom third), but
      // never let the box overflow the bottom edge — sits ABOVE it.
      targetCx = cx;
      targetCy = Math.min(bottomC, (5 * H) / 6);
      break;
    case "title-safe": {
      const surface = SOCIAL_SURFACES[anchor.platform ?? DEFAULT_SOCIAL_SURFACE];
      const rect = fracToPx(surface.titleSafe, canvas);
      targetCx = rect.x + rect.w / 2;
      targetCy = rect.y + rect.h / 2;
      break;
    }
    case "safe-zone-centered": {
      // Center within the canvas region that AVOIDS the platform chrome. We take
      // the canvas, subtract the top band (tabs), bottom band (caption), and the
      // right rail (action buttons), then center the item in what's left.
      const surface = SOCIAL_SURFACES[anchor.platform ?? DEFAULT_SOCIAL_SURFACE];
      const occ = surface.occlusions.map((o) => fracToPx(o, canvas));
      // Right edge of usable area = left edge of the right-most rail that starts
      // in the right half of the canvas.
      let usableRight = W;
      let usableTop = 0;
      let usableBottom = H;
      for (const o of occ) {
        const spansFullWidth = o.w >= W * 0.6;
        if (spansFullWidth) {
          // Horizontal band (top tabs / bottom caption): clip top/bottom.
          if (o.y < H / 2) usableTop = Math.max(usableTop, o.y + o.h);
          else usableBottom = Math.min(usableBottom, o.y);
        } else if (o.x >= W / 2) {
          // Right-side rail: clip the usable right edge.
          usableRight = Math.min(usableRight, o.x);
        }
      }
      targetCx = (0 + usableRight) / 2 + inset.x;
      targetCy = (usableTop + usableBottom) / 2;
      // Keep the box on-canvas within the usable region.
      targetCx = Math.min(Math.max(targetCx, halfW), W - halfW);
      targetCy = Math.min(
        Math.max(targetCy, usableTop + halfH),
        usableBottom - halfH,
      );
      break;
    }
    case "thumb-focus": {
      // Thumbnail focal point: upper-center, ~38% down — where a face/subject
      // reads best in a grid thumbnail. Kept clear of the very top.
      targetCx = cx;
      targetCy = Math.max(topC, H * 0.38);
      break;
    }
  }

  // offset from canvas center → the transform x/y the renderer applies.
  const x = targetCx - cx + (anchor.offset?.x ?? 0);
  const y = targetCy - cy + (anchor.offset?.y ?? 0);
  return { x: Math.round(x), y: Math.round(y) };
}

/**
 * The list of anchor zone names, for tool descriptions / overview docs.
 */
export const LAYOUT_ZONE_NAMES = LayoutZone.options as readonly LayoutZone[];
