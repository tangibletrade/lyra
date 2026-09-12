import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import { URL } from "node:url";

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

/* ------------------------------ relay ------------------------------------ */

/**
 * A second engine process (the stdio MCP transport Claude Desktop launches)
 * shares the SQLite file with the running HTTP engine but has no browser
 * clients of its own: its `broadcast` reached nobody, so every edit Claude
 * made through Desktop was invisible in the editor until a reload — the
 * exact "Claude isn't connected to the editor" symptom, with the DB entirely
 * correct. When a relay target is set, every broadcast is ALSO posted to the
 * running engine's loopback-only `/internal/broadcast`, which fans it out to
 * its clients. Fire-and-forget: a relay failure (engine not running) must
 * never fail the mutation that triggered it.
 */
let relayUrl: string | null = null;

export function setBroadcastRelay(url: string | null): void {
  relayUrl = url;
}

function relay(projectId: string | null, message: unknown): void {
  if (!relayUrl) return;
  fetch(`${relayUrl}/internal/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, message }),
  }).catch(() => {
    /* engine not up — the DB is still right; the editor catches up on reload */
  });
}

/** Broadcast a JSON message to every client subscribed to `projectId`. */
export function broadcast(projectId: string, message: unknown): void {
  for (const client of clients) {
    if (client.projectId === projectId) safeSend(client.socket, message);
  }
  relay(projectId, message);
}

/** Broadcast to every connected client regardless of room (e.g. exports). */
export function broadcastAll(message: unknown): void {
  for (const client of clients) safeSend(client.socket, message);
  relay(null, message);
}

/**
 * Deliver a relayed message to THIS process's clients. Only the HTTP engine
 * calls this (from /internal/broadcast); it deliberately does not re-relay.
 */
export function deliverRelayed(projectId: string | null, message: unknown): void {
  for (const client of clients) {
    if (projectId == null || client.projectId === projectId) safeSend(client.socket, message);
  }
}
