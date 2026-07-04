"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Number field with a drag-scrub label: click-drag horizontally on the label to
 * change the value; or type directly. Used across the Inspector.
 */
export function ScrubNumber({
  label,
  value,
  onChange,
  step = 1,
  min,
  max,
  precision = 2,
  className,
}: {
  label?: string;
  value: number;
  onChange: (v: number) => void;
  step?: number;
  min?: number;
  max?: number;
  precision?: number;
  className?: string;
}) {
  const [text, setText] = React.useState(String(round(value, precision)));
  const dragging = React.useRef<{ startX: number; startVal: number } | null>(
    null,
  );

  React.useEffect(() => {
    if (document.activeElement !== inputRef.current) {
      setText(String(round(value, precision)));
    }
  }, [value, precision]);

  const inputRef = React.useRef<HTMLInputElement>(null);

  const clamp = (v: number) => {
    let out = v;
    if (min != null) out = Math.max(min, out);
    if (max != null) out = Math.min(max, out);
    return out;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    dragging.current = { startX: e.clientX, startVal: value };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!dragging.current) return;
    const dx = e.clientX - dragging.current.startX;
    const next = clamp(dragging.current.startVal + dx * step);
    onChange(round(next, precision));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    dragging.current = null;
    try {
      (e.target as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  return (
    <div className={cn("flex items-center gap-1.5", className)}>
      {label && (
        <span
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          className="w-8 cursor-ew-resize select-none text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-2"
        >
          {label}
        </span>
      )}
      <input
        ref={inputRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          const n = parseFloat(text);
          if (Number.isFinite(n)) onChange(clamp(n));
          else setText(String(round(value, precision)));
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        className="h-7 w-full min-w-0 rounded-control border border-line-1 bg-bg-2 px-2 font-mono text-[12px] tabular-nums text-ink-0 outline-none transition-colors focus:border-accent"
      />
    </div>
  );
}

function round(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
