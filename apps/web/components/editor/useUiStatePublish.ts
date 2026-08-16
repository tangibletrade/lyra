"use client";
import * as React from "react";
import { useEditorStore } from "@/state/editor-store";
import { engine } from "@/lib/engine-client";

/**
 * Publishes ephemeral editor UI state (selection/playhead/zoom) to the engine
 * so the MCP `context`/`viewEditorState` tools can see it. This must NOT be
 * the `useDebouncedOp` pattern: that posts real ops that enter undo history,
 * and a debounce (fire once after the user stops) is the wrong shape here —
 * a continuous 5s scrub needs periodic updates throughout, not just a value
 * at the end. A throttle (leading + trailing) is: send immediately on the
 * first change, then at most once per THROTTLE_MS while changes keep coming.
 *
 * `setPlayhead` is called at frame rate during playback/scrubbing (see
 * editor-store.ts) — posting unthrottled would flood the engine with a POST
 * per frame.
 */

const THROTTLE_MS = 500; // caps a continuous scrub at ~10 POSTs per 5s

function makeClientId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `tab_${Math.random().toString(36).slice(2)}`;
}

export function useUiStatePublish(): void {
  const projectId = useEditorStore((s) => s.projectId);
  const selection = useEditorStore((s) => s.selection);
  const playhead = useEditorStore((s) => s.playhead);
  const zoom = useEditorStore((s) => s.zoom);

  const clientIdRef = React.useRef<string | null>(null);
  if (clientIdRef.current === null) clientIdRef.current = makeClientId();

  const lastSentAtRef = React.useRef(0);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // Always POST the freshest values even when the trailing timer was armed
  // by an earlier, now-stale, render.
  const latestRef = React.useRef({ selection, playhead, zoom });
  latestRef.current = { selection, playhead, zoom };

  React.useEffect(() => {
    if (!projectId) return;

    const send = () => {
      lastSentAtRef.current = Date.now();
      const snapshot = latestRef.current;
      void engine
        .postUiState(projectId, {
          selection: snapshot.selection,
          playhead: snapshot.playhead,
          zoom: snapshot.zoom,
          // No drag-range gesture exists in the editor yet — see Timeline.tsx's
          // Ruler, which only seeks. Wire format is ready; nothing sets it.
          range: null,
          clientId: clientIdRef.current!,
        })
        .catch(() => {
          /* best-effort presence signal — never surface a toast for this */
        });
    };

    const elapsed = Date.now() - lastSentAtRef.current;
    if (elapsed >= THROTTLE_MS) {
      send();
    } else if (!timerRef.current) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        send();
      }, THROTTLE_MS - elapsed);
    }
    // Re-run whenever selection/playhead/zoom change; projectId scopes the target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, selection, playhead, zoom]);

  React.useEffect(() => {
    const timer = timerRef;
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
}
