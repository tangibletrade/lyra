import { SOCIAL_SURFACES } from "@lyra/timeline";
import type { OcclusionRect } from "./collision";

/**
 * Platform preview definitions. Everything is expressed as FRACTIONS of the
 * displayed video rect (0..1), so a definition scales to any preview size and
 * any canvas aspect (the video is letterboxed into the phone frame; the chrome
 * is drawn over the video rect). Occlusion + title-safe rects are converted to
 * canvas pixels by the collision layer using the project's width/height.
 *
 * M2: the vertical-social occlusion + title-safe geometry (tiktok/reels/shorts)
 * now lives in `@lyra/timeline`'s SOCIAL_SURFACES so the engine layout resolver
 * (`safe-zone-centered` / `title-safe` anchors) and this preview read ONE table.
 * This file keeps the preview-only chrome metadata (label/aspect/frame) and the
 * platforms that have no occlusions (youtube/linkedin) here.
 */

export type PlatformId =
  | "none"
  | "tiktok"
  | "reels"
  | "shorts"
  | "youtube"
  | "linkedin";

export interface FracRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlatformDef {
  id: PlatformId;
  label: string;
  /** Target aspect (w/h) of the platform surface. Video letterboxes into it. */
  aspect: number;
  /** Whether the surface is a tall phone frame vs a landscape/feed card. */
  frame: "phone" | "landscape" | "feed";
  /**
   * Occlusion regions where platform UI covers the video, as fractions of the
   * VIDEO rect. Empty for platforms that render chrome outside the video
   * (YouTube desktop-ish mobile, LinkedIn feed).
   */
  occlusions: ReadonlyArray<FracRect & { label: string }>;
  /** Title-safe rectangle (green) — keep key content inside. */
  titleSafe: FracRect;
}

export const PLATFORMS: Record<Exclude<PlatformId, "none">, PlatformDef> = {
  tiktok: {
    id: "tiktok",
    label: "TikTok",
    aspect: 9 / 16,
    frame: "phone",
    occlusions: SOCIAL_SURFACES.tiktok.occlusions,
    titleSafe: SOCIAL_SURFACES.tiktok.titleSafe,
  },
  reels: {
    id: "reels",
    label: "Instagram Reels",
    aspect: 9 / 16,
    frame: "phone",
    occlusions: SOCIAL_SURFACES.reels.occlusions,
    titleSafe: SOCIAL_SURFACES.reels.titleSafe,
  },
  shorts: {
    id: "shorts",
    label: "YouTube Shorts",
    aspect: 9 / 16,
    frame: "phone",
    occlusions: SOCIAL_SURFACES.shorts.occlusions,
    titleSafe: SOCIAL_SURFACES.shorts.titleSafe,
  },
  youtube: {
    id: "youtube",
    label: "YouTube Mobile (16:9)",
    aspect: 16 / 9,
    frame: "landscape",
    // The video itself is unoccluded on YouTube mobile — the title/actions bar
    // sits BELOW the video. Show title-safe guides instead.
    occlusions: [],
    titleSafe: { x: 0.05, y: 0.05, w: 0.9, h: 0.9 },
  },
  linkedin: {
    id: "linkedin",
    label: "LinkedIn Feed",
    aspect: 4 / 5,
    frame: "feed",
    // In-feed video is not overlaid; the feed card frames it. Guides show the
    // 4:5 in-feed crop region (content outside may be cropped in a 16:9 source).
    occlusions: [],
    titleSafe: { x: 0.06, y: 0.06, w: 0.88, h: 0.88 },
  },
};

/** Convert a platform's fractional occlusions into canvas-pixel OcclusionRects. */
export function occlusionRectsPx(
  def: PlatformDef,
  canvasW: number,
  canvasH: number,
): OcclusionRect[] {
  return def.occlusions.map((o) => ({
    x: o.x * canvasW,
    y: o.y * canvasH,
    w: o.w * canvasW,
    h: o.h * canvasH,
    label: o.label,
  }));
}

/** Static, plausible mock engagement data shared across the mock chrome. */
export const MOCK = {
  username: "you",
  handle: "@you",
  caption:
    "made this in Lyra — one tap and it's edited. full tutorial in bio ✨ #editing #ai",
  likes: "12.4K",
  comments: "892",
  bookmarks: "3,204",
  shares: "1,472",
  sound: "original sound - you",
  channel: "You",
  subs: "128K",
  title: "I edited this entire video with AI (here's how)",
  linkedinName: "You",
  linkedinHeadline: "Building in public · Founder",
  linkedinPost:
    "I rebuilt my whole editing workflow around one idea. Here's the 60-second version 👇",
} as const;
