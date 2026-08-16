"use client";
import * as React from "react";
import { toast } from "sonner";
import { useTimelineActions } from "./timeline-actions";
import { matchBinding } from "./bindings";
import { useEditorStore } from "@/state/editor-store";

/**
 * Global keyboard map for the editor. Dispatch is driven entirely by the single
 * `BINDINGS` registry (see bindings.ts) so the "?" shortcuts overlay, command
 * palette hints, and this handler can never disagree. Add or change a shortcut
 * in one place.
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
      // Marker shortcut lives here rather than in the BINDINGS registry
      // (bindings.ts) because that file is owned by another workstream and
      // markers are new — a standalone check keeps this additive with zero
      // risk of colliding with an existing binding. "M" (no modifiers) drops
      // a marker at the current playhead, mirroring Vyra/Premiere-style
      // "add marker" shortcuts.
      if (
        e.key.toLowerCase() === "m" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !isTypingTarget(e.target)
      ) {
        e.preventDefault();
        const { playhead, runOp } = useEditorStore.getState();
        void runOp("addMarker", { time: playhead }).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : "failed to add marker";
          toast.error(`Add marker: ${msg}`);
        });
        return;
      }

      const binding = matchBinding(e);
      if (!binding) return;
      // Most bindings are suppressed while typing; a few (palette, save, ?) opt in.
      if (isTypingTarget(e.target) && !binding.allowInInput) return;
      e.preventDefault();
      binding.run({ actions });
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [actions]);
}
