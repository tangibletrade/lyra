"use client";
/**
 * Single source of truth for editor keyboard bindings.
 *
 * Both `useEditorKeyboard` (the live handler) and the "?" shortcuts overlay
 * read from this one array, so the help overlay can never drift from the real
 * behaviour. The command palette also reuses these definitions for its action
 * list + shortcut hints.
 *
 * A binding declares how to MATCH a KeyboardEvent (via `combo`) and how to
 * DISPLAY the chord (via `keys`, an ordered list of key-cap labels). The
 * handler is a thunk that receives the shared action bundle + a small env, so
 * the same registry drives dispatch and documentation.
 */
import type { useTimelineActions } from "./timeline-actions";
import { useEditorStore, MIN_ZOOM, MAX_ZOOM } from "@/state/editor-store";
import { projectDuration } from "@lyra/timeline";

export type BindingGroup = "Playback" | "Editing" | "Tools" | "View";

export interface BindingEnv {
  actions: ReturnType<typeof useTimelineActions>;
}

export interface KeyCombo {
  /** event.key (case-insensitive) OR event.code (when `code: true`). */
  key: string;
  /** Match against event.code instead of event.key. */
  code?: boolean;
  /** Require Ctrl/Cmd. undefined = must be absent. */
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export interface Binding {
  id: string;
  group: BindingGroup;
  /** Human label for the overlay + palette. */
  label: string;
  /** Ordered key-cap labels, e.g. ["Ctrl", "D"]. */
  keys: string[];
  /** One or more event-matching combos (aliases collapse to one row). */
  combos: KeyCombo[];
  /** Runs on match. Return handled=false to fall through (rare). */
  run: (env: BindingEnv) => void;
  /** When true, still fires while typing in an input (default false). */
  allowInInput?: boolean;
}

const IS_MAC =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
/** The meta cap label ("⌘" on mac, "Ctrl" elsewhere). */
export const META_LABEL = IS_MAC ? "⌘" : "Ctrl";

function comboMatches(e: KeyboardEvent, c: KeyCombo): boolean {
  const meta = e.ctrlKey || e.metaKey;
  if (!!c.meta !== meta) return false;
  if (!!c.shift !== e.shiftKey) return false;
  if (!!c.alt !== e.altKey) return false;
  if (c.code) return e.code === c.key;
  return e.key.toLowerCase() === c.key.toLowerCase();
}

/** Fire a window CustomEvent (used by bindings the PreviewPanel owns). */
function emit(name: string, detail?: unknown) {
  window.dispatchEvent(new CustomEvent(name, detail == null ? undefined : { detail }));
}

/* -------------------------------------------------------------------------- */
/* The registry                                                               */
/* -------------------------------------------------------------------------- */

export const BINDINGS: Binding[] = [
  /* ---- Playback ---- */
  {
    id: "playPause",
    group: "Playback",
    label: "Play / pause",
    keys: ["Space"],
    combos: [{ key: "Space", code: true }],
    run: () => emit("lyra:toggle-play"),
  },
  {
    id: "shuttleBack",
    group: "Playback",
    label: "Shuttle back",
    keys: ["J"],
    combos: [{ key: "j" }],
    run: () => emit("lyra:shuttle", "j"),
  },
  {
    id: "shuttleStop",
    group: "Playback",
    label: "Pause shuttle",
    keys: ["K"],
    combos: [{ key: "k" }],
    run: () => emit("lyra:shuttle", "k"),
  },
  {
    id: "shuttleFwd",
    group: "Playback",
    label: "Shuttle forward",
    keys: ["L"],
    combos: [{ key: "l" }],
    run: () => emit("lyra:shuttle", "l"),
  },
  {
    id: "seekStart",
    group: "Playback",
    label: "Go to start",
    keys: ["Home"],
    combos: [{ key: "Home" }, { key: "Home", shift: true }],
    run: () => {
      const { project, setPlayhead } = useEditorStore.getState();
      if (project) setPlayhead(0);
    },
  },
  {
    id: "seekEnd",
    group: "Playback",
    label: "Go to end",
    keys: ["End"],
    combos: [{ key: "End" }, { key: "End", shift: true }],
    run: () => {
      const { project, setPlayhead } = useEditorStore.getState();
      if (project) setPlayhead(Math.max(0, projectDuration(project)));
    },
  },

  /* ---- Editing ---- */
  {
    id: "split",
    group: "Editing",
    label: "Split at playhead",
    keys: ["S"],
    combos: [{ key: "s" }],
    run: ({ actions }) => void actions.splitAtPlayhead(),
  },
  {
    id: "delete",
    group: "Editing",
    label: "Delete selected",
    keys: ["Del"],
    combos: [{ key: "Delete" }, { key: "Backspace" }],
    run: ({ actions }) => void actions.deleteSelected(),
  },
  {
    id: "rippleDelete",
    group: "Editing",
    label: "Ripple delete (close gap)",
    keys: ["Shift", "Del"],
    combos: [
      { key: "Delete", shift: true },
      { key: "Backspace", shift: true },
    ],
    run: ({ actions }) => void actions.rippleDeleteSelected(),
  },
  {
    id: "duplicate",
    group: "Editing",
    label: "Duplicate",
    keys: [META_LABEL, "D"],
    combos: [{ key: "d", meta: true }],
    run: ({ actions }) => void actions.duplicateSelected(),
  },
  {
    id: "undo",
    group: "Editing",
    label: "Undo",
    keys: [META_LABEL, "Z"],
    combos: [{ key: "z", meta: true }],
    run: ({ actions }) => void actions.undo(),
  },
  {
    id: "redo",
    group: "Editing",
    label: "Redo",
    keys: [META_LABEL, "Shift", "Z"],
    combos: [{ key: "z", meta: true, shift: true }, { key: "y", meta: true }],
    run: ({ actions }) => void actions.redo(),
  },
  {
    id: "nudgeLeft",
    group: "Editing",
    label: "Nudge left 1 frame",
    keys: ["←"],
    combos: [{ key: "ArrowLeft" }],
    run: ({ actions }) => {
      const { project } = useEditorStore.getState();
      if (project) void actions.nudgeSelected(-1 / project.fps);
    },
  },
  {
    id: "nudgeRight",
    group: "Editing",
    label: "Nudge right 1 frame",
    keys: ["→"],
    combos: [{ key: "ArrowRight" }],
    run: ({ actions }) => {
      const { project } = useEditorStore.getState();
      if (project) void actions.nudgeSelected(1 / project.fps);
    },
  },
  {
    id: "nudgeLeft10",
    group: "Editing",
    label: "Nudge left 10 frames",
    keys: ["Shift", "←"],
    combos: [{ key: "ArrowLeft", shift: true }],
    run: ({ actions }) => {
      const { project } = useEditorStore.getState();
      if (project) void actions.nudgeSelected(-10 / project.fps);
    },
  },
  {
    id: "nudgeRight10",
    group: "Editing",
    label: "Nudge right 10 frames",
    keys: ["Shift", "→"],
    combos: [{ key: "ArrowRight", shift: true }],
    run: ({ actions }) => {
      const { project } = useEditorStore.getState();
      if (project) void actions.nudgeSelected(10 / project.fps);
    },
  },

  /* ---- Tools ---- */
  {
    id: "commandPalette",
    group: "Tools",
    label: "Command palette",
    keys: [META_LABEL, "K"],
    combos: [{ key: "k", meta: true }],
    allowInInput: true,
    run: () => emit("lyra:command-palette"),
  },
  {
    id: "saveCheckpoint",
    group: "Tools",
    label: "Save checkpoint",
    keys: [META_LABEL, "S"],
    combos: [{ key: "s", meta: true }],
    allowInInput: true,
    run: () => emit("lyra:save-checkpoint"),
  },
  {
    id: "toggleChat",
    group: "Tools",
    label: "Toggle AI copilot",
    keys: ["C"],
    combos: [{ key: "c" }],
    run: () => emit("lyra:toggle-chat"),
  },
  {
    id: "shortcuts",
    group: "Tools",
    label: "Keyboard shortcuts",
    keys: ["?"],
    combos: [{ key: "?" }, { key: "/", shift: true }],
    run: () => emit("lyra:shortcuts"),
  },

  /* ---- View ---- */
  {
    id: "zoomIn",
    group: "View",
    label: "Zoom timeline in",
    keys: ["+"],
    combos: [
      { key: "+" },
      { key: "=" },
      { key: "NumpadAdd", code: true },
    ],
    run: () => {
      const { zoom, setZoom } = useEditorStore.getState();
      setZoom(Math.min(MAX_ZOOM, zoom * 1.2));
    },
  },
  {
    id: "zoomOut",
    group: "View",
    label: "Zoom timeline out",
    keys: ["−"],
    combos: [
      { key: "-" },
      { key: "_" },
      { key: "NumpadSubtract", code: true },
    ],
    run: () => {
      const { zoom, setZoom } = useEditorStore.getState();
      setZoom(Math.max(MIN_ZOOM, zoom * 0.83));
    },
  },
  {
    id: "zoomToFit",
    group: "View",
    label: "Zoom timeline to fit",
    keys: ["Shift", "1"],
    combos: [{ key: "1", shift: true }],
    // Fit needs the scroll container's live width, which only the Timeline
    // component has — routed through a DOM event like the other
    // component-scoped toggles (lyra:toggle-chat, lyra:toggle-comments).
    run: () => {
      window.dispatchEvent(new CustomEvent("lyra:zoom-fit"));
    },
  },
  {
    id: "snapToBeats",
    group: "View",
    label: "Snap to beats",
    keys: ["B"],
    combos: [{ key: "b" }],
    run: () => {
      const { snapToBeats, setSnapToBeats } = useEditorStore.getState();
      setSnapToBeats(!snapToBeats);
    },
  },
];

/** Find the first binding whose combo matches the event. */
export function matchBinding(e: KeyboardEvent): Binding | undefined {
  return BINDINGS.find((b) => b.combos.some((c) => comboMatches(e, c)));
}

/** Bindings grouped for the shortcuts overlay, in group order. */
export const BINDING_GROUPS: BindingGroup[] = [
  "Playback",
  "Editing",
  "Tools",
  "View",
];

export function bindingsByGroup(): Record<BindingGroup, Binding[]> {
  const out: Record<BindingGroup, Binding[]> = {
    Playback: [],
    Editing: [],
    Tools: [],
    View: [],
  };
  for (const b of BINDINGS) out[b.group].push(b);
  return out;
}

/** Look up a binding's display keys by id (for palette hints / tooltips). */
export function bindingKeys(id: string): string[] | undefined {
  return BINDINGS.find((b) => b.id === id)?.keys;
}

/** Render a binding's keys as a compact string ("Ctrl+D"). */
export function bindingHint(id: string): string | undefined {
  const keys = bindingKeys(id);
  return keys?.join("+");
}
