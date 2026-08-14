import { create } from "zustand";
import { findItem, type Project } from "@lyra/timeline";
import { engine, type EngineAsset, type ReviewComment } from "@/lib/engine-client";
import type { PresenceOp, PresenceSource, WsStatus } from "@/lib/engine-ws";

/**
 * Central editor store. Holds the authoritative project mirror (replaced from
 * op responses and WS `project:update`), assets, selection, playhead, zoom, and
 * connection status. Mutations POST an op and apply the returned project.
 *
 * Undo/redo is SERVER-SIDE: the engine keeps a per-project snapshot stack and
 * exposes POST /undo and /redo. The store just calls them and applies the
 * returned doc (version always bumps, so WS echoes reconcile cleanly).
 */

interface EditorState {
  projectId: string | null;
  project: Project | null;
  version: number;
  assets: EngineAsset[];
  selection: string[];
  playhead: number; // seconds
  zoom: number; // px per second
  wsStatus: WsStatus;
  pending: number; // in-flight mutation count
  followClaude: boolean;
  /** Wave 12B: when on, playhead/drag snapping includes audio beat grids. */
  snapToBeats: boolean;
  lastAgentAt: number;
  agentSource: PresenceSource | null;
  agentOps: PresenceOp[];
  agentItemIds: string[];
  agentFeed: AgentFeedRow[];

  // Wave 13V: review comments (from share links) — drawer + ruler markers.
  reviewComments: ReviewComment[];
  loadReviewComments: () => Promise<void>;
  upsertReviewComment: (comment: ReviewComment) => void;

  // Wave 14S: color-scopes overlay open state (rendered over the preview stage).
  scopesOpen: boolean;
  setScopesOpen: (open: boolean) => void;

  // right-rail UI
  railDrawer: RailDrawer;
  leftTab: string | null; // requested left-panel tab (rail → left panel)
  setRailDrawer: (d: RailDrawer) => void;
  requestLeftTab: (tab: string) => void;
  clearLeftTabRequest: () => void;

  // lifecycle
  init: (projectId: string, project: Project, version: number, assets: EngineAsset[]) => void;
  reset: () => void;

  // remote-driven
  applyRemoteProject: (
    version: number,
    project: Project,
    meta?: { source?: PresenceSource; ops?: PresenceOp[] },
  ) => void;
  applyAssetUpdate: (asset: EngineAsset) => void;
  setWsStatus: (s: WsStatus) => void;
  setAssets: (assets: EngineAsset[]) => void;

  // local view state
  setPlayhead: (t: number) => void;
  setZoom: (z: number) => void;
  /** Bypasses the interactive MIN_ZOOM floor — for "Zoom to fit" on long footage. */
  setZoomUnclamped: (z: number) => void;
  select: (ids: string[]) => void;
  toggleSelect: (id: string, additive: boolean) => void;
  clearSelection: () => void;
  setFollowClaude: (enabled: boolean) => void;
  setSnapToBeats: (enabled: boolean) => void;
  focusAgentFeedRow: (rowId: string) => void;

  // mutation
  runOp: (op: string, args: Record<string, unknown>) => Promise<void>;
  runOps: (ops: Array<{ op: string; args: Record<string, unknown> }>) => Promise<void>;
  /** Optimistically replace the local project (for debounced UI edits). */
  patchLocal: (project: Project) => void;

  // server-side history
  undo: () => Promise<void>;
  redo: () => Promise<void>;
}

// MIN_ZOOM is the floor for interactive zoom-out (wheel/pinch/button) — below
// this the ruler labels and clip chrome stop being readable. It's independent
// of project length, so "zoom out until the whole timeline fits" can need a
// smaller px/sec than this for long footage; ABSOLUTE_MIN_ZOOM is the true
// floor (just above zero) that only the explicit "Zoom to fit" action uses.
export const MIN_ZOOM = 10;
export const MAX_ZOOM = 200;
export const ABSOLUTE_MIN_ZOOM = 0.5;
const FOLLOW_KEY = "lyra.followClaude";
const SNAP_BEATS_KEY = "lyra.snapToBeats";

/** Right-rail drawers / left-panel focus targets driven by the icon rail. */
export type RailDrawer = "presets" | "voiceover" | "record" | null;

export interface AgentFeedRow {
  id: string;
  at: number;
  label: string;
  itemIds: string[];
}

function initialFollowClaude(): boolean {
  if (typeof window === "undefined") return true;
  return window.localStorage.getItem(FOLLOW_KEY) !== "0";
}

function initialSnapToBeats(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(SNAP_BEATS_KEY) === "1";
}

export const useEditorStore = create<EditorState>((set, get) => ({
  projectId: null,
  project: null,
  version: 0,
  assets: [],
  selection: [],
  playhead: 0,
  zoom: 60,
  wsStatus: "connecting",
  pending: 0,
  followClaude: initialFollowClaude(),
  snapToBeats: initialSnapToBeats(),
  lastAgentAt: 0,
  agentSource: null,
  agentOps: [],
  agentItemIds: [],
  agentFeed: [],
  reviewComments: [],
  scopesOpen: false,
  railDrawer: null,
  leftTab: null,

  loadReviewComments: async () => {
    const { projectId } = get();
    if (!projectId) return;
    try {
      const res = await engine.reviewComments(projectId);
      set({ reviewComments: res.comments });
    } catch {
      /* engine offline / no comments yet — leave as-is */
    }
  },

  upsertReviewComment: (comment) =>
    set((s) => {
      const idx = s.reviewComments.findIndex((c) => c.id === comment.id);
      if (idx === -1) {
        return {
          reviewComments: [...s.reviewComments, comment].sort(
            (a, b) => a.t - b.t,
          ),
        };
      }
      const next = s.reviewComments.slice();
      next[idx] = comment;
      return { reviewComments: next };
    }),

  setScopesOpen: (scopesOpen) => set({ scopesOpen }),

  setRailDrawer: (railDrawer) => set({ railDrawer }),
  requestLeftTab: (leftTab) => set({ leftTab, railDrawer: null }),
  clearLeftTabRequest: () => set({ leftTab: null }),

  init: (projectId, project, version, assets) =>
    set({
      projectId,
      project,
      version,
      assets,
      selection: [],
      playhead: 0,
      lastAgentAt: 0,
      agentSource: null,
      agentOps: [],
      agentItemIds: [],
      agentFeed: [],
      reviewComments: [],
    }),

  reset: () =>
    set({
      projectId: null,
      project: null,
      version: 0,
      assets: [],
      selection: [],
      playhead: 0,
      lastAgentAt: 0,
      agentSource: null,
      agentOps: [],
      agentItemIds: [],
      agentFeed: [],
      reviewComments: [],
    }),

  applyRemoteProject: (version, project, meta) => {
    const cur = get();
    const source = meta?.source;
    const ops = meta?.ops ?? [];
    // Only accept newer versions (avoids clobbering our own optimistic state
    // with a stale broadcast).
    if (version > cur.version) {
      set({ project, version });
    }
    if (source?.kind === "mcp" || source?.kind === "chat") {
      const itemIds = [
        ...new Set(ops.flatMap((op) => op.itemIds).filter((id) => findItem(project, id))),
      ];
      const at = Date.now();
      const label = friendlyOpsLabel(ops, source);
      set((s) => ({
        lastAgentAt: at,
        agentSource: source,
        agentOps: ops,
        agentItemIds: itemIds,
        agentFeed: [
          {
            id: `${at}-${s.agentFeed.length}`,
            at,
            label,
            itemIds,
          },
          ...s.agentFeed,
        ].slice(0, 8),
      }));
    }
  },

  applyAssetUpdate: (asset) => {
    set((s) => {
      const idx = s.assets.findIndex((a) => a.id === asset.id);
      if (idx === -1) return { assets: [...s.assets, asset] };
      const next = s.assets.slice();
      next[idx] = { ...next[idx], ...asset };
      return { assets: next };
    });
  },

  setWsStatus: (wsStatus) => set({ wsStatus }),
  setAssets: (assets) => set({ assets }),

  setPlayhead: (t) => set({ playhead: Math.max(0, t) }),
  setZoom: (z) => set({ zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z)) }),
  setZoomUnclamped: (z) =>
    set({ zoom: Math.max(ABSOLUTE_MIN_ZOOM, Math.min(MAX_ZOOM, z)) }),

  select: (ids) => set({ selection: ids }),
  toggleSelect: (id, additive) =>
    set((s) => {
      if (!additive) return { selection: [id] };
      return s.selection.includes(id)
        ? { selection: s.selection.filter((x) => x !== id) }
        : { selection: [...s.selection, id] };
    }),
  clearSelection: () => set({ selection: [] }),

  setFollowClaude: (enabled) => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(FOLLOW_KEY, enabled ? "1" : "0");
    }
    set({ followClaude: enabled });
  },

  setSnapToBeats: (enabled) => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(SNAP_BEATS_KEY, enabled ? "1" : "0");
    }
    set({ snapToBeats: enabled });
  },

  focusAgentFeedRow: (rowId) => {
    const row = get().agentFeed.find((r) => r.id === rowId);
    if (!row) return;
    set({
      selection: row.itemIds,
      agentItemIds: row.itemIds,
      agentOps: [],
      lastAgentAt: Date.now(),
    });
  },

  patchLocal: (project) => set({ project }),

  runOp: async (op, args) => {
    const { projectId } = get();
    if (!projectId) return;
    set((s) => ({ pending: s.pending + 1 }));
    try {
      const res = await engine.postOp(projectId, op, args);
      set({ project: res.project, version: res.version });
    } finally {
      set((s) => ({ pending: Math.max(0, s.pending - 1) }));
    }
  },

  runOps: async (ops) => {
    const { projectId } = get();
    if (!projectId || ops.length === 0) return;
    set((s) => ({ pending: s.pending + 1 }));
    try {
      const res = await engine.postOpsBatch(projectId, ops);
      set({ project: res.project, version: res.version });
    } finally {
      set((s) => ({ pending: Math.max(0, s.pending - 1) }));
    }
  },

  undo: async () => {
    const { projectId } = get();
    if (!projectId) return;
    set((s) => ({ pending: s.pending + 1 }));
    try {
      const res = await engine.undo(projectId);
      set({ project: res.project, version: res.version });
    } finally {
      set((s) => ({ pending: Math.max(0, s.pending - 1) }));
    }
  },

  redo: async () => {
    const { projectId } = get();
    if (!projectId) return;
    set((s) => ({ pending: s.pending + 1 }));
    try {
      const res = await engine.redo(projectId);
      set({ project: res.project, version: res.version });
    } finally {
      set((s) => ({ pending: Math.max(0, s.pending - 1) }));
    }
  },
}));

function friendlyOpsLabel(ops: PresenceOp[], source: PresenceSource): string {
  if (ops.length === 0) return source.label ?? "Claude updated the project";
  if (ops.length > 1) {
    const count = ops.reduce((n, op) => n + Math.max(1, op.itemIds.length), 0);
    return `${source.label ?? "Claude"} ran ${ops.length} edits on ${count} clip${count === 1 ? "" : "s"}`;
  }
  const op = ops[0]!;
  const item = op.itemIds[0];
  const noun = item ? ` ${item}` : "";
  const verbs: Record<string, string> = {
    addItem: "added",
    addTrack: "added a track",
    splitItem: "split",
    moveItem: "moved",
    trimItem: "trimmed",
    deleteItems: "deleted",
    cloneItem: "duplicated",
    editItemProperties: "edited",
    transformItem: "transformed",
    writeKeyframes: "keyframed",
    writeEffects: "styled",
    setMask: "masked",
    createMask: "masked",
    removeMask: "removed a mask from",
    resizeCanvas: "resized the canvas",
    setProjectStyle: "restyled the project",
    setProjectPersona: "changed the mode",
  };
  const verb = verbs[op.op] ?? op.op;
  return `${verb}${noun}`;
}
