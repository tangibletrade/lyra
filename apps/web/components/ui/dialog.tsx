"use client";
import * as React from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

/** Hand-rolled modal dialog (overlay + centered panel). */
export function Dialog({
  open,
  onClose,
  title,
  children,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: React.ReactNode;
  className?: string;
}) {
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[4px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={cn(
          // max-h + scroll so tall dialogs stay reachable on a phone.
          "surface-float flex max-h-[88dvh] w-full max-w-md flex-col rounded-modal border border-line-1",
          className,
        )}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-line-0 px-6 py-3.5">
          <h2 className="text-[14px] font-semibold text-ink-0">{title}</h2>
          <button
            onClick={onClose}
            className="-mr-1.5 rounded-control p-1.5 text-ink-2 transition-colors hover:bg-bg-3 hover:text-ink-0"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-6">{children}</div>
      </div>
    </div>
  );
}
