"use client";
import * as React from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

/**
 * Reusable right-click context menu (Darkroom Instrument).
 *
 * Usage:
 *   const menu = useContextMenu();
 *   <div onContextMenu={(e) => menu.open(e, itemsBuilder)} />
 *   {menu.node}
 *
 * `itemsBuilder` returns the menu model at open-time (so it can read fresh
 * state). The menu is portalled to <body>, clamped to the viewport, keyboard
 * navigable (↑/↓/Enter), and closes on Escape / outside click / scroll.
 */

export type MenuItem =
  | {
      kind?: "item";
      label: string;
      icon?: React.ReactNode;
      hint?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    }
  | { kind: "separator" };

interface OpenState {
  x: number;
  y: number;
  items: MenuItem[];
}

export function useContextMenu() {
  const [state, setState] = React.useState<OpenState | null>(null);

  const open = React.useCallback(
    (e: React.MouseEvent | MouseEvent, items: MenuItem[] | (() => MenuItem[])) => {
      e.preventDefault();
      e.stopPropagation();
      const resolved = typeof items === "function" ? items() : items;
      if (resolved.length === 0) return;
      setState({ x: e.clientX, y: e.clientY, items: resolved });
    },
    [],
  );

  const close = React.useCallback(() => setState(null), []);

  const node = state ? (
    <ContextMenuSurface {...state} onClose={close} />
  ) : null;

  return { open, close, node, isOpen: state != null };
}

function ContextMenuSurface({
  x,
  y,
  items,
  onClose,
}: OpenState & { onClose: () => void }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [pos, setPos] = React.useState({ x, y });
  const selectable = React.useMemo(
    () =>
      items
        .map((it, i) => ({ it, i }))
        .filter(({ it }) => it.kind !== "separator") as Array<{
        it: Extract<MenuItem, { onSelect: () => void }>;
        i: number;
      }>,
    [items],
  );
  const [active, setActive] = React.useState(0);

  // Clamp to viewport after mount (measure the real size).
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const pad = 8;
    let nx = x;
    let ny = y;
    if (x + r.width + pad > window.innerWidth) nx = window.innerWidth - r.width - pad;
    if (y + r.height + pad > window.innerHeight) ny = window.innerHeight - r.height - pad;
    setPos({ x: Math.max(pad, nx), y: Math.max(pad, ny) });
    el.focus();
  }, [x, y]);

  React.useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onScroll = () => onClose();
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("wheel", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("wheel", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [onClose]);

  const fire = (item: Extract<MenuItem, { onSelect: () => void }>) => {
    if (item.disabled) return;
    onClose();
    item.onSelect();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (a + 1) % selectable.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a - 1 + selectable.length) % selectable.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = selectable[active];
      if (target) fire(target.it);
    }
  };

  return createPortal(
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="surface-float fixed z-[100] min-w-[192px] overflow-hidden rounded-card border border-line-0 p-1 outline-none"
      style={{ left: pos.x, top: pos.y }}
    >
      {items.map((item, idx) => {
        if (item.kind === "separator") {
          return <div key={idx} className="mx-1 my-1 h-px bg-line-0" />;
        }
        const selIndex = selectable.findIndex((s) => s.i === idx);
        const isActive = selIndex === active;
        return (
          <button
            key={idx}
            role="menuitem"
            disabled={item.disabled}
            onMouseEnter={() => selIndex >= 0 && setActive(selIndex)}
            onClick={() => fire(item)}
            className={cn(
              "flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[13px] transition-colors",
              item.disabled
                ? "cursor-not-allowed text-ink-2"
                : item.danger
                  ? "text-danger hover:bg-danger/15"
                  : "text-ink-1 hover:text-ink-0",
              isActive && !item.disabled && (item.danger ? "bg-danger/15" : "bg-bg-3 text-ink-0"),
            )}
          >
            {item.icon != null && (
              <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center [&>svg]:h-3.5 [&>svg]:w-3.5">
                {item.icon}
              </span>
            )}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.hint && (
              <span className="font-mono tabular-nums text-[11px] text-ink-2">
                {item.hint}
              </span>
            )}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
