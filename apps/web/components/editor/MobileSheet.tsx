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
const FLICK_VELOCITY = 0.6; // px per ms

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
    // Downward only — dragging up shouldn't stretch the sheet.
    setDragY(Math.max(0, e.clientY - drag.current.y0));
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
    if (dy > DISMISS_PX || dy / dt > FLICK_VELOCITY) onClose();
    else setDragY(0);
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
          height: `${heightPct}dvh`,
          transform: dragY ? `translateY(${dragY}px)` : undefined,
          // No transition while the finger drives it, or it lags behind.
          transition: drag.current ? undefined : "transform 200ms cubic-bezier(.2,.8,.2,1)",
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
        >
          <div className="h-1 w-9 rounded-full bg-line-0" />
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
