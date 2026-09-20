"use client";
import * as React from "react";
import {
  FolderOpen,
  Plus,
  SlidersHorizontal,
  MessageSquare,
  ChevronDown,
  ChevronUp,
  Captions,
  AudioLines,
} from "lucide-react";
import { useEditorStore } from "@/state/editor-store";
import { useChatStore } from "../chat/chat-store";
import { cn } from "@/lib/utils";
import { TopBar } from "./TopBar";
import { LeftPanel } from "./LeftPanel";
import { PreviewPanel } from "./PreviewPanel";
import { Inspector } from "./Inspector";
import { Timeline } from "./Timeline";
import { RightRail } from "./RightRail";
import { MobileSheet } from "./MobileSheet";
import { MobileCaptionsSheet } from "./MobileCaptionsSheet";
import { MobileSoundsSheet } from "./MobileSoundsSheet";

/**
 * Phone shell (<768px). The desktop editor is three fixed columns around a
 * center stack; that can't survive a 390px viewport, so on mobile the same
 * components are stacked vertically — preview over timeline — and the side
 * rails become bottom sheets reachable from a tab bar.
 *
 * Deliberately reuses LeftPanel/Inspector/RightRail rather than reimplementing
 * them, so features added to the desktop editor show up here for free.
 */

type Sheet = "footage" | "add" | "captions" | "sounds" | "inspect" | null;

/**
 * Timeline height on a phone. A vertical (9:16) canvas nearly matches a phone's
 * own aspect ratio, so an unconstrained preview (flex-1) fills almost the whole
 * screen and squeezes the timeline — the surface you actually edit on — down to
 * a sliver. Give the timeline a bigger, deliberate share of the fixed vertical
 * budget instead; the preview still gets whatever's left and stays correctly
 * letterboxed, just smaller.
 */
const TIMELINE_H = 264;

export function MobileEditor({
  timelineWrapRef,
  children,
}: {
  timelineWrapRef: React.RefObject<HTMLDivElement>;
  /** Overlays (comment markers, palette, drawers) rendered by the parent. */
  children?: React.ReactNode;
}) {
  const [sheet, setSheet] = React.useState<Sheet>(null);
  // Collapsing the timeline hands its 264px back to the preview — the only way
  // to see the frame properly on a handheld, where the two are fighting over
  // one short viewport. Purely local view state: nothing about the edit changes.
  const [timelineOpen, setTimelineOpen] = React.useState(true);
  const selection = useEditorStore((s) => s.selection);
  const leftTab = useEditorStore((s) => s.leftTab);
  const toggleChat = useChatStore((s) => s.toggle);

  // A rail action that focuses a left-panel tab (Media/Audio/Captions) should
  // swap the sheet over to Footage instead of silently doing nothing.
  React.useEffect(() => {
    if (leftTab) setSheet("footage");
  }, [leftTab]);

  // Deliberately no auto-open on selection: you usually tap a clip to act on
  // it (split, delete), and a sheet springing up over the timeline fights that.
  // The Inspect tab shows a dot when there's a selection instead.

  return (
    <div className="editor-root flex h-[100dvh] w-screen flex-col overflow-hidden bg-bg-0">
      {/* TopBar is dense and desktop-first — let it scroll sideways rather than
          wrap or squash its controls. The right-edge fade signals there's more
          to scroll to, so a hard content cutoff doesn't read as broken UI. */}
      <div
        className="lyra-safe-top relative shrink-0 overflow-x-auto overflow-y-hidden"
        style={{
          WebkitMaskImage:
            "linear-gradient(to right, black calc(100% - 28px), transparent 100%)",
          maskImage:
            "linear-gradient(to right, black calc(100% - 28px), transparent 100%)",
        }}
      >
        <div className="min-w-max">
          <TopBar />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {/* Must be a flex COLUMN, not a plain block: PreviewPanel's root is
            `flex-1`, which is inert without a flex parent — the stage then
            collapses to content height (a sliver of letterbox), the space
            below the transport goes dead, and the zero-height Remotion player
            silently refuses to play. */}
        <div className="flex min-h-0 flex-1 flex-col">
          <PreviewPanel />
        </div>
        <div
          ref={timelineWrapRef}
          className="relative flex shrink-0 flex-col border-t border-line-1"
        >
          {/* Full-width grab bar: the whole strip is the hit target, not just
              the chevron, so it stays comfortable to tap one-handed. */}
          <button
            onClick={() => setTimelineOpen((v) => !v)}
            aria-expanded={timelineOpen}
            aria-label={timelineOpen ? "Hide timeline" : "Show timeline"}
            className="flex h-7 shrink-0 items-center justify-center gap-1.5 border-b border-line-1 bg-bg-2 text-[10.5px] font-medium text-ink-2 active:bg-bg-3"
          >
            {timelineOpen ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" />
            )}
            {timelineOpen ? "Hide timeline" : "Timeline"}
          </button>
          {/* Kept mounted when collapsed — unmounting Timeline would drop its
              scroll position and zoom, and re-measuring on every toggle makes
              the reopen visibly janky. */}
          <div className={cn(timelineOpen ? "flex flex-col" : "hidden")}>
            <Timeline height={TIMELINE_H} />
            {children}
          </div>
        </div>
      </div>

      <MobileTabBar
        sheet={sheet}
        onSelect={(s) => setSheet((cur) => (cur === s ? null : s))}
        onChat={toggleChat}
        selectionCount={selection.length}
      />

      <MobileSheet
        open={sheet === "footage"}
        onClose={() => setSheet(null)}
        title="Footage"
      >
        <LeftPanel width="100%" />
      </MobileSheet>

      <MobileSheet
        open={sheet === "add"}
        onClose={() => setSheet(null)}
        title="Add"
        heightPct={46}
      >
        <RightRail variant="sheet" />
      </MobileSheet>

      <MobileSheet
        open={sheet === "captions"}
        onClose={() => setSheet(null)}
        title="Captions"
      >
        <MobileCaptionsSheet />
      </MobileSheet>

      <MobileSheet
        open={sheet === "sounds"}
        onClose={() => setSheet(null)}
        title="Sounds"
        heightPct={80}
      >
        <MobileSoundsSheet />
      </MobileSheet>

      <MobileSheet
        open={sheet === "inspect"}
        onClose={() => setSheet(null)}
        title="Inspector"
      >
        <Inspector width="100%" />
      </MobileSheet>
    </div>
  );
}

function MobileTabBar({
  sheet,
  onSelect,
  onChat,
  selectionCount,
}: {
  sheet: Sheet;
  onSelect: (s: Exclude<Sheet, null>) => void;
  onChat: () => void;
  selectionCount: number;
}) {
  return (
    <nav className="lyra-safe-bottom flex shrink-0 items-stretch border-t border-line-1 bg-bg-2">
      <TabButton
        icon={<FolderOpen />}
        label="Footage"
        active={sheet === "footage"}
        onClick={() => onSelect("footage")}
      />
      <TabButton
        icon={<Plus />}
        label="Add"
        active={sheet === "add"}
        onClick={() => onSelect("add")}
      />
      <TabButton
        icon={<Captions />}
        label="Captions"
        active={sheet === "captions"}
        onClick={() => onSelect("captions")}
      />
      <TabButton
        icon={<AudioLines />}
        label="Sounds"
        active={sheet === "sounds"}
        onClick={() => onSelect("sounds")}
      />
      <TabButton
        icon={<SlidersHorizontal />}
        label="Inspect"
        active={sheet === "inspect"}
        // Dot for a single selection, count for a multi-selection — so the tab
        // advertises that there's something to inspect without stealing focus.
        badge={selectionCount > 1 ? selectionCount : selectionCount === 1 ? "dot" : undefined}
        onClick={() => onSelect("inspect")}
      />
      <TabButton icon={<MessageSquare />} label="Claude" onClick={onChat} />
    </nav>
  );
}

function TabButton({
  icon,
  label,
  active,
  badge,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  /** A number renders a count pill; "dot" renders a bare presence dot. */
  badge?: number | "dot";
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      // min-h-[52px] keeps every tab at/above the ~44px comfortable touch target.
      className={cn(
        // min-w-0 + truncate: six tabs at 390px leaves ~65px each, and without
        // this "Captions" wraps and shoves the bar taller than its siblings.
        "relative flex min-h-[52px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-0.5 text-[10px] font-medium transition-colors",
        active ? "text-accent" : "text-ink-2 active:bg-bg-3",
      )}
    >
      <span className="[&>svg]:h-5 [&>svg]:w-5">{icon}</span>
      <span className="w-full truncate text-center leading-none">{label}</span>
      {badge === "dot" ? (
        <span className="absolute right-1/2 top-2 h-1.5 w-1.5 translate-x-4 rounded-full bg-accent" />
      ) : badge != null ? (
        <span className="absolute right-1/2 top-1.5 translate-x-4 rounded-full bg-accent px-1 text-[9px] leading-[14px] text-accent-ink">
          {badge}
        </span>
      ) : null}
    </button>
  );
}
