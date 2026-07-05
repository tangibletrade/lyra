"use client";
import * as React from "react";
import { Keyboard, X } from "lucide-react";
import { bindingsByGroup, BINDING_GROUPS } from "./bindings";
import { KeyHint } from "@/components/ui/tooltip";

/**
 * "?" keyboard-shortcuts overlay (DESIGN-SPEC UX mechanics item 5). The rows
 * are GENERATED from the single bindings registry (bindings.ts), so this list
 * can never drift from the live keyboard handler. Groups: Playback, Editing,
 * Tools, View. Footer hosts the "Show tour" entry (item 8) which replays the
 * first-run onboarding hints.
 */
export function ShortcutsOverlay() {
  const [open, setOpen] = React.useState(false);

  React.useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener("lyra:shortcuts", onOpen);
    return () => window.removeEventListener("lyra:shortcuts", onOpen);
  }, []);

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open) return null;
  const groups = bindingsByGroup();

  return (
    <div
      className="fixed inset-0 z-[95] flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
      data-shortcuts-overlay
    >
      <div className="w-full max-w-2xl overflow-hidden rounded-modal border border-line-1 bg-bg-1 shadow-float">
        <div className="flex items-center justify-between border-b border-line-0 px-5 py-3">
          <h2 className="flex items-center gap-2 text-[13px] font-semibold text-ink-0">
            <Keyboard className="h-4 w-4 text-ink-2" /> Keyboard shortcuts
          </h2>
          <button
            onClick={() => setOpen(false)}
            className="rounded-control text-ink-2 transition-colors hover:text-ink-0"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="lyra-scroll grid max-h-[64vh] grid-cols-1 gap-x-8 gap-y-4 overflow-y-auto p-5 sm:grid-cols-2">
          {BINDING_GROUPS.map((group) => (
            <div key={group}>
              <div className="micro-label mb-2">{group}</div>
              <ul className="flex flex-col">
                {groups[group].map((b) => (
                  <li
                    key={b.id}
                    className="flex items-center justify-between gap-3 border-b border-line-0 py-1.5 last:border-b-0"
                  >
                    <span className="min-w-0 truncate text-xs text-ink-1">
                      {b.label}
                    </span>
                    <KeyHint hint={b.keys.join("+")} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="flex items-center justify-between border-t border-line-0 px-5 py-2.5">
          <span className="text-[11px] text-ink-2">
            Also: hover any control for its shortcut.
          </span>
          <button
            onClick={() => {
              setOpen(false);
              window.dispatchEvent(new CustomEvent("lyra:show-tour"));
            }}
            className="rounded-control border border-line-1 px-2.5 py-1 text-[11px] text-ink-1 transition-colors hover:border-accent hover:text-ink-0"
          >
            Show tour
          </button>
        </div>
      </div>
    </div>
  );
}
