"use client";
import * as React from "react";
import { Loader2, Camera, Scissors } from "lucide-react";
import { engine, type EngineAsset } from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Timecode } from "@/components/ui/timecode";

/**
 * Grab-frame picker: choose a video (or image) asset, scrub to a time, and
 * extract a full-res frame (server ffmpeg) → new image asset. Optionally cut out
 * the subject (RMBG). Calls back with the resulting asset ids.
 */
export function FramePicker({
  projectId,
  assets,
  onFrame,
  onSubject,
  onAssetsChanged,
}: {
  projectId: string;
  assets: EngineAsset[];
  onFrame: (asset: EngineAsset) => void;
  onSubject: (asset: EngineAsset) => void;
  onAssetsChanged: () => void;
}) {
  const grabbable = assets.filter((a) => a.kind === "video" || a.kind === "image");
  const [assetId, setAssetId] = React.useState<string>(grabbable[0]?.id ?? "");
  const [t, setT] = React.useState(0);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [lastFrame, setLastFrame] = React.useState<EngineAsset | null>(null);

  React.useEffect(() => {
    if (!assetId && grabbable[0]) setAssetId(grabbable[0].id);
  }, [grabbable, assetId]);

  const selected = grabbable.find((a) => a.id === assetId);
  const duration = selected?.duration ?? 0;
  const previewUrl = absoluteUrl(selected?.proxyUrl ?? selected?.originalUrl);

  async function grab() {
    if (!assetId) return;
    setBusy("frame");
    try {
      const { asset } = await engine.extractFrame(projectId, assetId, t);
      setLastFrame(asset);
      onFrame(asset);
      onAssetsChanged();
    } finally {
      setBusy(null);
    }
  }

  async function cutout() {
    // Grab a fresh frame first if none, then RMBG it.
    setBusy("cutout");
    try {
      let frame = lastFrame;
      if (!frame || frame.kind !== "image") {
        const r = await engine.extractFrame(projectId, assetId, t);
        frame = r.asset;
        setLastFrame(frame);
        onFrame(frame);
      }
      const { asset } = await engine.removeBackground(projectId, frame.id);
      onSubject(asset);
      onAssetsChanged();
    } finally {
      setBusy(null);
    }
  }

  if (grabbable.length === 0) {
    return (
      <p className="text-xs text-ink-2">
        No video/image assets in this project. Upload footage in the editor first.
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <select
        value={assetId}
        onChange={(e) => {
          setAssetId(e.target.value);
          setT(0);
          setLastFrame(null);
        }}
        className="w-full rounded-control border border-line-1 bg-bg-2 px-2 py-1.5 text-xs text-ink-1"
      >
        {grabbable.map((a) => (
          <option key={a.id} value={a.id}>
            {a.filename} ({a.kind})
          </option>
        ))}
      </select>

      {previewUrl && selected?.kind === "video" ? (
        <FrameThumb url={previewUrl} t={t} duration={duration} />
      ) : previewUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={previewUrl} alt="" className="max-h-32 w-full rounded-control object-contain" />
      ) : null}

      {selected?.kind === "video" && duration > 0 && (
        <div className="flex items-center gap-2">
          <Slider value={t} min={0} max={duration} step={0.05} onChange={setT} />
          <Timecode seconds={t} className="w-12 text-right text-[11px] text-ink-1" />
        </div>
      )}

      <div className="flex gap-2">
        <Button size="sm" variant="outline" onClick={grab} disabled={!!busy}>
          {busy === "frame" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Camera className="h-3.5 w-3.5" />}
          Grab frame
        </Button>
        <Button size="sm" variant="primary" onClick={cutout} disabled={!!busy}>
          {busy === "cutout" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Scissors className="h-3.5 w-3.5" />}
          Cut out subject
        </Button>
      </div>
    </div>
  );
}

/** A tiny <video> that seeks to `t` to preview the frame that will be grabbed. */
function FrameThumb({ url, t, duration }: { url: string; t: number; duration: number }) {
  const ref = React.useRef<HTMLVideoElement>(null);
  React.useEffect(() => {
    const v = ref.current;
    if (v && Number.isFinite(t)) {
      try {
        v.currentTime = Math.min(t, Math.max(0, duration - 0.05));
      } catch {
        /* ignore */
      }
    }
  }, [t, duration]);
  return (
    <video
      ref={ref}
      src={url}
      muted
      className="max-h-32 w-full rounded bg-black object-contain"
      preload="metadata"
    />
  );
}
