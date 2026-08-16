"use client";
import * as React from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Bottom sheet used on phones in place of the desktop side rails.
 *
 * Drag the grab handle down to dismiss — the gesture runs on pointer events
 * with capture, so it survives the finger leaving the handle. Dragging past
 * `DISMISS_PX` (or flicking) closes; anything less springs back.
 */

const DISMISS_PX = 96;
const EXPAND_PX = 48;
const FLICK_VELOCITY = 0.6; // px per ms
/** Height the sheet grows to when dragged up (leaves the top bar reachable). */
const EXPANDED_PCT = 92;

export function MobileSheet({
  open,
  onClose,
  title,
  children,
  /** Sheet height as a fraction of the viewport. */
  heightPct = 72,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  heightPct?: number;
}) {
  const [dragY, setDragY] = React.useState(0);
  // Dragging the handle UP grows the sheet instead of doing nothing. A dense
  // panel like the Inspector does not fit in the default height, so without
  // this the only way to reach its lower controls was scrolling a cramped
  // window. Persisted per sheet so it stays where you put it.
  const [expanded, setExpanded] = React.useState(false);
  const drag = React.useRef<{ y0: number; t0: number } | null>(null);
  const panelRef = React.useRef<HTMLDivElement>(null);

  // Reset any residual drag offset whenever the sheet reopens.
  React.useEffect(() => {
    if (open) setDragY(0);
  }, [open]);

  // Back button / Escape closes the sheet rather than leaving the editor.
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const onPointerDown = (e: React.PointerEvent) => {
    drag.current = { y0: e.clientY, t0: e.timeStamp };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    const dy = e.clientY - drag.current.y0;
    // Track downward drags 1:1 (that gesture dismisses). Upward drags are
    // damped — they resolve to the expanded height on release, so following
    // the finger the whole way would overshoot the sheet's own max.
    setDragY(dy >= 0 ? dy : Math.max(-40, dy / 3));
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    if (!d) return;
    const dy = e.clientY - d.y0;
    const dt = Math.max(1, e.timeStamp - d.t0);
    const velocity = dy / dt;
    setDragY(0);
    if (dy > DISMISS_PX || velocity > FLICK_VELOCITY) {
      // Collapse an expanded sheet first, so one downward drag doesn't jump
      // all the way from full height to closed.
      if (expanded) setExpanded(false);
      else onClose();
      return;
    }
    if (dy < -EXPAND_PX || velocity < -FLICK_VELOCITY) setExpanded(true);
  };

  return (
    <div className="fixed inset-0 z-[60] flex flex-col justify-end md:hidden">
      {/* Scrim */}
      <button
        aria-label={`Close ${title}`}
        onClick={onClose}
        className="absolute inset-0 bg-black/50 backdrop-blur-[2px]"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          "lyra-sheet lyra-safe-bottom surface-panel relative flex min-h-0 flex-col",
          "rounded-t-modal border-t border-line-1 bg-bg-2 shadow-raise",
        )}
        style={{
          height: `${expanded ? EXPANDED_PCT : heightPct}dvh`,
          transform: dragY ? `translateY(${dragY}px)` : undefined,
          // No transition while the finger drives it, or it lags behind.
          transition: drag.current
            ? undefined
            : "transform 200ms cubic-bezier(.2,.8,.2,1), height 200ms cubic-bezier(.2,.8,.2,1)",
        }}
      >
        {/* Grab handle + title bar — the whole strip is the drag target. */}
        <div
          data-touch-drag
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          className="flex shrink-0 cursor-grab flex-col items-center gap-1 border-b border-line-1 px-3 pb-2 pt-2 active:cursor-grabbing"
          title={expanded ? "Drag down to shrink" : "Drag up to expand"}
        >
          <div className="h-1 w-9 rounded-full bg-ink-2/60" />
          <div className="flex w-full items-center justify-between">
            <span className="text-[13px] font-medium text-ink-1">{title}</span>
            <button
              onClick={onClose}
              aria-label={`Close ${title}`}
              className="-mr-1 flex h-9 w-9 items-center justify-center rounded-control text-ink-2 active:bg-bg-3"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="lyra-sheet-body flex min-h-0 flex-1 flex-col overflow-y-auto">
          {children}
        </div>
      </div>
    </div>
  );
}
