/**
 * Ephemeral editor UI state — selection, playhead, zoom, and (reserved) a
 * highlighted range — keyed by projectId. This is NOT part of the timeline
 * document: it never touches the DB, never bumps `version`, and never rides
 * the WS `project:update` broadcast (see module doc below for why).
 *
 * Module-level, same pattern as `activeProjectId` in mcp/helpers.ts: the MCP
 * transport (mcp/index.ts) builds a fresh McpServer per HTTP request, so
 * anything the `context` tool needs to see across requests must live at
 * process scope, not request scope. It is intentionally lost on an engine
 * restart — that is correct for "what is open in the browser right now", not
 * a bug — but callers must read a missing entry as "unknown", never as
 * playhead 0 or an empty selection.
 *
 * Staleness is the actual correctness risk here, not storage. A tab left open
 * (or closed without a final update) leaves its last posted state in memory
 * forever; without a TTL the agent would confidently act on an hour-old
 * selection. `readUiState` enforces a TTL and returns `stale:true` instead of
 * silently returning old coordinates as if they were current.
 */

export interface UiRange {
  start: number;
  end: number;
}

export interface UiStateInput {
  selection: string[];
  playhead: number;
  zoom?: number;
  /**
   * Reserved for a future ruler drag-range gesture. Nothing in the editor
   * sets this today (see Timeline.tsx's Ruler, which only seeks on
   * pointerdown/pointermove) — the field exists so the wire format doesn't
   * need to change the day that gesture is added.
   */
  range?: UiRange | null;
  /** Opaque per-tab id so a reader can tell two tabs raced (last write wins). */
  clientId: string;
}

interface StoredUiState extends UiStateInput {
  updatedAt: number;
}

/** How long a posted state is trusted before a reader must treat it as stale. */
export const UI_STATE_TTL_MS = 60_000;

const store = new Map<string, StoredUiState>();

/** Record the latest UI state for a project. Last-writer-wins across tabs. */
export function writeUiState(projectId: string, input: UiStateInput): StoredUiState {
  const entry: StoredUiState = { ...input, updatedAt: Date.now() };
  store.set(projectId, entry);
  return entry;
}

export type ReadUiStateResult =
  | (StoredUiState & { stale: false })
  | { stale: true; updatedAt: number | null };

/**
 * Read back the UI state for a project, applying the TTL. Returns
 * `{stale:true, updatedAt:null}` when no editor has ever posted for this
 * project, or `{stale:true, updatedAt}` when the last post has aged out —
 * distinguishing "never seen" from "seen, but too old to trust" without
 * making the caller guess from a missing field.
 */
export function readUiState(projectId: string): ReadUiStateResult {
  const entry = store.get(projectId);
  if (!entry) return { stale: true, updatedAt: null };
  if (Date.now() - entry.updatedAt > UI_STATE_TTL_MS) {
    return { stale: true, updatedAt: entry.updatedAt };
  }
  return { ...entry, stale: false };
}
