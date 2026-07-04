"use client";
import * as React from "react";
import { useEditorStore } from "@/state/editor-store";

/**
 * Returns a debounced op dispatcher (150ms). Coalesces rapid edits (e.g. slider
 * drags) into one POST per op-key. Keyed so different props debounce
 * independently.
 */
export function useDebouncedOp() {
  const runOp = useEditorStore((s) => s.runOp);
  const timers = React.useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );

  React.useEffect(() => {
    const map = timers.current;
    return () => {
      map.forEach((t) => clearTimeout(t));
      map.clear();
    };
  }, []);

  return React.useCallback(
    (key: string, op: string, args: Record<string, unknown>, delay = 150) => {
      const existing = timers.current.get(key);
      if (existing) clearTimeout(existing);
      timers.current.set(
        key,
        setTimeout(() => {
          timers.current.delete(key);
          void runOp(op, args).catch(() => {
            /* toasts handled upstream where needed */
          });
        }, delay),
      );
    },
    [runOp],
  );
}
