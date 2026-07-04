import { create } from "zustand";
import type { Project } from "@lyra/timeline";
import { engine, type EngineAsset } from "@/lib/engine-client";
import type { WsStatus } from "@/lib/engine-ws";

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

  // lifecycle
  init: (projectId: string, project: Project, version: number, assets: EngineAsset[]) => void;
  reset: () => void;

  // remote-driven
  applyRemoteProject: (version: number, project: Project) => void;
  applyAssetUpdate: (asset: EngineAsset) => void;
  setWsStatus: (s: WsStatus) => void;
  setAssets: (assets: EngineAsset[]) => void;

  // local view state
  setPlayhead: (t: number) => void;
  setZoom: (z: number) => void;
  select: (ids: string[]) => void;
  toggleSelect: (id: string, additive: boolean) => void;
  clearSelection: () => void;

  // mutation
  runOp: (op: string, args: Record<string, unknown>) => Promise<void>;
  runOps: (ops: Array<{ op: string; args: Record<string, unknown> }>) => Promise<void>;
  /** Optimistically replace the local project (for debounced UI edits). */
  patchLocal: (project: Project) => void;

  // server-side history
  undo: () => Promise<void>;
  redo: () => Promise<void>;
}

export const MIN_ZOOM = 10;
export const MAX_ZOOM = 200;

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

  init: (projectId, project, version, assets) =>
    set({ projectId, project, version, assets, selection: [], playhead: 0 }),

  reset: () =>
    set({
      projectId: null,
      project: null,
      version: 0,
      assets: [],
      selection: [],
      playhead: 0,
    }),

  applyRemoteProject: (version, project) => {
    const cur = get();
    // Only accept newer versions (avoids clobbering our own optimistic state
    // with a stale broadcast).
    if (version > cur.version) {
      set({ project, version });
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

  select: (ids) => set({ selection: ids }),
  toggleSelect: (id, additive) =>
    set((s) => {
      if (!additive) return { selection: [id] };
      return s.selection.includes(id)
        ? { selection: s.selection.filter((x) => x !== id) }
        : { selection: [...s.selection, id] };
    }),
  clearSelection: () => set({ selection: [] }),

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
