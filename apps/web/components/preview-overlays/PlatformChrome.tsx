"use client";
import * as React from "react";
import {
  Heart,
  MessageCircle,
  Bookmark,
  Share2,
  Send,
  MoreHorizontal,
  Music2,
  Plus,
  ThumbsUp,
  ThumbsDown,
  Search,
  Camera,
  Repeat2,
  Globe,
} from "lucide-react";
import type { PlatformId } from "./platforms";
import { MOCK } from "./platforms";

/**
 * Hand-drawn, recreated (non-copyrighted) platform UI chrome, overlaid on the
 * video rect. Sizing is expressed relative to the video rect's shorter/longer
 * dimension so it reads correctly at any preview scale. These are visual mocks
 * only — the real occlusion math lives in platforms.ts/collision.ts.
 */

interface ChromeProps {
  platform: PlatformId;
  /** Displayed video rect size in CSS px (the chrome overlays this). */
  w: number;
  h: number;
}

/** A stacked action-rail button: round icon + count label. */
function RailButton({
  icon,
  label,
  s,
  tint,
}: {
  icon: React.ReactNode;
  label?: string;
  s: number;
  tint?: string;
}) {
  return (
    <div className="flex flex-col items-center" style={{ gap: s * 0.06 }}>
      <div
        className="flex items-center justify-center rounded-full"
        style={{ color: tint ?? "#fff", filter: "drop-shadow(0 1px 2px rgba(0,0,0,.5))" }}
      >
        {icon}
      </div>
      {label && (
        <span
          className="font-semibold"
          style={{
            fontSize: s * 0.42,
            color: "#fff",
            textShadow: "0 1px 2px rgba(0,0,0,.6)",
            lineHeight: 1,
          }}
        >
          {label}
        </span>
      )}
    </div>
  );
}

function Avatar({ size, ring }: { size: number; ring?: string }) {
  return (
    <div
      className="flex items-center justify-center rounded-full bg-gradient-to-br from-fuchsia-500 to-violet-600 font-bold text-white"
      style={{
        width: size,
        height: size,
        border: ring ? `${Math.max(1, size * 0.06)}px solid ${ring}` : undefined,
        fontSize: size * 0.5,
      }}
    >
      Y
    </div>
  );
}

/** TikTok chrome. */
function TikTokChrome({ w, h }: { w: number; h: number }) {
  const s = Math.min(w, h) * 0.09; // rail icon scale
  const iconSz = s * 0.85;
  return (
    <div className="pointer-events-none absolute inset-0 select-none text-white">
      {/* top tabs */}
      <div
        className="absolute left-0 right-0 flex items-center justify-center gap-4 font-semibold"
        style={{ top: h * 0.02, fontSize: Math.min(w, h) * 0.032 }}
      >
        <Search className="absolute" style={{ right: w * 0.04, width: s * 0.7, height: s * 0.7 }} />
        <span style={{ opacity: 0.6 }}>Following</span>
        <span style={{ borderBottom: "2px solid #fff", paddingBottom: 2 }}>For You</span>
      </div>

      {/* right action rail */}
      <div
        className="absolute flex flex-col items-center"
        style={{ right: w * 0.03, bottom: h * 0.16, gap: s * 0.55 }}
      >
        <div className="relative flex flex-col items-center" style={{ marginBottom: s * 0.2 }}>
          <Avatar size={s * 1.15} ring="#fff" />
          <div
            className="absolute flex items-center justify-center rounded-full bg-[#fe2c55]"
            style={{ width: s * 0.5, height: s * 0.5, bottom: -s * 0.22 }}
          >
            <Plus style={{ width: s * 0.34, height: s * 0.34 }} strokeWidth={3} />
          </div>
        </div>
        <RailButton icon={<Heart fill="#fe2c55" stroke="#fe2c55" style={{ width: iconSz, height: iconSz }} />} label={MOCK.likes} s={s} />
        <RailButton icon={<MessageCircle fill="#fff" style={{ width: iconSz, height: iconSz }} />} label={MOCK.comments} s={s} />
        <RailButton icon={<Bookmark fill="#f5c518" stroke="#f5c518" style={{ width: iconSz, height: iconSz }} />} label={MOCK.bookmarks} s={s} />
        <RailButton icon={<Share2 fill="#fff" style={{ width: iconSz, height: iconSz }} />} label={MOCK.shares} s={s} />
        {/* spinning sound disc */}
        <div
          className="flex items-center justify-center rounded-full bg-black"
          style={{
            width: s * 1.05,
            height: s * 1.05,
            border: `${s * 0.14}px solid #222`,
            animation: "lyra-spin 4s linear infinite",
          }}
        >
          <Music2 style={{ width: s * 0.4, height: s * 0.4 }} />
        </div>
      </div>

      {/* bottom-left caption block */}
      <div
        className="absolute"
        style={{ left: w * 0.03, bottom: h * 0.04, width: w * 0.72 }}
      >
        <div className="font-bold" style={{ fontSize: Math.min(w, h) * 0.038 }}>
          {MOCK.handle}
        </div>
        <div
          className="mt-1"
          style={{
            fontSize: Math.min(w, h) * 0.032,
            lineHeight: 1.25,
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
            overflow: "hidden",
          }}
        >
          {MOCK.caption}
        </div>
        <div className="mt-1.5 flex items-center gap-1.5" style={{ fontSize: Math.min(w, h) * 0.03 }}>
          <Music2 style={{ width: s * 0.42, height: s * 0.42 }} />
          <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: w * 0.5 }}>
            {MOCK.sound}
          </span>
        </div>
      </div>

      {/* right-edge progress bar */}
      <div
        className="absolute rounded-full bg-white/30"
        style={{ right: 0, bottom: 0, width: 2, height: h }}
      >
        <div className="rounded-full bg-white" style={{ width: 2, height: h * 0.35 }} />
      </div>
    </div>
  );
}

/** Instagram Reels chrome. */
function ReelsChrome({ w, h }: { w: number; h: number }) {
  const s = Math.min(w, h) * 0.085;
  const iconSz = s * 0.85;
  return (
    <div className="pointer-events-none absolute inset-0 select-none text-white">
      {/* top bar */}
      <div
        className="absolute left-0 right-0 flex items-center justify-between font-semibold"
        style={{ top: h * 0.02, padding: `0 ${w * 0.04}px`, fontSize: Math.min(w, h) * 0.036 }}
      >
        <span>Reels</span>
        <Camera style={{ width: s * 0.75, height: s * 0.75 }} />
      </div>

      {/* right rail */}
      <div
        className="absolute flex flex-col items-center"
        style={{ right: w * 0.03, bottom: h * 0.13, gap: s * 0.5 }}
      >
        <RailButton icon={<Heart style={{ width: iconSz, height: iconSz }} />} label={MOCK.likes} s={s} />
        <RailButton icon={<MessageCircle style={{ width: iconSz, height: iconSz }} />} label={MOCK.comments} s={s} />
        <RailButton icon={<Send style={{ width: iconSz, height: iconSz }} />} label={MOCK.shares} s={s} />
        <RailButton icon={<MoreHorizontal style={{ width: iconSz, height: iconSz }} />} s={s} />
        <div
          className="rounded-md bg-white/20"
          style={{ width: s * 0.9, height: s * 0.9, border: "2px solid #fff", marginTop: s * 0.2 }}
        />
      </div>

      {/* bottom user + caption + audio chip */}
      <div className="absolute" style={{ left: w * 0.03, bottom: h * 0.04, width: w * 0.78 }}>
        <div className="flex items-center gap-2">
          <Avatar size={s * 0.85} ring="#fff" />
          <span className="font-bold" style={{ fontSize: Math.min(w, h) * 0.034 }}>
            {MOCK.username}
          </span>
          <span
            className="rounded px-1.5 py-0.5 font-semibold"
            style={{ border: "1px solid rgba(255,255,255,.7)", fontSize: Math.min(w, h) * 0.026 }}
          >
            Follow
          </span>
        </div>
        <div
          className="mt-1.5"
          style={{
            fontSize: Math.min(w, h) * 0.03,
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
            overflow: "hidden",
          }}
        >
          {MOCK.caption}
        </div>
        <div
          className="mt-1.5 flex items-center gap-1.5 rounded-full bg-black/40 px-2 py-1"
          style={{ width: "fit-content", fontSize: Math.min(w, h) * 0.026 }}
        >
          <Music2 style={{ width: s * 0.4, height: s * 0.4 }} />
          <span style={{ maxWidth: w * 0.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {MOCK.sound}
          </span>
        </div>
      </div>
    </div>
  );
}

/** YouTube Shorts chrome. */
function ShortsChrome({ w, h }: { w: number; h: number }) {
  const s = Math.min(w, h) * 0.085;
  const iconSz = s * 0.82;
  return (
    <div className="pointer-events-none absolute inset-0 select-none text-white">
      {/* right rail: like / dislike / comments / share / remix */}
      <div
        className="absolute flex flex-col items-center"
        style={{ right: w * 0.03, bottom: h * 0.14, gap: s * 0.5 }}
      >
        <RailButton icon={<ThumbsUp style={{ width: iconSz, height: iconSz }} />} label="9.1K" s={s} />
        <RailButton icon={<ThumbsDown style={{ width: iconSz, height: iconSz }} />} label="Dislike" s={s} />
        <RailButton icon={<MessageCircle style={{ width: iconSz, height: iconSz }} />} label={MOCK.comments} s={s} />
        <RailButton icon={<Share2 style={{ width: iconSz, height: iconSz }} />} label="Share" s={s} />
        <RailButton icon={<Repeat2 style={{ width: iconSz, height: iconSz }} />} label="Remix" s={s} />
        <div
          className="rounded"
          style={{ width: s * 0.85, height: s * 0.85, background: "linear-gradient(135deg,#c4302b,#8b1c17)", marginTop: s * 0.2 }}
        />
      </div>

      {/* bottom title + channel + subscribe */}
      <div className="absolute" style={{ left: w * 0.03, bottom: h * 0.05, width: w * 0.8 }}>
        <div className="flex items-center gap-2">
          <Avatar size={s * 0.8} />
          <span className="font-semibold" style={{ fontSize: Math.min(w, h) * 0.032 }}>
            @{MOCK.channel}
          </span>
          <span
            className="rounded-full bg-white px-2.5 py-0.5 font-semibold text-black"
            style={{ fontSize: Math.min(w, h) * 0.028 }}
          >
            Subscribe
          </span>
        </div>
        <div
          className="mt-1.5 font-medium"
          style={{
            fontSize: Math.min(w, h) * 0.032,
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
            overflow: "hidden",
          }}
        >
          {MOCK.title}
        </div>
      </div>

      {/* seek bar */}
      <div className="absolute left-0 right-0 bg-white/30" style={{ bottom: h * 0.012, height: 3, margin: `0 ${w * 0.03}px` }}>
        <div className="bg-white" style={{ width: "42%", height: 3 }} />
      </div>
    </div>
  );
}

/** YouTube mobile 16:9 — chrome BELOW the video (video unoccluded). */
function YouTubeChrome({ w }: { w: number; h: number }) {
  const s = w * 0.06;
  return (
    <div
      className="pointer-events-none absolute select-none bg-[#0f0f0f] text-white"
      style={{ left: 0, right: 0, top: "100%", padding: w * 0.03 }}
    >
      <div className="font-semibold" style={{ fontSize: w * 0.03, lineHeight: 1.25 }}>
        {MOCK.title}
      </div>
      <div className="mt-1 text-white/60" style={{ fontSize: w * 0.022 }}>
        184K views · 2 days ago
      </div>
      <div className="mt-2 flex items-center gap-2">
        <Avatar size={s} />
        <span className="font-medium" style={{ fontSize: w * 0.024 }}>
          {MOCK.channel}
        </span>
        <span className="text-white/50" style={{ fontSize: w * 0.022 }}>
          {MOCK.subs}
        </span>
        <span
          className="ml-auto rounded-full bg-white px-3 py-1 font-semibold text-black"
          style={{ fontSize: w * 0.022 }}
        >
          Subscribe
        </span>
      </div>
      <div className="mt-2 flex items-center gap-4 text-white/80" style={{ fontSize: w * 0.022 }}>
        <span className="flex items-center gap-1">
          <ThumbsUp style={{ width: s * 0.5, height: s * 0.5 }} /> 9.1K
        </span>
        <span className="flex items-center gap-1">
          <Share2 style={{ width: s * 0.5, height: s * 0.5 }} /> Share
        </span>
        <span className="flex items-center gap-1">
          <Bookmark style={{ width: s * 0.5, height: s * 0.5 }} /> Save
        </span>
      </div>
    </div>
  );
}

/** LinkedIn feed card — post text above the video, reaction bar below. */
function LinkedInChrome({ w }: { w: number; h: number }) {
  const s = w * 0.09;
  return (
    <>
      {/* header + post text ABOVE the video */}
      <div
        className="pointer-events-none absolute select-none bg-white text-[#1d1d1f]"
        style={{ left: 0, right: 0, bottom: "100%", padding: w * 0.035 }}
      >
        <div className="flex items-center gap-2">
          <Avatar size={s} />
          <div>
            <div className="font-semibold" style={{ fontSize: w * 0.03, color: "#000" }}>
              {MOCK.linkedinName}
            </div>
            <div className="text-black/50" style={{ fontSize: w * 0.022 }}>
              {MOCK.linkedinHeadline}
            </div>
            <div className="flex items-center gap-1 text-black/50" style={{ fontSize: w * 0.02 }}>
              2h · <Globe style={{ width: w * 0.02, height: w * 0.02 }} />
            </div>
          </div>
          <MoreHorizontal className="ml-auto text-black/40" style={{ width: s * 0.4, height: s * 0.4 }} />
        </div>
        <div className="mt-2 text-black/80" style={{ fontSize: w * 0.026, lineHeight: 1.35 }}>
          {MOCK.linkedinPost}
        </div>
      </div>

      {/* reaction bar BELOW the video */}
      <div
        className="pointer-events-none absolute select-none bg-white text-black/60"
        style={{ left: 0, right: 0, top: "100%", padding: w * 0.03 }}
      >
        <div className="flex items-center justify-between border-b border-black/10 pb-2" style={{ fontSize: w * 0.02 }}>
          <span>👍❤️💡 214</span>
          <span>38 comments · 12 reposts</span>
        </div>
        <div className="mt-2 flex items-center justify-around font-semibold" style={{ fontSize: w * 0.024 }}>
          <span className="flex items-center gap-1">
            <ThumbsUp style={{ width: s * 0.4, height: s * 0.4 }} /> Like
          </span>
          <span className="flex items-center gap-1">
            <MessageCircle style={{ width: s * 0.4, height: s * 0.4 }} /> Comment
          </span>
          <span className="flex items-center gap-1">
            <Repeat2 style={{ width: s * 0.4, height: s * 0.4 }} /> Repost
          </span>
          <span className="flex items-center gap-1">
            <Send style={{ width: s * 0.4, height: s * 0.4 }} /> Send
          </span>
        </div>
      </div>
    </>
  );
}

export function PlatformChrome({ platform, w, h }: ChromeProps): React.ReactElement | null {
  if (platform === "none" || w <= 0 || h <= 0) return null;
  switch (platform) {
    case "tiktok":
      return <TikTokChrome w={w} h={h} />;
    case "reels":
      return <ReelsChrome w={w} h={h} />;
    case "shorts":
      return <ShortsChrome w={w} h={h} />;
    case "youtube":
      return <YouTubeChrome w={w} h={h} />;
    case "linkedin":
      return <LinkedInChrome w={w} h={h} />;
    default:
      return null;
  }
}
