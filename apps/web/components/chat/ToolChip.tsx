"use client";
import * as React from "react";
import { ChevronRight, Loader2, Check, AlertTriangle, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ToolCall } from "./chat-store";

/**
 * Collapsible tool-call chip: shows the tool name + status, expands to reveal
 * the input args and result summary. captureFrame results render their PNG
 * frames as thumbnails.
 */
export function ToolChip({ call }: { call: ToolCall }) {
  const [open, setOpen] = React.useState(false);
  const hasImages = (call.images?.length ?? 0) > 0;

  return (
    <div
      className={cn(
        "rounded-card border text-[12px]",
        call.isError
          ? "border-danger/60 bg-danger/10"
          : "border-ai/40 bg-ai-dim",
      )}
    >
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left"
      >
        <ChevronRight
          className={cn(
            "h-3 w-3 shrink-0 text-ink-2 transition-transform",
            open && "rotate-90",
          )}
        />
        {!call.done ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-ai" />
        ) : call.isError ? (
          <AlertTriangle className="h-3 w-3 shrink-0 text-danger" />
        ) : (
          <Check className="h-3 w-3 shrink-0 text-accent" />
        )}
        <Wrench className="h-3 w-3 shrink-0 text-ai" />
        <span className="truncate font-mono text-ink-0">{call.name}</span>
        {!open && call.summary && (
          <span className="ml-auto truncate text-[11px] text-ink-2">
            {firstLine(call.summary)}
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2 border-t border-ai/40 px-2 py-1.5">
          {call.input != null && (
            <pre className="overflow-x-auto rounded-control bg-bg-2 p-1.5 text-[11px] text-ink-1 font-mono">
              {safeJson(call.input)}
            </pre>
          )}
          {call.summary && (
            <div className="whitespace-pre-wrap text-[11px] text-ink-1">
              {call.summary}
            </div>
          )}
          {hasImages && (
            <div className="flex flex-wrap gap-1.5">
              {call.images!.map((b64, i) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={i}
                  src={`data:image/png;base64,${b64}`}
                  alt="captured frame"
                  className="h-20 rounded-control border border-line-1"
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function firstLine(s: string): string {
  const nl = s.indexOf("\n");
  return nl === -1 ? s : s.slice(0, nl);
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
