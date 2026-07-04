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
        "rounded-md border text-[12px]",
        call.isError
          ? "border-red-900/60 bg-red-950/30"
          : "border-zinc-800 bg-zinc-900/70",
      )}
    >
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left"
      >
        <ChevronRight
          className={cn(
            "h-3 w-3 shrink-0 text-zinc-500 transition-transform",
            open && "rotate-90",
          )}
        />
        {!call.done ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-violet-400" />
        ) : call.isError ? (
          <AlertTriangle className="h-3 w-3 shrink-0 text-red-400" />
        ) : (
          <Check className="h-3 w-3 shrink-0 text-emerald-400" />
        )}
        <Wrench className="h-3 w-3 shrink-0 text-zinc-500" />
        <span className="truncate font-mono text-zinc-200">{call.name}</span>
        {!open && call.summary && (
          <span className="ml-auto truncate text-[11px] text-zinc-500">
            {firstLine(call.summary)}
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2 border-t border-zinc-800 px-2 py-1.5">
          {call.input != null && (
            <pre className="overflow-x-auto rounded bg-zinc-950 p-1.5 text-[11px] text-zinc-400">
              {safeJson(call.input)}
            </pre>
          )}
          {call.summary && (
            <div className="whitespace-pre-wrap text-[11px] text-zinc-300">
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
                  className="h-20 rounded border border-zinc-700"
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
