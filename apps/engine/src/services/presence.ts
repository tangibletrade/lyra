import { broadcast } from "../ws.js";

/**
 * Agent presence tracker.
 *
 * The browser tab connects over WS and sees live edits, but an MCP agent talks
 * to the engine over HTTP/REST — the tab has no way to know an agent is attached
 * unless the agent happens to be mutating the timeline. That made the UI show
 * "Connect Claude" even while an agent was connected-but-idle.
 *
 * This module gives the tab a real presence signal. Any MCP tool call that
 * resolves a project (reads OR writes) calls `markMcpActivity(projectId)`, which
 * records a timestamp and broadcasts `{type:"agent:presence", connected:true}`
 * to that project's WS room. A single heartbeat sweeps every project and flips
 * presence back to `false` once no MCP call has touched it for `TTL_MS`, so the
 * signal is sticky across idle gaps but self-heals when the agent goes away.
 */

/** How long a project stays "agent-connected" after the last MCP touch. */
const TTL_MS = 60_000;
/** Heartbeat cadence for expiring stale presence. */
const SWEEP_MS = 5_000;

/** projectId → last MCP activity timestamp (ms). */
const lastMcpAt = new Map<string, number>();
/** projectId → last presence value we broadcast, to avoid redundant sends. */
const broadcastState = new Map<string, boolean>();

let sweepTimer: ReturnType<typeof setInterval> | null = null;

function now(): number {
  return Date.now();
}

/** Broadcast a presence message to the project's WS room. */
function send(projectId: string, connected: boolean): void {
  broadcastState.set(projectId, connected);
  broadcast(projectId, {
    type: "agent:presence",
    projectId,
    connected,
    at: now(),
  });
}

/**
 * Record that an MCP agent just touched `projectId`. Called from the MCP
 * project-resolution chokepoint, so every read and write counts.
 *
 * Always (re-)broadcasts `connected:true` — NOT deduped. Dedup here was a bug:
 * a tab that connects while presence is already `true` would never hear it,
 * because the "value didn't change" guard swallowed the broadcast. Re-sending
 * `true` on every MCP call is idempotent for clients and guarantees any tab,
 * whenever it connected, gets a fresh signal on the agent's next action.
 * Only the `true → false` expiry (in the sweep) is deduped, so an idle project
 * doesn't spam `false`.
 */
export function markMcpActivity(projectId: string): void {
  if (!projectId) return;
  lastMcpAt.set(projectId, now());
  send(projectId, true);
  ensureSweep();
}

/** True if an MCP agent has touched `projectId` within the TTL. */
export function isAgentConnected(projectId: string): boolean {
  const at = lastMcpAt.get(projectId);
  return at != null && now() - at < TTL_MS;
}

/** Lazily start the expiry heartbeat; unref so it never holds the process open. */
function ensureSweep(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const t = now();
    let anyLive = false;
    for (const [projectId, at] of lastMcpAt) {
      if (t - at < TTL_MS) {
        anyLive = true;
      } else {
        // Fire `false` once on the true→false edge, then forget the project.
        if (broadcastState.get(projectId) === true) send(projectId, false);
        broadcastState.delete(projectId);
        lastMcpAt.delete(projectId);
      }
    }
    // Nothing left to expire — stop the timer; markMcpActivity restarts it.
    if (!anyLive && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }, SWEEP_MS);
  // Node timer: don't keep the event loop alive just for presence.
  (sweepTimer as unknown as { unref?: () => void }).unref?.();
}
