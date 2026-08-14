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

// `width` accepts a string so the mobile sheet can pass "100%".
export function LeftPanel({ width = 256 }: { width?: number | string }) {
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
    <aside
      className="surface-panel relative z-10 flex shrink-0 flex-col border-r border-line-1 bg-bg-2"
      style={{ width }}
    >
      <div className="hi-edge flex shrink-0 gap-1 border-b border-line-1 bg-bg-1 p-1.5">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-control px-1 py-1.5 text-[11.5px] font-medium transition-colors ${
              tab === t.id
                ? "bg-accent text-accent-ink shadow-raise"
                : "text-ink-2 hover:bg-bg-3 hover:text-ink-1"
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
