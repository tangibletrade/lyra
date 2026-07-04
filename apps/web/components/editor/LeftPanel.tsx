"use client";
import * as React from "react";
import { FolderOpen, Sparkles, FileText, Clapperboard } from "lucide-react";
import { AssetPanel } from "./AssetPanel";
import { GraphicsPanel } from "./GraphicsPanel";
import { TranscriptPanel } from "./TranscriptPanel";
import { ReferencePanel } from "./ReferencePanel";

/** Left sidebar tabs: Assets · Graphics · Reference · Transcript. */

type Tab = "assets" | "graphics" | "reference" | "transcript";

const TABS: Array<{ id: Tab; label: string; icon: React.ReactNode }> = [
  { id: "assets", label: "Assets", icon: <FolderOpen className="h-3.5 w-3.5" /> },
  { id: "graphics", label: "Graphics", icon: <Sparkles className="h-3.5 w-3.5" /> },
  { id: "reference", label: "Ref", icon: <Clapperboard className="h-3.5 w-3.5" /> },
  { id: "transcript", label: "Script", icon: <FileText className="h-3.5 w-3.5" /> },
];

export function LeftPanel() {
  const [tab, setTab] = React.useState<Tab>("assets");

  return (
    <aside className="flex w-64 shrink-0 flex-col border-r border-zinc-800 bg-zinc-900">
      <div className="flex shrink-0 border-b border-zinc-800">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`flex flex-1 items-center justify-center gap-1.5 border-b-2 px-1 py-2 text-[11px] font-medium transition-colors ${
              tab === t.id
                ? "border-violet-500 text-zinc-100"
                : "border-transparent text-zinc-500 hover:text-zinc-300"
            }`}
            title={t.label}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </div>
      {tab === "assets" && <AssetPanel />}
      {tab === "graphics" && <GraphicsPanel />}
      {tab === "reference" && <ReferencePanel />}
      {tab === "transcript" && <TranscriptPanel />}
    </aside>
  );
}
