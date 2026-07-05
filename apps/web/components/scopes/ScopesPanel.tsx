"use client";
import * as React from "react";
import { RefreshCw, X, BarChart3, AlignHorizontalJustifyStart, Target } from "lucide-react";
import { useEditorStore } from "@/state/editor-store";
import { engine } from "@/lib/engine-client";
import {
  drawHistogram,
  drawParade,
  drawVectorscope,
} from "./scope-render";
import type { ScopeKind, ScopeRequest, ScopeResponse } from "./scope-worker";

/**
 * ScopesPanel — instrument-grade color scopes overlaying the preview stage.
 *
 * PLACEMENT: a floating, draggable-free dock anchored bottom-left of the preview
 * container (passed a ref). A drawer-under-preview would collide with the
 * horizontal timeline splitter; a right dock would fight the Inspector splitter.
 * Overlaying the black letterbox area keeps the splitter geometry untouched and
 * reads like a real scope module bolted onto the monitor.
 *
 * SAMPLING PIPELINE:
 *  - Locate the preview <video> element(s) inside `stageRef`. When exactly one
 *    is present and mode==="live", draw it to a <=256x144 offscreen canvas and
 *    ship the ImageData to the worker (~5fps while playing via
 *    requestVideoFrameCallback where available, else a single sample on
 *    pause/seek). When >1 video is visible we auto-suggest the /frame mode
 *    (DOM sampling would only see one layer — not the composited truth).
 *  - mode==="frame": fetch GET /:id/frame?t=playhead (engine-rendered PNG =
 *    composited truth), decode it, sample once. Manual Refresh re-fetches.
 *
 * PERF: all histogram/parade/UV math runs in a Web Worker. We skip frames while
 * the worker is busy (single in-flight sample). When the panel is closed the
 * component unmounts and all timers/rVFC/worker are torn down.
 */

const SAMPLE_W = 256;
const SAMPLE_H = 144;
const LIVE_INTERVAL_MS = 200; // ~5fps

type Mode = "live" | "frame";
type Instrument = ScopeKind;

const INSTRUMENTS: Array<{ id: Instrument; label: string; icon: React.ReactNode }> = [
  { id: "histogram", label: "Histogram", icon: <BarChart3 className="h-3.5 w-3.5" /> },
  { id: "parade", label: "Parade", icon: <AlignHorizontalJustifyStart className="h-3.5 w-3.5" /> },
  { id: "vectorscope", label: "Vector", icon: <Target className="h-3.5 w-3.5" /> },
];

export function ScopesPanel({
  stageRef,
  onClose,
}: {
  stageRef: React.RefObject<HTMLElement>;
  onClose: () => void;
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const playhead = useEditorStore((s) => s.playhead);

  const [instrument, setInstrument] = React.useState<Instrument>("histogram");
  const [mode, setMode] = React.useState<Mode>("live");
  const [log, setLog] = React.useState(true);
  const [status, setStatus] = React.useState<string>("");
  const [videoCount, setVideoCount] = React.useState(0);
  const [busy, setBusy] = React.useState(false);

  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const offRef = React.useRef<HTMLCanvasElement | null>(null);
  const workerRef = React.useRef<Worker | null>(null);
  const seqRef = React.useRef(0);
  const inflightRef = React.useRef(false);
  const lastResult = React.useRef<ScopeResponse | null>(null);

  // ---- offscreen sampling canvas ----
  if (!offRef.current && typeof document !== "undefined") {
    const c = document.createElement("canvas");
    c.width = SAMPLE_W;
    c.height = SAMPLE_H;
    offRef.current = c;
  }

  // ---- worker lifecycle ----
  React.useEffect(() => {
    let w: Worker | null = null;
    try {
      w = new Worker(new URL("./scope-worker.ts", import.meta.url));
      w.onmessage = (e: MessageEvent<ScopeResponse>) => {
        inflightRef.current = false;
        setBusy(false);
        lastResult.current = e.data;
        renderResult(e.data);
      };
      w.onerror = () => {
        inflightRef.current = false;
        setBusy(false);
        setStatus("worker error");
      };
      workerRef.current = w;
    } catch {
      setStatus("worker unavailable");
    }
    return () => {
      w?.terminate();
      workerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- draw the latest worker result to the visible canvas at DPR ----
  const renderResult = React.useCallback(
    (res: ScopeResponse) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const rect = canvas.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      if (w === 0 || h === 0) return;
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (instrument === "histogram" && res.histogram) {
        drawHistogram(ctx, w, h, res.histogram, { log, luma: true });
      } else if (instrument === "parade" && res.parade) {
        drawParade(ctx, w, h, res.parade);
      } else if (instrument === "vectorscope" && res.vectorscope) {
        drawVectorscope(ctx, w, h, res.vectorscope);
      }
    },
    [instrument, log],
  );

  // Re-render on instrument/log toggle from the cached result (no resample).
  React.useEffect(() => {
    if (lastResult.current) renderResult(lastResult.current);
  }, [instrument, log, renderResult]);

  const kindsFor = React.useCallback(
    (): ScopeKind[] => [instrument],
    [instrument],
  );

  // ---- send an ImageData-bearing canvas to the worker ----
  const sampleFromDrawable = React.useCallback(
    (draw: (ctx: CanvasRenderingContext2D) => void) => {
      const off = offRef.current;
      const worker = workerRef.current;
      if (!off || !worker) return;
      if (inflightRef.current) return; // skip while worker busy (CPU guard)
      const ctx = off.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, SAMPLE_W, SAMPLE_H);
      try {
        draw(ctx);
      } catch {
        return; // tainted / not ready
      }
      let imgData: ImageData;
      try {
        imgData = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H);
      } catch {
        setStatus("frame not readable (CORS)");
        return;
      }
      const buffer = imgData.data.buffer as ArrayBuffer;
      inflightRef.current = true;
      setBusy(true);
      const req: ScopeRequest = {
        seq: ++seqRef.current,
        width: SAMPLE_W,
        height: SAMPLE_H,
        buffer,
        kinds: kindsFor(),
      };
      worker.postMessage(req, [buffer]);
    },
    [kindsFor],
  );

  // ---- find preview <video> elements ----
  const findVideos = React.useCallback((): HTMLVideoElement[] => {
    const stage = stageRef.current;
    if (!stage) return [];
    return Array.from(stage.querySelectorAll("video")).filter(
      (v) => v.readyState >= 2 && v.videoWidth > 0,
    );
  }, [stageRef]);

  // Draw one video letterboxed into the sample canvas (aspect-correct).
  const drawVideo = React.useCallback((v: HTMLVideoElement) => {
    return (ctx: CanvasRenderingContext2D) => {
      const vw = v.videoWidth;
      const vh = v.videoHeight;
      const s = Math.min(SAMPLE_W / vw, SAMPLE_H / vh);
      const dw = vw * s;
      const dh = vh * s;
      ctx.drawImage(v, (SAMPLE_W - dw) / 2, (SAMPLE_H - dh) / 2, dw, dh);
    };
  }, []);

  // ---- /frame fallback: fetch composited PNG at playhead ----
  const sampleFromFrame = React.useCallback(async () => {
    if (!projectId) return;
    setStatus("fetching frame…");
    try {
      const url = engine.frameUrl(projectId, playhead);
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) throw new Error(`frame ${res.status}`);
      const blob = await res.blob();
      const bmp = await createImageBitmap(blob);
      sampleFromDrawable((ctx) => {
        const s = Math.min(SAMPLE_W / bmp.width, SAMPLE_H / bmp.height);
        const dw = bmp.width * s;
        const dh = bmp.height * s;
        ctx.drawImage(bmp, (SAMPLE_W - dw) / 2, (SAMPLE_H - dh) / 2, dw, dh);
        bmp.close();
      });
      setStatus("");
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "frame failed");
    }
  }, [projectId, playhead, sampleFromDrawable]);

  // ---- live sampling loop ----
  React.useEffect(() => {
    if (mode !== "live") return;
    let rafHandle = 0;
    let vfcHandle: number | null = null;
    let interval: ReturnType<typeof setInterval> | null = null;
    let disposed = false;
    let lastAt = 0;

    const tick = () => {
      if (disposed) return;
      const now = performance.now();
      if (now - lastAt < LIVE_INTERVAL_MS) return;
      const vids = findVideos();
      setVideoCount(vids.length);
      if (vids.length === 0) {
        setStatus("no video at playhead — use Frame mode");
        return;
      }
      if (vids.length > 1) {
        setStatus("multiple layers — Frame mode recommended");
      } else {
        setStatus("");
      }
      lastAt = now;
      // Sample the topmost/largest video (best single-layer approximation).
      const v = vids.sort((a, b) => b.videoWidth - a.videoWidth)[0];
      sampleFromDrawable(drawVideo(v));
    };

    // Prefer requestVideoFrameCallback on the primary video when playing.
    const primary = findVideos()[0];
    const rvfc = primary && "requestVideoFrameCallback" in primary;
    if (rvfc) {
      const loop = () => {
        if (disposed) return;
        tick();
        const p = findVideos()[0];
        if (p && "requestVideoFrameCallback" in p) {
          vfcHandle = (p as HTMLVideoElement).requestVideoFrameCallback(loop);
        } else {
          interval = setInterval(tick, LIVE_INTERVAL_MS);
        }
      };
      vfcHandle = primary.requestVideoFrameCallback(loop);
    } else {
      // rAF-throttled fallback (covers paused single-sample + playing).
      const raf = () => {
        tick();
        rafHandle = requestAnimationFrame(raf);
      };
      rafHandle = requestAnimationFrame(raf);
    }

    // Always take one immediate sample (covers pause/seek).
    tick();

    return () => {
      disposed = true;
      if (rafHandle) cancelAnimationFrame(rafHandle);
      if (interval) clearInterval(interval);
      if (vfcHandle != null && primary && "cancelVideoFrameCallback" in primary) {
        (primary as HTMLVideoElement).cancelVideoFrameCallback(vfcHandle);
      }
    };
  }, [mode, findVideos, sampleFromDrawable, drawVideo]);

  // In live mode, resample when the playhead jumps while paused.
  React.useEffect(() => {
    if (mode !== "live") return;
    const vids = findVideos();
    if (vids.length >= 1) {
      const v = vids.sort((a, b) => b.videoWidth - a.videoWidth)[0];
      sampleFromDrawable(drawVideo(v));
    }
  }, [playhead, mode, findVideos, sampleFromDrawable, drawVideo]);

  // Auto-suggest frame mode once when >1 video detected in live mode.
  const suggested = React.useRef(false);
  React.useEffect(() => {
    if (mode === "live" && videoCount > 1 && !suggested.current) {
      suggested.current = true;
      setStatus("multiple layers detected — switch to Frame for composited truth");
    }
  }, [videoCount, mode]);

  // Fetch once when entering frame mode / playhead changes in frame mode is
  // manual (Refresh) to avoid hammering the renderer.
  React.useEffect(() => {
    if (mode === "frame") void sampleFromFrame();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  return (
    <div
      className="pointer-events-auto absolute bottom-[52px] left-3 z-30 w-[300px] select-none rounded-card border border-line-1 bg-bg-1/95 shadow-float backdrop-blur-sm"
      role="dialog"
      aria-label="Color scopes"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-line-0 px-2.5 py-1.5">
        <span className="micro-label">Scopes</span>
        <div className="flex items-center gap-1">
          {busy && (
            <span
              className="h-1.5 w-1.5 rounded-full bg-accent"
              title="sampling"
            />
          )}
          <button
            onClick={onClose}
            className="flex h-6 w-6 items-center justify-center rounded-control text-ink-2 hover:bg-bg-3 hover:text-ink-0"
            aria-label="Close scopes"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Instrument tabs */}
      <div className="flex items-center gap-1 px-2 pt-2">
        {INSTRUMENTS.map((ins) => (
          <button
            key={ins.id}
            onClick={() => setInstrument(ins.id)}
            className={`flex flex-1 items-center justify-center gap-1 rounded-control border px-1.5 py-1 text-[11px] transition-colors ${
              instrument === ins.id
                ? "border-accent bg-accent-dim text-accent"
                : "border-line-1 bg-bg-2 text-ink-1 hover:text-ink-0"
            }`}
            title={ins.label}
          >
            {ins.icon}
            <span className="hidden sm:inline">{ins.label}</span>
          </button>
        ))}
      </div>

      {/* Scope canvas */}
      <div className="px-2 pb-1 pt-2">
        <canvas
          ref={canvasRef}
          className="block w-full rounded-control"
          style={{ height: instrument === "vectorscope" ? 180 : 130, background: "#0b0d0c" }}
        />
      </div>

      {/* Controls */}
      <div className="flex items-center justify-between gap-2 border-t border-line-0 px-2.5 py-1.5">
        <div className="flex items-center gap-1">
          <ModeToggle mode={mode} onMode={setMode} />
          {mode === "frame" && (
            <button
              onClick={() => void sampleFromFrame()}
              className="flex h-6 items-center gap-1 rounded-control border border-line-1 bg-bg-2 px-1.5 text-[11px] text-ink-1 hover:text-ink-0"
              title="Re-render composited frame at the playhead"
            >
              <RefreshCw className="h-3 w-3" /> Refresh
            </button>
          )}
          {instrument === "histogram" && (
            <button
              onClick={() => setLog((v) => !v)}
              className={`h-6 rounded-control border px-1.5 text-[11px] transition-colors ${
                log
                  ? "border-accent bg-accent-dim text-accent"
                  : "border-line-1 bg-bg-2 text-ink-1"
              }`}
              title="Logarithmic amplitude scale"
            >
              log
            </button>
          )}
        </div>
        <span className="max-w-[130px] truncate text-right font-mono text-[10px] text-ink-2" title={status}>
          {status || (mode === "live" ? `${videoCount} src` : "composited")}
        </span>
      </div>
    </div>
  );
}

function ModeToggle({
  mode,
  onMode,
}: {
  mode: Mode;
  onMode: (m: Mode) => void;
}) {
  return (
    <div className="flex overflow-hidden rounded-control border border-line-1">
      {(["live", "frame"] as Mode[]).map((m) => (
        <button
          key={m}
          onClick={() => onMode(m)}
          className={`px-1.5 py-1 text-[11px] transition-colors ${
            mode === m
              ? "bg-accent-dim text-accent"
              : "bg-bg-2 text-ink-1 hover:text-ink-0"
          }`}
          title={m === "live" ? "Live-sample the preview video (DOM)" : "Sample the engine-composited frame"}
        >
          {m === "live" ? "Live" : "Frame"}
        </button>
      ))}
    </div>
  );
}
