"use client";
import * as React from "react";

/**
 * Cheap clip-body visuals for the timeline:
 *  - filmstripStyle(): CSS background for video clips from the asset's
 *    `stripUrl` (10 frames tiled horizontally). The strip is stretched so it
 *    spans the full source duration in timeline pixels and shifted left by
 *    trimStart, which approximates the visible source window with zero JS work
 *    during drags (pure background CSS).
 *  - WaveformCanvas: draws `waveformUrl` JSON peaks ({peaks:number[], duration})
 *    into a small canvas. The JSON is fetched once per URL (module cache) and
 *    redrawn only when width/trim change — no per-frame work.
 */

/* ------------------------------- filmstrip -------------------------------- */

/** Frames per strip — must match the `tile=10x1` in the engine's media pass. */
const STRIP_CELLS = 10;

/**
 * Natural pixel size of a strip image, loaded once per URL.
 *
 * Needed because a cell's aspect can't be derived from `asset.width/height`:
 * ffmpeg honours rotation metadata when it builds the strip, so a clip probed
 * as 3840x2160 yields portrait 160x284 cells. Reading the real image is the
 * only reliable source.
 */
const stripMeta = new Map<string, { w: number; h: number }>();
const stripPending = new Map<string, Promise<void>>();

export function useStripMeta(url: string | undefined) {
  const [, bump] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    if (!url || stripMeta.has(url)) return;
    let alive = true;
    let p = stripPending.get(url);
    if (!p) {
      p = new Promise<void>((resolve) => {
        const img = new window.Image();
        img.onload = () => {
          if (img.naturalWidth && img.naturalHeight) {
            stripMeta.set(url, { w: img.naturalWidth, h: img.naturalHeight });
          }
          resolve();
        };
        img.onerror = () => resolve();
        img.src = url;
      });
      stripPending.set(url, p);
    }
    void p.then(() => {
      if (alive) bump();
    });
    return () => {
      alive = false;
    };
  }, [url]);
  return url ? stripMeta.get(url) : undefined;
}

/**
 * CSS background for a video clip: real, recognisable frames.
 *
 * The strip is 10 frames sampled evenly across the WHOLE source. The previous
 * implementation stretched it to `assetDuration * zoom` px so it lined up with
 * the timeline, but that scales each frame to `assetDuration * zoom / 10` px —
 * for a 145s take at 60px/s that's ~870px per frame, so a short clip showed one
 * hugely magnified smear instead of a picture.
 *
 * Instead, draw cells at their natural aspect (so they always look like frames)
 * and offset to whichever cell the clip's `trimStart` falls in, repeating along
 * the clip. Frames no longer map 1:1 onto time, which is the right trade: the
 * strip's job here is "which shot is this", and 10 samples over minutes of
 * footage was never fine-grained enough to scrub by.
 */
export function filmstripStyle(
  stripUrl: string,
  assetDuration: number | undefined,
  trimStart: number,
  _zoom: number,
  meta?: { w: number; h: number },
  clipHeight?: number,
): React.CSSProperties {
  // Until the image has loaded (or if it failed), tiling at natural aspect is
  // already correct-looking — just not offset to the right frame.
  if (!meta || !clipHeight || clipHeight <= 0) {
    return {
      backgroundImage: `url("${stripUrl}")`,
      backgroundSize: "auto 100%",
      backgroundRepeat: "repeat-x",
    };
  }
  const cellW = (meta.w / STRIP_CELLS / meta.h) * clipHeight;
  const cell =
    assetDuration && assetDuration > 0
      ? Math.min(
          STRIP_CELLS - 1,
          Math.max(0, Math.floor((trimStart / assetDuration) * STRIP_CELLS)),
        )
      : 0;
  return {
    backgroundImage: `url("${stripUrl}")`,
    backgroundSize: `${STRIP_CELLS * cellW}px ${clipHeight}px`,
    backgroundPosition: `${-cell * cellW}px 0`,
    backgroundRepeat: "repeat-x",
  };
}

/* -------------------------------- waveform -------------------------------- */

interface WaveformData {
  peaks: number[];
  duration: number;
}

const waveformCache = new Map<string, Promise<WaveformData | null>>();

function fetchWaveform(url: string): Promise<WaveformData | null> {
  let p = waveformCache.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) =>
        j && Array.isArray(j.peaks)
          ? { peaks: j.peaks as number[], duration: Number(j.duration) || 0 }
          : null,
      )
      .catch(() => null);
    waveformCache.set(url, p);
  }
  return p;
}

export function WaveformCanvas({
  url,
  width,
  height,
  trimStart,
  trimEnd,
  assetDuration,
  color = "rgba(61,214,160,0.5)",
}: {
  url: string;
  width: number;
  height: number;
  trimStart: number;
  trimEnd: number;
  assetDuration?: number;
  color?: string;
}) {
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const [data, setData] = React.useState<WaveformData | null>(null);

  React.useEffect(() => {
    let alive = true;
    void fetchWaveform(url).then((d) => {
      if (alive) setData(d);
    });
    return () => {
      alive = false;
    };
  }, [url]);

  // Quantize width so tiny drag jitter doesn't force redraws.
  const drawWidth = Math.max(2, Math.min(2048, Math.round(width / 4) * 4));

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !data || data.peaks.length === 0) return;
    canvas.width = drawWidth;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, drawWidth, height);
    ctx.fillStyle = color;

    const total =
      data.duration > 0
        ? data.duration
        : assetDuration && assetDuration > 0
          ? assetDuration
          : Math.max(trimEnd, 1);
    const n = data.peaks.length;
    const window = Math.max(0.001, trimEnd - trimStart);
    for (let x = 0; x < drawWidth; x++) {
      const t = trimStart + (window * x) / drawWidth;
      const idx = Math.min(n - 1, Math.max(0, Math.floor((t / total) * n)));
      const p = data.peaks[idx] ?? 0;
      const h = Math.max(1, p * (height - 2));
      ctx.fillRect(x, (height - h) / 2, 1, h);
    }
  }, [data, drawWidth, height, trimStart, trimEnd, assetDuration, color]);

  if (!data) return null;
  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none absolute inset-0"
      style={{ width: "100%", height: "100%" }}
    />
  );
}
