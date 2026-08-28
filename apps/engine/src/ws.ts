import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import { URL } from "node:url";
import { isAgentConnected } from "./services/presence.js";

/**
 * WebSocket hub. Attaches a `ws` server to the same Node HTTP server on the
 * `/ws` upgrade path. Clients connect with `?projectId=<id>` and join a room;
 * `broadcast(projectId, message)` fans a JSON message out to that room.
 *
 * Client → server: only `{type:"ping"}` keepalive is expected (replied with
 * `{type:"pong"}`). All mutations go through REST.
 */

interface Client {
  socket: WebSocket;
  projectId: string;
}

const clients = new Set<Client>();
let wss: WebSocketServer | null = null;

export function attachWebSocketServer(server: Server): WebSocketServer {
  wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      /* ignore */
    }
    if (pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss!.handleUpgrade(req, socket, head, (ws) => {
      wss!.emit("connection", ws, req);
    });
  });

  wss.on("connection", (socket, req) => {
    let projectId = "";
    try {
      projectId =
        new URL(req.url ?? "/", "http://localhost").searchParams.get(
          "projectId",
        ) ?? "";
    } catch {
      /* ignore */
    }

    const client: Client = { socket, projectId };
    clients.add(client);

    socket.on("message", (data) => {
      let msg: unknown;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (
        msg &&
        typeof msg === "object" &&
        (msg as { type?: string }).type === "ping"
      ) {
        safeSend(socket, { type: "pong" });
      }
    });

    socket.on("close", () => clients.delete(client));
    socket.on("error", () => clients.delete(client));

    safeSend(socket, { type: "connected", projectId });
    // Tell a freshly-opened tab whether an MCP agent is already attached to
    // this project, so it renders the connected state without waiting for the
    // next presence change.
    if (projectId && isAgentConnected(projectId)) {
      safeSend(socket, {
        type: "agent:presence",
        projectId,
        connected: true,
        at: Date.now(),
      });
    }
  });

  return wss;
}

function safeSend(socket: WebSocket, message: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* ignore broken pipe */
    }
  }
}

/** Broadcast a JSON message to every client subscribed to `projectId`. */
export function broadcast(projectId: string, message: unknown): void {
  for (const client of clients) {
    if (client.projectId === projectId) safeSend(client.socket, message);
  }
}

/** Broadcast to every connected client regardless of room (e.g. exports). */
export function broadcastAll(message: unknown): void {
  for (const client of clients) safeSend(client.socket, message);
}
