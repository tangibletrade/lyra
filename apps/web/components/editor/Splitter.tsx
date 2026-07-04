"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Draggable panel splitter (item 4). A 1px hairline with a wide invisible
 * hit-area; drives a dimension via pointer capture. `orientation="vertical"`
 * resizes a horizontal neighbour (drag left/right); `"horizontal"` resizes a
 * vertical neighbour (drag up/down). `sign` flips the delta so both edges of a
 * center panel feel natural. Double-click resets.
 */
export function Splitter({
  orientation,
  start,
  sign = 1,
  onDrag,
  onCommit,
  onReset,
  className,
}: {
  orientation: "vertical" | "horizontal";
  /** The dimension value at pointer-down. */
  start: number;
  /** +1: dimension grows as pointer moves toward positive axis; -1 flips it. */
  sign?: 1 | -1;
  onDrag: (next: number) => void;
  onCommit: () => void;
  onReset: () => void;
  className?: string;
}) {
  const isVertical = orientation === "vertical";
  const dragging = React.useRef<{ origin: number; base: number } | null>(null);

  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    dragging.current = { origin: isVertical ? e.clientX : e.clientY, base: start };
    document.body.style.cursor = isVertical ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragging.current;
    if (!d) return;
    const cur = isVertical ? e.clientX : e.clientY;
    const delta = (cur - d.origin) * sign;
    onDrag(d.base + delta);
  };

  const end = (e: React.PointerEvent) => {
    if (!dragging.current) return;
    dragging.current = null;
    try {
      (e.target as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    onCommit();
  };

  return (
    <div
      role="separator"
      aria-orientation={isVertical ? "vertical" : "horizontal"}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onReset}
      className={cn(
        "group relative z-20 shrink-0",
        isVertical
          ? "w-px cursor-col-resize hover:bg-accent"
          : "h-px cursor-row-resize hover:bg-accent",
        "bg-line-0 transition-colors",
        className,
      )}
    >
      {/* Wider invisible hit target centered on the hairline. */}
      <div
        className={cn(
          "absolute",
          isVertical
            ? "inset-y-0 -left-1.5 -right-1.5"
            : "inset-x-0 -top-1.5 -bottom-1.5",
        )}
      />
    </div>
  );
}
