"use client";
import * as React from "react";
import { FolderOpen, FileText, Clapperboard } from "lucide-react";
import { AssetPanel } from "./AssetPanel";
import { TranscriptPanel } from "./TranscriptPanel";
import { ReferencePanel } from "./ReferencePanel";
import { useEditorStore } from "@/state/editor-store";

/**
 * Left sidebar tabs: Footage (Assets) · Reference · Transcript. Graphics moved
 * to the right icon rail's preset browser drawer (Wave 6). The right rail can
 * focus a tab here via `requestLeftTab` (Media/Audio → Footage, Captions →
 * Transcript).
 */

type Tab = "assets" | "reference" | "transcript";

const TABS: Array<{ id: Tab; label: string; icon: React.ReactNode }> = [
  { id: "assets", label: "Footage", icon: <FolderOpen className="h-3.5 w-3.5" /> },
  { id: "reference", label: "Ref", icon: <Clapperboard className="h-3.5 w-3.5" /> },
  { id: "transcript", label: "Script", icon: <FileText className="h-3.5 w-3.5" /> },
];

const KNOWN_TABS = new Set<Tab>(["assets", "reference", "transcript"]);

export function LeftPanel() {
  const [tab, setTab] = React.useState<Tab>("assets");
  const leftTab = useEditorStore((s) => s.leftTab);
  const clearLeftTabRequest = useEditorStore((s) => s.clearLeftTabRequest);

  // Respond to a rail request to focus a specific tab.
  React.useEffect(() => {
    if (leftTab && KNOWN_TABS.has(leftTab as Tab)) {
      setTab(leftTab as Tab);
      clearLeftTabRequest();
    }
  }, [leftTab, clearLeftTabRequest]);

  return (
    <aside className="flex w-64 shrink-0 flex-col border-r border-zinc-800 bg-zinc-900">
      <div className="flex shrink-0 border-b border-zinc-800">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`flex flex-1 items-center justify-center gap-1.5 border-b-2 px-1 py-2 text-[11px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500 ${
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
      {tab === "reference" && <ReferencePanel />}
      {tab === "transcript" && <TranscriptPanel />}
    </aside>
  );
}
