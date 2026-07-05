"use client";
import * as React from "react";
import {
  X,
  Video,
  Square,
  Trash2,
  Plus,
  Loader2,
  AlertCircle,
  Monitor,
  Webcam,
  PictureInPicture,
  Pause,
  Play,
} from "lucide-react";
import { toast } from "sonner";
import { engine, type EngineAsset } from "@/lib/engine-client";
import { useEditorStore } from "@/state/editor-store";
import { itemFromAsset } from "@/lib/item-factory";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Wave 16-Q2 in-app recorder drawer. Opened from the rail's Record button.
 * Modes:
 *   - screen : getDisplayMedia (screen/window/tab) + mic
 *   - webcam : getUserMedia (camera) + mic
 *   - both   : screen + webcam composited into a single canvas (webcam as a
 *              picture-in-picture circle bottom-right) via canvas.captureStream,
 *              muxed with the mic track — one video track out.
 *
 * Recorded via MediaRecorder → `video/webm;codecs=vp8,opus` (with fallbacks).
 * Supports a 3-2-1 countdown, pause/resume, live preview, then upload through
 * the SAME multipart endpoint as uploads (engine detectKind maps video/webm →
 * video), with an optional "add to timeline at playhead". Mic is included so
 * transcription picks it up automatically.
 */

type Mode = "screen" | "webcam" | "both";
type Phase = "idle" | "countdown" | "recording" | "paused" | "recorded" | "uploading";

function pickMime(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const cands = [
    "video/webm;codecs=vp8,opus",
    "video/webm;codecs=vp9,opus",
    "video/webm",
    "video/mp4",
  ];
  return cands.find((m) => MediaRecorder.isTypeSupported(m));
}

const RECORDER_SUPPORTED =
  typeof navigator !== "undefined" &&
  typeof MediaRecorder !== "undefined" &&
  Boolean(navigator.mediaDevices?.getUserMedia) &&
  Boolean(pickMime());

const DISPLAY_SUPPORTED =
  typeof navigator !== "undefined" &&
  Boolean(navigator.mediaDevices?.getDisplayMedia);

export function RecordDrawer() {
  const setRailDrawer = useEditorStore((s) => s.setRailDrawer);
  const projectId = useEditorStore((s) => s.projectId);
  const allAssets = useEditorStore((s) => s.assets);
  const setAssets = useEditorStore((s) => s.setAssets);
  const runOp = useEditorStore((s) => s.runOp);
  const playhead = useEditorStore((s) => s.playhead);

  const [mode, setMode] = React.useState<Mode>("screen");
  const [phase, setPhase] = React.useState<Phase>("idle");
  const [cams, setCams] = React.useState<MediaDeviceInfo[]>([]);
  const [mics, setMics] = React.useState<MediaDeviceInfo[]>([]);
  const [camId, setCamId] = React.useState<string>("");
  const [micId, setMicId] = React.useState<string>("");
  const [micOn, setMicOn] = React.useState(true);
  const [autoAdd, setAutoAdd] = React.useState(true);
  const [permError, setPermError] = React.useState<string | null>(null);
  const [elapsed, setElapsed] = React.useState(0);
  const [countdown, setCountdown] = React.useState(0);
  const [blobUrl, setBlobUrl] = React.useState<string | null>(null);

  const recorderRef = React.useRef<MediaRecorder | null>(null);
  const chunksRef = React.useRef<Blob[]>([]);
  const blobRef = React.useRef<Blob | null>(null);
  // Source streams to stop on teardown (screen/webcam/mic).
  const sourceStreamsRef = React.useRef<MediaStream[]>([]);
  // The composite canvas + its rAF for "both" mode.
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const compositeRafRef = React.useRef<number | null>(null);
  const timerRef = React.useRef<number | null>(null);
  const mimeRef = React.useRef<string>("video/webm");

  const supported = RECORDER_SUPPORTED;

  const refreshDevices = React.useCallback(async () => {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      setCams(list.filter((d) => d.kind === "videoinput"));
      const m = list.filter((d) => d.kind === "audioinput");
      setMics(m);
      setCamId((cur) => cur || list.find((d) => d.kind === "videoinput")?.deviceId || "");
      setMicId((cur) => cur || m[0]?.deviceId || "");
    } catch {
      /* ignore */
    }
  }, []);

  React.useEffect(() => {
    void refreshDevices();
    navigator.mediaDevices?.addEventListener?.("devicechange", refreshDevices);
    return () => {
      navigator.mediaDevices?.removeEventListener?.("devicechange", refreshDevices);
    };
  }, [refreshDevices]);

  const stopSources = React.useCallback(() => {
    if (compositeRafRef.current != null) cancelAnimationFrame(compositeRafRef.current);
    compositeRafRef.current = null;
    if (timerRef.current != null) window.clearInterval(timerRef.current);
    timerRef.current = null;
    for (const s of sourceStreamsRef.current) s.getTracks().forEach((t) => t.stop());
    sourceStreamsRef.current = [];
    canvasRef.current = null;
  }, []);

  React.useEffect(() => {
    return () => {
      if (recorderRef.current?.state === "recording") recorderRef.current.stop();
      stopSources();
      if (blobRef.current && blobUrl) URL.revokeObjectURL(blobUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Acquire the source streams and build the single stream to record. */
  async function buildStream(): Promise<MediaStream> {
    const audio = micOn
      ? micId
        ? { deviceId: { exact: micId } }
        : true
      : false;

    if (mode === "webcam") {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: camId ? { deviceId: { exact: camId } } : true,
        audio,
      });
      sourceStreamsRef.current.push(stream);
      return stream;
    }

    if (mode === "screen") {
      // getDisplayMedia handles system audio inconsistently; capture mic
      // separately and mux it in so transcription always has speech.
      const display = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });
      sourceStreamsRef.current.push(display);
      const out = new MediaStream(display.getVideoTracks());
      if (audio) {
        const micStream = await navigator.mediaDevices.getUserMedia({ audio });
        sourceStreamsRef.current.push(micStream);
        micStream.getAudioTracks().forEach((t) => out.addTrack(t));
      }
      return out;
    }

    // mode === "both": composite screen + webcam PiP into a canvas.
    const display = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false,
    });
    sourceStreamsRef.current.push(display);
    const cam = await navigator.mediaDevices.getUserMedia({
      video: camId ? { deviceId: { exact: camId } } : true,
      audio,
    });
    sourceStreamsRef.current.push(cam);

    const screenVideo = document.createElement("video");
    screenVideo.srcObject = new MediaStream(display.getVideoTracks());
    screenVideo.muted = true;
    await screenVideo.play().catch(() => {});
    const camVideo = document.createElement("video");
    camVideo.srcObject = new MediaStream(cam.getVideoTracks());
    camVideo.muted = true;
    await camVideo.play().catch(() => {});

    const st = display.getVideoTracks()[0]?.getSettings();
    const w = st?.width ?? 1280;
    const h = st?.height ?? 720;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvasRef.current = canvas;
    const ctx = canvas.getContext("2d")!;

    // PiP circle: bottom-right, ~24% of canvas width.
    const pipW = Math.round(w * 0.24);
    const pipH = Math.round(pipW * 0.75);
    const pipX = w - pipW - Math.round(w * 0.02);
    const pipY = h - pipH - Math.round(w * 0.02);

    const draw = () => {
      ctx.drawImage(screenVideo, 0, 0, w, h);
      // Circular clip for the webcam PiP.
      ctx.save();
      const cx = pipX + pipW / 2;
      const cy = pipY + pipH / 2;
      const r = Math.min(pipW, pipH) / 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.closePath();
      ctx.clip();
      // Cover-fit the webcam into the circle's bounding box.
      const cw = camVideo.videoWidth || 640;
      const ch = camVideo.videoHeight || 480;
      const scale = Math.max((2 * r) / cw, (2 * r) / ch);
      const dw = cw * scale;
      const dh = ch * scale;
      ctx.drawImage(camVideo, cx - dw / 2, cy - dh / 2, dw, dh);
      ctx.restore();
      compositeRafRef.current = requestAnimationFrame(draw);
    };
    compositeRafRef.current = requestAnimationFrame(draw);

    const out = (canvas as HTMLCanvasElement & {
      captureStream: (fps?: number) => MediaStream;
    }).captureStream(30);
    // Mux the webcam's audio (mic) into the composite stream.
    cam.getAudioTracks().forEach((t) => out.addTrack(t));
    return out;
  }

  function beginRecorder(stream: MediaStream) {
    const mime = pickMime()!;
    mimeRef.current = mime;
    const rec = new MediaRecorder(stream, { mimeType: mime });
    chunksRef.current = [];
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };
    rec.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: mime });
      blobRef.current = blob;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      setBlobUrl(URL.createObjectURL(blob));
      stopSources();
      setPhase("recorded");
    };
    // If the user stops screen sharing from the browser chrome, end cleanly.
    stream.getVideoTracks().forEach((t) => {
      t.addEventListener("ended", () => {
        if (recorderRef.current?.state !== "inactive") recorderRef.current?.stop();
      });
    });
    recorderRef.current = rec;
    const startedAt = Date.now();
    setElapsed(0);
    timerRef.current = window.setInterval(() => {
      setElapsed((Date.now() - startedAt) / 1000);
    }, 250);
    rec.start(250);
    setPhase("recording");
  }

  const startRecording = async () => {
    if (!supported) return;
    setPermError(null);
    let stream: MediaStream;
    try {
      stream = await buildStream();
      void refreshDevices();
    } catch (e) {
      const msg =
        e instanceof Error && e.name === "NotAllowedError"
          ? "Permission denied. Allow screen/camera/mic access and try again."
          : e instanceof Error
            ? e.message
            : "Could not start capture";
      setPermError(msg);
      stopSources();
      setPhase("idle");
      return;
    }
    // 3-2-1 countdown, then begin.
    setPhase("countdown");
    let n = 3;
    setCountdown(n);
    const tick = window.setInterval(() => {
      n -= 1;
      if (n <= 0) {
        window.clearInterval(tick);
        setCountdown(0);
        beginRecorder(stream);
      } else {
        setCountdown(n);
      }
    }, 1000);
  };

  const togglePause = () => {
    const rec = recorderRef.current;
    if (!rec) return;
    if (rec.state === "recording") {
      rec.pause();
      setPhase("paused");
    } else if (rec.state === "paused") {
      rec.resume();
      setPhase("recording");
    }
  };

  const stopRecording = () => {
    const rec = recorderRef.current;
    if (rec && (rec.state === "recording" || rec.state === "paused")) rec.stop();
  };

  const discard = () => {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    setBlobUrl(null);
    blobRef.current = null;
    chunksRef.current = [];
    setElapsed(0);
    setPhase("idle");
  };

  const addToTimeline = async () => {
    const blob = blobRef.current;
    if (!blob || !projectId) return;
    setPhase("uploading");
    const name = `recording-${Date.now()}.webm`;
    const file = new File([blob], name, { type: blob.type || "video/webm" });
    const toastId = toast.loading("Uploading recording…");
    try {
      const created = await engine.uploadAssets(projectId, [file]);
      const asset = created[0];
      if (!asset) throw new Error("Upload returned no asset");
      const map = new Map(allAssets.map((a) => [a.id, a]));
      map.set(asset.id, asset);
      setAssets([...map.values()]);

      if (autoAdd) {
        const ready = await waitForReady(projectId, asset.id);
        const placeAsset: EngineAsset = ready ?? asset;
        await runOp("addItem", itemFromAsset(placeAsset, playhead));
        toast.success("Recording added — transcription will follow", { id: toastId });
      } else {
        toast.success("Recording uploaded to Assets", { id: toastId });
      }
      discard();
      setRailDrawer(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Recording upload failed", {
        id: toastId,
      });
      setPhase("recorded");
    }
  };

  const active = phase === "recording" || phase === "paused" || phase === "countdown";
  const modes: Array<{ id: Mode; label: string; icon: React.ReactNode; disabled?: boolean }> = [
    { id: "screen", label: "Screen", icon: <Monitor className="h-4 w-4" />, disabled: !DISPLAY_SUPPORTED },
    { id: "webcam", label: "Webcam", icon: <Webcam className="h-4 w-4" /> },
    { id: "both", label: "Both", icon: <PictureInPicture className="h-4 w-4" />, disabled: !DISPLAY_SUPPORTED },
  ];

  return (
    <div className="flex h-full w-[320px] shrink-0 flex-col border-l border-line-0 bg-bg-1">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-line-0 px-3">
        <span className="micro-label flex items-center gap-1.5">
          <Video className="h-3.5 w-3.5 text-accent" /> Record
        </span>
        <button
          onClick={() => setRailDrawer(null)}
          className="rounded-control p-1 text-ink-2 transition-colors duration-[120ms] ease-out hover:bg-bg-2 hover:text-ink-0"
          aria-label="Close recorder"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        {!supported && (
          <div className="flex items-start gap-2 rounded-card border border-warn bg-warn/10 p-3 text-[11px] text-warn">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            Recording isn&apos;t supported in this browser (no MediaRecorder). You
            can still upload a video file from the Assets panel.
          </div>
        )}

        {/* Mode picker */}
        <div className="grid grid-cols-3 gap-1.5">
          {modes.map((m) => (
            <button
              key={m.id}
              onClick={() => setMode(m.id)}
              disabled={active || m.disabled}
              title={m.disabled ? "Screen capture unavailable in this browser" : m.label}
              className={cn(
                "flex flex-col items-center gap-1 rounded-card border py-2.5 text-[11px] font-medium transition-colors duration-[120ms] ease-out disabled:opacity-40",
                mode === m.id
                  ? "border-accent bg-accent-dim text-accent"
                  : "border-line-0 bg-bg-2 text-ink-1 hover:border-line-1 hover:text-ink-0",
              )}
            >
              {m.icon}
              {m.label}
            </button>
          ))}
        </div>

        {/* Camera picker (webcam/both) */}
        {(mode === "webcam" || mode === "both") && (
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-ink-2">Camera</span>
            <select
              value={camId}
              onChange={(e) => setCamId(e.target.value)}
              disabled={active}
              className="h-8 w-full rounded-control border border-line-1 bg-bg-0 px-2 text-xs text-ink-0 outline-none focus:border-accent disabled:opacity-50"
            >
              {cams.length === 0 && <option value="">Default camera</option>}
              {cams.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>
                  {d.label || `Camera ${i + 1}`}
                </option>
              ))}
            </select>
          </label>
        )}

        {/* Mic picker + toggle */}
        <label className="flex flex-col gap-1">
          <span className="flex items-center justify-between text-[11px] font-medium text-ink-2">
            Microphone
            <label className="flex cursor-pointer items-center gap-1 text-ink-1">
              <input
                type="checkbox"
                checked={micOn}
                onChange={(e) => setMicOn(e.target.checked)}
                disabled={active}
                className="h-3 w-3 accent-accent"
              />
              on
            </label>
          </span>
          <select
            value={micId}
            onChange={(e) => setMicId(e.target.value)}
            disabled={active || !micOn}
            className="h-8 w-full rounded-control border border-line-1 bg-bg-0 px-2 text-xs text-ink-0 outline-none focus:border-accent disabled:opacity-50"
          >
            {mics.length === 0 && <option value="">Default microphone</option>}
            {mics.map((d, i) => (
              <option key={d.deviceId || i} value={d.deviceId}>
                {d.label || `Microphone ${i + 1}`}
              </option>
            ))}
          </select>
        </label>

        {permError && (
          <div className="lyra-error-stripe flex items-start gap-2 rounded-card border border-danger bg-danger/10 p-3 text-[11px] text-danger">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            {permError}
          </div>
        )}

        {/* Timer / countdown */}
        <div className="rounded-card border border-line-0 bg-bg-2 p-4 text-center">
          {phase === "countdown" ? (
            <div className="timecode text-4xl font-bold text-accent">{countdown}</div>
          ) : (
            <div className="timecode text-2xl text-ink-0">
              <span
                className={cn(
                  "mr-2 inline-block h-2.5 w-2.5 rounded-full align-middle",
                  phase === "recording" ? "animate-pulse bg-danger" : "bg-bg-3",
                )}
              />
              {formatElapsed(elapsed)}
            </div>
          )}
        </div>

        {/* Transport */}
        {phase === "idle" && (
          <Button
            variant="primary"
            onClick={() => void startRecording()}
            disabled={!supported}
            className="w-full"
          >
            <Video className="h-4 w-4" /> Start recording
          </Button>
        )}

        {(phase === "recording" || phase === "paused") && (
          <div className="flex gap-2">
            <Button variant="outline" onClick={togglePause} className="flex-1">
              {phase === "paused" ? (
                <>
                  <Play className="h-4 w-4" /> Resume
                </>
              ) : (
                <>
                  <Pause className="h-4 w-4" /> Pause
                </>
              )}
            </Button>
            <Button variant="destructive" onClick={stopRecording} className="flex-1">
              <Square className="h-4 w-4" /> Stop
            </Button>
          </div>
        )}

        {/* Preview + add */}
        {(phase === "recorded" || phase === "uploading") && blobUrl && (
          <div className="flex flex-col gap-3">
            <video src={blobUrl} controls className="w-full rounded-card bg-black" />
            <label className="flex cursor-pointer items-center gap-2 text-[11px] text-ink-1">
              <input
                type="checkbox"
                checked={autoAdd}
                onChange={(e) => setAutoAdd(e.target.checked)}
                disabled={phase === "uploading"}
                className="h-3.5 w-3.5 accent-accent"
              />
              Add to timeline at the playhead
            </label>
            <div className="flex gap-2">
              <Button
                variant="outline"
                onClick={discard}
                disabled={phase === "uploading"}
                className="flex-1"
              >
                <Trash2 className="h-3.5 w-3.5" /> Discard
              </Button>
              <Button
                variant="primary"
                onClick={() => void addToTimeline()}
                disabled={phase === "uploading"}
                className="flex-1"
              >
                {phase === "uploading" ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Adding…
                  </>
                ) : (
                  <>
                    <Plus className="h-3.5 w-3.5" /> {autoAdd ? "Add" : "Upload"}
                  </>
                )}
              </Button>
            </div>
          </div>
        )}

        <p className="text-[11px] leading-relaxed text-ink-2">
          Recordings are saved as WebM. With the mic on, Lyra transcribes the clip
          automatically once it&apos;s uploaded.
        </p>
      </div>
    </div>
  );
}

function formatElapsed(sec: number): string {
  const s = Math.floor(sec);
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

/**
 * Poll the asset until it flips to `ready` (duration known), so the placed clip
 * has a real length. Falls back to the processing asset after ~10s.
 */
async function waitForReady(
  projectId: string,
  assetId: string,
  timeoutMs = 10000,
): Promise<EngineAsset | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const assets = await engine.getAssets(projectId);
      const a = assets.find((x) => x.id === assetId);
      if (a && a.status === "ready" && (a.duration ?? 0) > 0) return a;
    } catch {
      /* keep polling */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}
