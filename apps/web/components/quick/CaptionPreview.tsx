"use client";
import * as React from "react";
import { Loader2 } from "lucide-react";
import type { Project } from "@lyra/timeline";
import { engine } from "@/lib/engine-client";

/** Picks the moment worth rendering: the midpoint of the earliest caption on
 * the timeline, else 1s into the earliest video clip, else null (nothing to
 * preview yet). */
function pickPreviewTime(project: Project | null): number | null {
  if (!project) return null;
  let firstCaption: { start: number; end: number } | null = null;
  let firstVideo: { start: number } | null = null;
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (item.type === "caption") {
        if (!firstCaption || item.start < firstCaption.start) firstCaption = item;
      } else if (item.type === "video") {
        if (!firstVideo || item.start < firstVideo.start) firstVideo = item;
      }
    }
  }
  if (firstCaption) return (firstCaption.start + firstCaption.end) / 2;
  if (firstVideo) return firstVideo.start + 1.0;
  return null;
}

/**
 * A real composited still of the cut — sits right above the caption-style
 * strip so tapping a style shows what it actually looks like on the footage,
 * instead of just the swatch. Debounces bursts of edits (a style tap, a cut,
 * a clean-up) into one fetch, and keeps the previous frame on screen while
 * the next one loads so switching styles never flashes blank.
 */
export function CaptionPreview({
  projectId,
  project,
  refreshKey,
}: {
  projectId: string;
  project: Project | null;
  refreshKey: number;
}) {
  const t = React.useMemo(() => pickPreviewTime(project), [project]);
  const [pendingSrc, setPendingSrc] = React.useState<string | null>(null);
  const [shownSrc, setShownSrc] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [errored, setErrored] = React.useState(false);
  const shownRef = React.useRef<string | null>(null);
  shownRef.current = shownSrc;

  React.useEffect(() => {
    if (t === null) return;
    const url = `${engine.frameUrl(projectId, t)}&v=${refreshKey}`;
    const id = window.setTimeout(() => {
      // Same frame already on screen: nothing to fetch, so no spinner that
      // would never clear (the hidden <img> only mounts for a NEW src).
      if (url === shownRef.current) return;
      setLoading(true);
      setErrored(false);
      setPendingSrc(url);
    }, 400);
    return () => window.clearTimeout(id);
  }, [projectId, t, refreshKey]);

  if (t === null) return null;

  return (
    <div>
      <div className="relative mx-auto aspect-[9/16] max-h-[44vh] w-full max-w-[240px] overflow-hidden rounded-card bg-bg-1">
        {shownSrc && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={shownSrc} alt="Caption preview" className="h-full w-full object-cover" />
        )}
        {pendingSrc && pendingSrc !== shownSrc && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={pendingSrc}
            alt=""
            aria-hidden
            className="absolute h-0 w-0 opacity-0"
            onLoad={() => {
              setShownSrc(pendingSrc);
              setLoading(false);
            }}
            onError={() => {
              setLoading(false);
              setErrored(true);
            }}
          />
        )}
        {loading && (
          <div className="absolute inset-0 flex items-center justify-center bg-bg-1/40">
            <Loader2 className="h-5 w-5 animate-spin text-ink-2" />
          </div>
        )}
        {errored && !shownSrc && !loading && (
          <div className="absolute inset-0 flex items-center justify-center text-[11px] text-ink-2">
            Preview unavailable
          </div>
        )}
      </div>
      <div className="mt-1 text-center text-[11px] text-ink-2">Preview at {t.toFixed(1)}s</div>
    </div>
  );
}
