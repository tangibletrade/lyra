"use client";
import * as React from "react";
import { AlertTriangle } from "lucide-react";
import type { Project } from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { PLATFORMS, occlusionRectsPx, type PlatformId } from "./platforms";
import { PlatformChrome } from "./PlatformChrome";
import { SafeZoneOverlay } from "./SafeZoneOverlay";
import { computeCollisions, type CollisionWarning } from "./collision";

/**
 * Wraps the live preview canvas in a platform mock (phone frame + hand-drawn UI
 * chrome), letterboxing the project's canvas into the platform's aspect. Adds
 * an optional safe-zone overlay and live collision warning chips that name
 * occluded items and select them on click.
 *
 * `children` is the actual video render (the @remotion/player canvas). The
 * parent measures available space; we fit the platform surface into it.
 */

export const PREVIEW_MODES: Array<{ id: PlatformId; label: string }> = [
  { id: "none", label: "None" },
  { id: "tiktok", label: "TikTok" },
  { id: "reels", label: "IG Reels" },
  { id: "shorts", label: "YT Shorts" },
  { id: "youtube", label: "YT Mobile 16:9" },
  { id: "linkedin", label: "LinkedIn Feed" },
];

interface PlatformPreviewProps {
  project: Project;
  playheadSeconds: number;
  platform: PlatformId;
  showSafeZones: boolean;
  /** Available box (px) the platform surface must fit inside. */
  avail: { w: number; h: number };
  /**
   * Renders the video node for the computed video-rect size (vw×vh in CSS px).
   * The video-rect size is derived here from the platform aspect + avail box,
   * so the child is given the exact dimensions to letterbox into.
   */
  renderChild: (vw: number, vh: number) => React.ReactNode;
  /**
   * Rendered OUTSIDE the screen's `overflow-hidden`, aligned to the same video
   * rect. Editing affordances belong here rather than in `renderChild`.
   *
   * The screen clips on purpose — phone chrome has to mask the video at the
   * rounded corners. But the selection box deliberately extends past the video
   * when a clip is scaled up, which is exactly the state you are in while
   * reframing, so putting it inside the clip erases the handles precisely when
   * they are needed. Same rect, different layer.
   */
  renderOverlay?: (vw: number, vh: number) => React.ReactNode;
}

export function PlatformPreview({
  project,
  playheadSeconds,
  platform,
  showSafeZones,
  avail,
  renderChild,
  renderOverlay,
}: PlatformPreviewProps): React.ReactElement | null {
  const def = platform === "none" ? null : PLATFORMS[platform];

  // Collision warnings (only meaningful when a platform with occlusions is on).
  const warnings: CollisionWarning[] = React.useMemo(() => {
    if (!def || def.occlusions.length === 0) return [];
    const occ = occlusionRectsPx(def, project.width, project.height);
    return computeCollisions(project, playheadSeconds, occ);
  }, [def, project, playheadSeconds]);

  if (!def) return null;

  // Fit the platform surface (video rect, with room for chrome that sits
  // outside the video for landscape/feed frames) into the available box.
  const chromePad = def.frame === "phone" ? 0 : def.frame === "landscape" ? 0.55 : 1.4;
  // Reserve vertical space for outside chrome (as a fraction of video height).
  const surfaceAspect = def.aspect; // w/h of the VIDEO rect
  const outsideFactor = 1 + chromePad; // total height ≈ video * (1 + chromePad)

  // Determine video-rect size that fits: width/height constrained.
  const maxW = avail.w * 0.92;
  const maxH = avail.h * 0.92;
  let vw = maxW;
  let vh = vw / surfaceAspect;
  const totalH = vh * outsideFactor;
  if (totalH > maxH) {
    vh = maxH / outsideFactor;
    vw = vh * surfaceAspect;
  }
  if (vw > maxW) {
    vw = maxW;
    vh = vw / surfaceAspect;
  }

  const phone = def.frame === "phone";
  const framePad = phone ? Math.max(8, vw * 0.03) : 0;

  return (
    <div className="relative flex flex-col items-center">
      {/* platform surface */}
      <div
        className="relative"
        style={
          phone
            ? {
                padding: framePad,
                borderRadius: vw * 0.11,
                background: "#000",
                boxShadow: "0 0 0 2px #27272a, 0 20px 50px rgba(0,0,0,.6)",
              }
            : undefined
        }
      >
        <div
          className="relative overflow-hidden"
          style={{
            width: vw,
            height: vh,
            borderRadius: phone ? vw * 0.07 : def.frame === "feed" ? 0 : 6,
            background: "#000",
          }}
        >
          {/* video render, letterboxed to fill the video rect (object-fit via
              the player's own compositionWidth/Height; we just size the box) */}
          <div className="absolute inset-0 flex items-center justify-center">
            {renderChild(vw, vh)}
          </div>

          {/* platform UI chrome overlay (inside-video) */}
          {!showSafeZones && <PlatformChrome platform={platform} w={vw} h={vh} />}

          {/* safe-zone overlay replaces chrome for a clean read */}
          {showSafeZones && <SafeZoneOverlay def={def} w={vw} h={vh} />}

          {/* outside chrome (landscape / feed) is drawn via absolute top:100% /
              bottom:100% inside PlatformChrome; render it here too so it shows
              even under safe-zone mode for feed/landscape context. */}
          {def.frame !== "phone" && <PlatformChrome platform={platform} w={vw} h={vh} />}
        </div>

        {/* Editing overlay, on the same rect as the screen but OUTSIDE its
            clip, so a selection box that extends past the video stays visible
            and grabbable. Offset by framePad because the phone frame pads the
            screen in from this positioned ancestor's edge. */}
        {renderOverlay && (
          <div
            className="absolute"
            style={{ left: framePad, top: framePad, width: vw, height: vh }}
          >
            {renderOverlay(vw, vh)}
          </div>
        )}
      </div>

      {/* collision warning chips */}
      {warnings.length > 0 && (
        <div className="mt-3 flex max-w-full flex-wrap justify-center gap-1.5 px-2">
          {warnings.map((wn) => (
            <WarningChip key={wn.itemId + wn.regionLabel} w={wn} />
          ))}
        </div>
      )}
    </div>
  );
}

function WarningChip({ w }: { w: CollisionWarning }): React.ReactElement {
  const select = useEditorStore((s) => s.select);
  return (
    <button
      onClick={() => select([w.itemId])}
      title={`${w.itemLabel} is under the ${w.regionLabel} (${Math.round(w.coverage * 100)}% covered). Click to select.`}
      className="flex items-center gap-1 rounded-full border border-warn/40 bg-warn/10 px-2 py-1 text-[11px] font-medium text-warn transition-colors hover:bg-warn/20"
    >
      <AlertTriangle className="h-3 w-3 shrink-0" />
      <span className="max-w-[220px] truncate">
        {w.itemLabel} under {w.regionLabel}
      </span>
    </button>
  );
}
