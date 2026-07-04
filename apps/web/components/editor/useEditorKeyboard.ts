"use client";
import * as React from "react";
import { useEditorStore, MIN_ZOOM, MAX_ZOOM } from "@/state/editor-store";
import { projectDuration } from "@lyra/timeline";
import { useTimelineActions } from "./timeline-actions";

/**
 * Global keyboard map for the editor:
 *   space         play/pause (handled by PreviewPanel via a shared event)
 *   J / K / L     shuttle: rewind step / pause / play (handled by PreviewPanel)
 *   Home / End    seek to start / end
 *   + / -         zoom the timeline in / out
 *   S             split at playhead
 *   Del/Backspace delete selected
 *   ctrl+D        duplicate selected
 *   ctrl+Z        undo (server-side) · ctrl+shift+Z / ctrl+Y redo
 *   arrows        nudge selected ±1 frame (shift = ±10)
 */
export function useEditorKeyboard() {
  const actions = useTimelineActions();

  React.useEffect(() => {
    const isTypingTarget = (el: EventTarget | null) => {
      const n = el as HTMLElement | null;
      if (!n) return false;
      const tag = n.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        n.isContentEditable
      );
    };

    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      const meta = e.ctrlKey || e.metaKey;

      // Space handled globally here (play/pause) via a custom event the
      // PreviewPanel listens for, to keep the player ref encapsulated.
      if (e.code === "Space") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("lyra:toggle-play"));
        return;
      }

      // J/K/L shuttle — PreviewPanel owns the player ref.
      if (!meta && (e.key === "j" || e.key === "J")) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("lyra:shuttle", { detail: "j" }));
        return;
      }
      if (!meta && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("lyra:shuttle", { detail: "k" }));
        return;
      }
      if (!meta && (e.key === "l" || e.key === "L")) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("lyra:shuttle", { detail: "l" }));
        return;
      }

      // Home / End — seek to start / end of the project.
      if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        const { project, setPlayhead } = useEditorStore.getState();
        if (!project) return;
        setPlayhead(e.key === "Home" ? 0 : Math.max(0, projectDuration(project)));
        return;
      }

      // +/- zoom the timeline (also NumpadAdd/Subtract).
      if (
        !meta &&
        (e.key === "+" || e.key === "=" || e.code === "NumpadAdd")
      ) {
        e.preventDefault();
        const { zoom, setZoom } = useEditorStore.getState();
        setZoom(Math.min(MAX_ZOOM, zoom * 1.2));
        return;
      }
      if (
        !meta &&
        (e.key === "-" || e.key === "_" || e.code === "NumpadSubtract")
      ) {
        e.preventDefault();
        const { zoom, setZoom } = useEditorStore.getState();
        setZoom(Math.max(MIN_ZOOM, zoom * 0.83));
        return;
      }

      if (meta && (e.key === "z" || e.key === "Z")) {
        e.preventDefault();
        if (e.shiftKey) void actions.redo();
        else void actions.undo();
        return;
      }
      if (meta && (e.key === "y" || e.key === "Y")) {
        e.preventDefault();
        void actions.redo();
        return;
      }
      if (meta && (e.key === "d" || e.key === "D")) {
        e.preventDefault();
        void actions.duplicateSelected();
        return;
      }
      if (!meta && (e.key === "s" || e.key === "S")) {
        e.preventDefault();
        void actions.splitAtPlayhead();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        void actions.deleteSelected();
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const { project } = useEditorStore.getState();
        if (!project) return;
        const frames = e.shiftKey ? 10 : 1;
        const delta = (frames / project.fps) * (e.key === "ArrowLeft" ? -1 : 1);
        e.preventDefault();
        void actions.nudgeSelected(delta);
        return;
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [actions]);
}
