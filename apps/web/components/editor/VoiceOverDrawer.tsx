"use client";
import * as React from "react";
import { X, Mic, Square, Trash2, Plus, Loader2, AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { engine, type EngineAsset } from "@/lib/engine-client";
import { useEditorStore } from "@/state/editor-store";
import { itemFromAsset } from "@/lib/item-factory";
import { Button } from "@/components/ui/button";

/**
 * Voice-over recorder drawer (Wave 6, Agent D). Opened from the rail's Mic
 * button. Flow:
 *   1. Enumerate input devices → mic picker.
 *   2. Record via MediaRecorder (audio/webm;codecs=opus) with a live level
 *      meter (WebAudio AnalyserNode) + elapsed timer.
 *   3. Preview the blob (<audio> from an object URL).
 *   4. "Add to timeline" → upload the WebM as an asset via the multipart
 *      endpoint (engine detectKind maps audio/webm → audio), then place an
 *      audio item at the playhead once the asset is ready. Transcription runs
 *      automatically on the new asset (existing pipeline).
 */

type Phase = "idle" | "recording" | "recorded" | "uploading";

function pickMime(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const cands = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
  ];
  return cands.find((m) => MediaRecorder.isTypeSupported(m));
}

export function VoiceOverDrawer() {
  const setRailDrawer = useEditorStore((s) => s.setRailDrawer);
  const projectId = useEditorStore((s) => s.projectId);
  const allAssets = useEditorStore((s) => s.assets);
  const setAssets = useEditorStore((s) => s.setAssets);
  const runOp = useEditorStore((s) => s.runOp);
  const playhead = useEditorStore((s) => s.playhead);

  const [phase, setPhase] = React.useState<Phase>("idle");
  const [devices, setDevices] = React.useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = React.useState<string>("");
  const [permError, setPermError] = React.useState<string | null>(null);
  const [elapsed, setElapsed] = React.useState(0);
  const [level, setLevel] = React.useState(0);
  const [blobUrl, setBlobUrl] = React.useState<string | null>(null);

  const recorderRef = React.useRef<MediaRecorder | null>(null);
  const chunksRef = React.useRef<Blob[]>([]);
  const blobRef = React.useRef<Blob | null>(null);
  const streamRef = React.useRef<MediaStream | null>(null);
  const audioCtxRef = React.useRef<AudioContext | null>(null);
  const rafRef = React.useRef<number | null>(null);
  const startedAtRef = React.useRef(0);

  const supported = React.useMemo(() => Boolean(pickMime()), []);

  // Enumerate devices (labels appear after first permission grant).
  const refreshDevices = React.useCallback(async () => {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const mics = list.filter((d) => d.kind === "audioinput");
      setDevices(mics);
      setDeviceId((cur) => cur || mics[0]?.deviceId || "");
    } catch {
      /* ignore */
    }
  }, []);

  React.useEffect(() => {
    void refreshDevices();
    navigator.mediaDevices?.addEventListener?.("devicechange", refreshDevices);
    return () => {
      navigator.mediaDevices?.removeEventListener?.(
        "devicechange",
        refreshDevices,
      );
    };
  }, [refreshDevices]);

  const cleanupStream = React.useCallback(() => {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    setLevel(0);
  }, []);

  // Full teardown on unmount.
  React.useEffect(() => {
    return () => {
      recorderRef.current?.state === "recording" && recorderRef.current.stop();
      cleanupStream();
      if (blobRef.current) URL.revokeObjectURL(blobUrl ?? "");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startRecording = async () => {
    if (!supported) return;
    setPermError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { deviceId: { exact: deviceId } } : true,
      });
      streamRef.current = stream;
      void refreshDevices(); // labels now available

      // Level meter via AnalyserNode.
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      const ctx = new AC();
      audioCtxRef.current = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getByteTimeDomainData(data);
        let peak = 0;
        for (let i = 0; i < data.length; i++) {
          const v = Math.abs(data[i]! - 128) / 128;
          if (v > peak) peak = v;
        }
        setLevel(peak);
        setElapsed((Date.now() - startedAtRef.current) / 1000);
        rafRef.current = requestAnimationFrame(tick);
      };

      const mime = pickMime()!;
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
        cleanupStream();
        setPhase("recorded");
      };
      recorderRef.current = rec;
      startedAtRef.current = Date.now();
      setElapsed(0);
      rec.start();
      rafRef.current = requestAnimationFrame(tick);
      setPhase("recording");
    } catch (e) {
      const msg =
        e instanceof Error && e.name === "NotAllowedError"
          ? "Microphone permission denied. Allow mic access and try again."
          : e instanceof Error
            ? e.message
            : "Could not access microphone";
      setPermError(msg);
      cleanupStream();
      setPhase("idle");
    }
  };

  const stopRecording = () => {
    const rec = recorderRef.current;
    if (rec && rec.state === "recording") rec.stop();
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
    const ext = blob.type.includes("ogg") ? "ogg" : "webm";
    const name = `voiceover-${Date.now()}.${ext}`;
    const file = new File([blob], name, { type: blob.type });
    const toastId = toast.loading("Uploading voice-over…");
    try {
      const created = await engine.uploadAssets(projectId, [file]);
      const asset = created[0];
      if (!asset) throw new Error("Upload returned no asset");
      // Merge into the store.
      const map = new Map(allAssets.map((a) => [a.id, a]));
      map.set(asset.id, asset);
      setAssets([...map.values()]);

      // Wait for the asset to become ready (duration/waveform) before placing.
      const ready = await waitForReady(projectId, asset.id);
      const placeAsset: EngineAsset = ready ?? asset;
      await runOp("addItem", itemFromAsset(placeAsset, playhead));
      toast.success("Voice-over added — transcription will follow", {
        id: toastId,
      });
      discard();
      setRailDrawer(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Voice-over upload failed", {
        id: toastId,
      });
      setPhase("recorded");
    }
  };

  return (
    <div className="flex h-full w-[320px] shrink-0 flex-col border-l border-zinc-800 bg-zinc-900">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-zinc-800 px-3">
        <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-300">
          <Mic className="h-3.5 w-3.5 text-violet-400" /> Voice Over
        </span>
        <button
          onClick={() => setRailDrawer(null)}
          className="rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
          aria-label="Close voice over"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        {!supported && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-[11px] text-amber-200">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            Recording isn&apos;t supported in this browser (no MediaRecorder /
            Opus). You can still upload an audio file from the Assets panel.
          </div>
        )}

        {/* Mic picker */}
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-zinc-500">
            Microphone
          </span>
          <select
            value={deviceId}
            onChange={(e) => setDeviceId(e.target.value)}
            disabled={phase === "recording"}
            className="h-8 w-full rounded border border-zinc-700 bg-zinc-950 px-2 text-xs text-zinc-100 outline-none focus:border-violet-500 disabled:opacity-50"
          >
            {devices.length === 0 && <option value="">Default microphone</option>}
            {devices.map((d, i) => (
              <option key={d.deviceId || i} value={d.deviceId}>
                {d.label || `Microphone ${i + 1}`}
              </option>
            ))}
          </select>
        </label>

        {permError && (
          <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-[11px] text-red-200">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            {permError}
          </div>
        )}

        {/* Level meter + timer */}
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
          <div className="mb-3 text-center font-mono text-2xl tabular-nums text-zinc-100">
            {formatElapsed(elapsed)}
          </div>
          <LevelMeter level={level} active={phase === "recording"} />
        </div>

        {/* Transport */}
        {phase !== "recorded" && phase !== "uploading" && (
          <Button
            variant={phase === "recording" ? "destructive" : "primary"}
            onClick={() =>
              phase === "recording" ? stopRecording() : void startRecording()
            }
            disabled={!supported}
            className="w-full"
          >
            {phase === "recording" ? (
              <>
                <Square className="h-4 w-4" /> Stop
              </>
            ) : (
              <>
                <Mic className="h-4 w-4" /> Record
              </>
            )}
          </Button>
        )}

        {/* Preview + add */}
        {(phase === "recorded" || phase === "uploading") && blobUrl && (
          <div className="flex flex-col gap-3">
            <audio
              src={blobUrl}
              controls
              className="w-full"
              style={{ height: 36 }}
            />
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
                    <Plus className="h-3.5 w-3.5" /> Add to timeline
                  </>
                )}
              </Button>
            </div>
          </div>
        )}

        <p className="text-[11px] leading-relaxed text-zinc-600">
          The recording is placed at the playhead as an audio clip. Lyra
          transcribes it automatically once it&apos;s uploaded.
        </p>
      </div>
    </div>
  );
}

function LevelMeter({ level, active }: { level: number; active: boolean }) {
  const pct = Math.min(100, Math.round(level * 140));
  return (
    <div className="h-2.5 w-full overflow-hidden rounded-full bg-zinc-800">
      <div
        className={`h-full rounded-full transition-[width] duration-75 ${
          active ? "bg-gradient-to-r from-emerald-500 to-violet-500" : "bg-zinc-700"
        }`}
        style={{ width: `${active ? pct : 0}%` }}
      />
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
 * has a real length. Falls back to the processing asset after ~8s.
 */
async function waitForReady(
  projectId: string,
  assetId: string,
  timeoutMs = 8000,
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
