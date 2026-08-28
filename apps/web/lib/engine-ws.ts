import type { Project } from "@lyra/timeline";
import { engineWsUrl } from "./config";
import type { EngineAsset, ReviewComment } from "./engine-client";

/**
 * Reconnecting WebSocket client for the engine. Delivers server → client
 * messages to registered handlers. Reconnects with exponential backoff. This is
 * how live edits (from the UI's own ops, or from Claude via MCP) appear.
 */

export type WsStatus = "connecting" | "open" | "closed";

export interface PresenceSource {
  kind: "ui" | "mcp" | "chat";
  label?: string;
}

export interface PresenceOp {
  op: string;
  itemIds: string[];
}

export interface ProjectUpdateMessage {
  version: number;
  project: Project;
  source?: PresenceSource;
  ops?: PresenceOp[];
}

export interface WsHandlers {
  onProjectUpdate?: (msg: ProjectUpdateMessage) => void;
  onAssetUpdate?: (msg: { asset: EngineAsset }) => void;
  onExportProgress?: (msg: {
    jobId: string;
    status: string;
    progress: number;
    outputUrl?: string;
  }) => void;
  /** Wave 13V: a new/updated review comment arrived on this project. */
  onReviewComment?: (msg: { comment: ReviewComment; updated: boolean }) => void;
  /** An MCP agent connected to / disconnected from this project. */
  onAgentPresence?: (msg: { connected: boolean }) => void;
  onStatus?: (status: WsStatus) => void;
}

export class EngineWs {
  private ws: WebSocket | null = null;
  private closed = false;
  private backoff = 500;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private projectId: string,
    private handlers: WsHandlers,
  ) {}

  connect() {
    if (this.closed) return;
    this.handlers.onStatus?.("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(engineWsUrl(this.projectId));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.backoff = 500;
      this.handlers.onStatus?.("open");
      this.pingTimer = setInterval(() => {
        try {
          ws.send(JSON.stringify({ type: "ping" }));
        } catch {
          /* ignore */
        }
      }, 20000);
    };

    ws.onmessage = (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data as string);
      } catch {
        return;
      }
      switch (msg.type) {
        case "project:update":
          this.handlers.onProjectUpdate?.({
            version: msg.version as number,
            project: msg.project as Project,
            source: msg.source as PresenceSource | undefined,
            ops: msg.ops as PresenceOp[] | undefined,
          });
          break;
        case "asset:update":
          this.handlers.onAssetUpdate?.({ asset: msg.asset as EngineAsset });
          break;
        case "export:progress":
          this.handlers.onExportProgress?.({
            jobId: msg.jobId as string,
            status: msg.status as string,
            progress: msg.progress as number,
            outputUrl: msg.outputUrl as string | undefined,
          });
          break;
        case "review:comment":
          this.handlers.onReviewComment?.({
            comment: msg.comment as ReviewComment,
            updated: false,
          });
          break;
        case "review:comment-update":
          this.handlers.onReviewComment?.({
            comment: msg.comment as ReviewComment,
            updated: true,
          });
          break;
        case "agent:presence":
          this.handlers.onAgentPresence?.({
            connected: Boolean(msg.connected),
          });
          break;
        case "presets:update":
          // Wave 9I: broadcast so the Trending tab reloads (it listens on
          // window). Fired after a trend-scout run; not project-scoped.
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("lyra:presets-update"));
          }
          break;
      }
    };

    ws.onclose = () => {
      this.cleanupTimer();
      this.handlers.onStatus?.("closed");
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  }

  private scheduleReconnect() {
    if (this.closed) return;
    const delay = Math.min(this.backoff, 10000);
    this.backoff = Math.min(this.backoff * 2, 10000);
    setTimeout(() => this.connect(), delay);
  }

  private cleanupTimer() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  close() {
    this.closed = true;
    this.cleanupTimer();
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}
