"use client";
import * as React from "react";
import { useTimelineActions } from "./timeline-actions";
import { matchBinding } from "./bindings";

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
