"use client";
import * as React from "react";
import { engineWsUrl } from "@/lib/config";
import type { FarmClip, FarmRunStatus } from "@/lib/engine-client";

/**
 * Wave 18 — lightweight, self-contained socket for Clip Farm live progress.
 * The engine broadcasts `farm:progress` / `export:progress` to ALL ws
 * clients via broadcastAll, so any room works; we connect to the
 * "__farm__" pseudo-project and just listen. Reconnects with a simple
 * fixed 1s backoff (farm runs are short-lived; no need for exponential).
 */

export interface FarmProgressMessage {
  type: "farm:progress";
  runId: string;
  status: FarmRunStatus;
  note: string;
  clip?: FarmClip;
  error?: string;
}

export interface ExportProgressMessage {
  type: "export:progress";
  jobId: string;
  status: string;
  progress: number;
  outputUrl?: string;
}

export interface FarmSocketHandlers {
  onFarmProgress?: (msg: FarmProgressMessage) => void;
  onExportProgress?: (msg: ExportProgressMessage) => void;
}

/** Opens (and keeps open) a ws connection for farm progress events. */
export function useFarmSocket(handlers: FarmSocketHandlers) {
  const handlersRef = React.useRef(handlers);
  handlersRef.current = handlers;

  React.useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      try {
        ws = new WebSocket(engineWsUrl("__farm__"));
      } catch {
        reconnectTimer = setTimeout(connect, 1000);
        return;
      }

      ws.onmessage = (ev) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(ev.data as string);
        } catch {
          return;
        }
        if (msg.type === "farm:progress") {
          handlersRef.current.onFarmProgress?.(msg as unknown as FarmProgressMessage);
        } else if (msg.type === "export:progress") {
          handlersRef.current.onExportProgress?.(msg as unknown as ExportProgressMessage);
        }
      };

      ws.onclose = () => {
        if (!closed) reconnectTimer = setTimeout(connect, 1000);
      };

      ws.onerror = () => {
        try {
          ws?.close();
        } catch {
          /* ignore */
        }
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    };
  }, []);
}
