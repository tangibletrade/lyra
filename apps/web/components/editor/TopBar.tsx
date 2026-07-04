"use client";
import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Download } from "lucide-react";
import { useEditorStore } from "@/state/editor-store";
import { Button } from "@/components/ui/button";
import { ExportDialog } from "./ExportDialog";

const STATUS_COLOR: Record<string, string> = {
  open: "bg-emerald-500",
  connecting: "bg-amber-500",
  closed: "bg-red-500",
};

export function TopBar() {
  const project = useEditorStore((s) => s.project);
  const wsStatus = useEditorStore((s) => s.wsStatus);
  const pending = useEditorStore((s) => s.pending);
  const [exportOpen, setExportOpen] = React.useState(false);

  if (!project) return null;

  return (
    <header className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-900 px-3">
      <div className="flex items-center gap-3">
        <Link href="/">
          <Button variant="ghost" size="icon" aria-label="Back to projects">
            <ArrowLeft className="h-4 w-4" />
          </Button>
        </Link>
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-zinc-100">
            {project.name}
          </span>
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">
            {project.width}×{project.height} · {project.fps}fps
          </span>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
          <span
            className={`h-2 w-2 rounded-full ${STATUS_COLOR[wsStatus] ?? "bg-zinc-500"}`}
            title={`Engine: ${wsStatus}`}
          />
          {pending > 0 ? "saving…" : wsStatus === "open" ? "live" : wsStatus}
        </div>
        <Button variant="primary" size="sm" onClick={() => setExportOpen(true)}>
          <Download className="h-3.5 w-3.5" /> Export
        </Button>
      </div>

      <ExportDialog open={exportOpen} onClose={() => setExportOpen(false)} />
    </header>
  );
}
