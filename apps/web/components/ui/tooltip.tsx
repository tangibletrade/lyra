"use client";
import * as React from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

/**
 * Lightweight hover/focus tooltip with an optional keyboard-shortcut chip.
 * Portalled + viewport-clamped, so it works inside overflow-hidden rails and
 * toolbars. Shows on hover after a short delay and on keyboard focus.
 *
 *   <Tooltip label="Split" hint="S"><IconButton …/></Tooltip>
 *
 * The child must forward mouse/focus events (any element does). We attach via a
 * wrapper span with `display: contents` so layout is untouched.
 */

type Side = "top" | "bottom" | "left" | "right";

export function Tooltip({
  label,
  hint,
  side = "top",
  delay = 350,
  children,
}: {
  label: React.ReactNode;
  /** Shortcut hint string like "Ctrl+K" or "S" (rendered as key caps). */
  hint?: string;
  side?: Side;
  delay?: number;
  children: React.ReactNode;
}) {
  const [coords, setCoords] = React.useState<{ x: number; y: number } | null>(
    null,
  );
  const anchorRef = React.useRef<HTMLSpanElement>(null);
  const timer = React.useRef<number | undefined>(undefined);

  const show = React.useCallback(() => {
    const el = anchorRef.current?.firstElementChild ?? anchorRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const gap = 8;
    let x = cx;
    let y = r.top - gap;
    if (side === "bottom") y = r.bottom + gap;
    if (side === "left") {
      x = r.left - gap;
      y = r.top + r.height / 2;
    }
    if (side === "right") {
      x = r.right + gap;
      y = r.top + r.height / 2;
    }
    setCoords({ x, y });
  }, [side]);

  const scheduleShow = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(show, delay);
  };
  const hide = () => {
    window.clearTimeout(timer.current);
    setCoords(null);
  };

  React.useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <>
      <span
        ref={anchorRef}
        style={{ display: "contents" }}
        onMouseEnter={scheduleShow}
        onMouseLeave={hide}
        onFocusCapture={show}
        onBlurCapture={hide}
      >
        {children}
      </span>
      {coords &&
        createPortal(
          <TooltipSurface {...coords} side={side} label={label} hint={hint} />,
          document.body,
        )}
    </>
  );
}

function TooltipSurface({
  x,
  y,
  side,
  label,
  hint,
}: {
  x: number;
  y: number;
  side: Side;
  label: React.ReactNode;
  hint?: string;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [style, setStyle] = React.useState<React.CSSProperties>({
    left: x,
    top: y,
    opacity: 0,
  });

  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const pad = 6;
    let left = x;
    let top = y;
    // Anchor transform per side.
    if (side === "top") {
      left = x - r.width / 2;
      top = y - r.height;
    } else if (side === "bottom") {
      left = x - r.width / 2;
    } else if (side === "left") {
      left = x - r.width;
      top = y - r.height / 2;
    } else {
      top = y - r.height / 2;
    }
    left = Math.min(Math.max(pad, left), window.innerWidth - r.width - pad);
    top = Math.min(Math.max(pad, top), window.innerHeight - r.height - pad);
    setStyle({ left, top, opacity: 1 });
  }, [x, y, side]);

  return (
    <div
      ref={ref}
      role="tooltip"
      style={style}
      className="pointer-events-none fixed z-[110] flex items-center gap-1.5 whitespace-nowrap rounded-control border border-line-0 bg-bg-2 px-2 py-1 text-[11px] text-ink-0 shadow-float transition-opacity duration-[120ms]"
    >
      <span>{label}</span>
      {hint && <KeyHint hint={hint} />}
    </div>
  );
}

/** Render a "Ctrl+K"-style hint as small key caps. */
export function KeyHint({ hint, className }: { hint: string; className?: string }) {
  const keys = hint.split("+");
  return (
    <span className={cn("flex items-center gap-0.5", className)}>
      {keys.map((k, i) => (
        <kbd
          key={i}
          className="rounded-[3px] border border-line-1 bg-bg-1 px-1 py-px font-mono text-[10px] leading-none text-ink-1"
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}
