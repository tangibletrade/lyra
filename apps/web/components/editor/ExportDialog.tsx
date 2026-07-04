"use client";
import * as React from "react";
import { Loader2, CheckCircle2, XCircle, Download } from "lucide-react";
import { toast } from "sonner";
import { engine, EngineError } from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { useEditorStore } from "@/state/editor-store";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

/**
 * Export dialog. Kicks off an export job and polls status. Degrades gracefully
 * when the renderer isn't wired yet (Wave 2b may not exist): a 404/501 shows a
 * friendly "renderer not ready" message rather than crashing.
 */
export function ExportDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const projectId = useEditorStore((s) => s.projectId);
  const [state, setState] = React.useState<
    | { phase: "idle" }
    | { phase: "starting" }
    | { phase: "running"; progress: number; status: string; jobId: string }
    | { phase: "done"; url?: string }
    | { phase: "error"; message: string }
    | { phase: "unavailable" }
  >({ phase: "idle" });

  const pollRef = React.useRef<ReturnType<typeof setInterval> | null>(null);

  React.useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  const start = async () => {
    if (!projectId) return;
    setState({ phase: "starting" });
    try {
      const { jobId } = await engine.exportProject(projectId, { codec: "h264" });
      setState({ phase: "running", progress: 0, status: "queued", jobId });
      pollRef.current = setInterval(async () => {
        try {
          const s = await engine.getExport(jobId);
          if (s.status === "done") {
            if (pollRef.current) clearInterval(pollRef.current);
            setState({ phase: "done", url: absoluteUrl(s.outputUrl) });
          } else if (s.status === "error") {
            if (pollRef.current) clearInterval(pollRef.current);
            setState({ phase: "error", message: s.error ?? "render failed" });
          } else {
            setState({
              phase: "running",
              progress: s.progress ?? 0,
              status: s.status,
              jobId,
            });
          }
        } catch (e) {
          if (pollRef.current) clearInterval(pollRef.current);
          setState({ phase: "error", message: describe(e) });
        }
      }, 1000);
    } catch (e) {
      if (e instanceof EngineError && (e.status === 404 || e.status === 501)) {
        setState({ phase: "unavailable" });
        toast.message("Renderer not ready yet");
      } else {
        setState({ phase: "error", message: describe(e) });
      }
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title="Export video">
      {state.phase === "idle" && (
        <div className="space-y-4">
          <p className="text-sm text-ink-1">
            Render this project to an MP4 (H.264) using the same composition you
            see in the preview.
          </p>
          <Button variant="primary" onClick={start}>
            <Download className="h-4 w-4" /> Export MP4
          </Button>
        </div>
      )}

      {state.phase === "starting" && (
        <div className="flex items-center gap-2 text-sm text-ink-1">
          <Loader2 className="h-4 w-4 animate-spin" /> Queuing…
        </div>
      )}

      {state.phase === "running" && (
        <div className="space-y-3">
          <div className="flex items-center justify-between text-sm text-ink-0">
            <span className="capitalize">{state.status}</span>
            <span className="font-mono tabular-nums">{Math.round(state.progress * 100)}%</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-bg-2">
            <div
              className="h-full bg-accent transition-all"
              style={{ width: `${Math.round(state.progress * 100)}%` }}
            />
          </div>
        </div>
      )}

      {state.phase === "done" && (
        <div className="space-y-4">
          <div className="flex items-center gap-2 text-sm text-accent">
            <CheckCircle2 className="h-4 w-4" /> Export complete
          </div>
          {state.url && (
            <a href={state.url} target="_blank" rel="noreferrer" download>
              <Button variant="primary">
                <Download className="h-4 w-4" /> Download MP4
              </Button>
            </a>
          )}
        </div>
      )}

      {state.phase === "unavailable" && (
        <div className="space-y-2 text-sm text-ink-1">
          <p>The renderer isn’t available yet (Wave 2b).</p>
          <p className="text-ink-2">
            Export will light up once the engine’s render queue is running.
          </p>
        </div>
      )}

      {state.phase === "error" && (
        <div className="space-y-3">
          <div className="lyra-error-stripe flex items-center gap-2 text-sm text-danger">
            <XCircle className="h-4 w-4" /> {state.message}
          </div>
          <Button variant="outline" onClick={() => setState({ phase: "idle" })}>
            Try again
          </Button>
        </div>
      )}
    </Dialog>
  );
}

function describe(e: unknown): string {
  if (e instanceof EngineError) return e.message;
  if (e instanceof Error) return e.message;
  return "unknown error";
}
