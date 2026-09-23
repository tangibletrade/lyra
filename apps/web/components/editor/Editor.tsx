"use client";
import * as React from "react";
import type { Project } from "@lyra/timeline";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";
import { EngineWs } from "@/lib/engine-ws";
import type { EngineAsset } from "@/lib/engine-client";
import { TopBar } from "./TopBar";
import { LeftPanel } from "./LeftPanel";
import { PreviewPanel } from "./PreviewPanel";
import { Inspector } from "./Inspector";
import { Timeline } from "./Timeline";
import { RightRail } from "./RightRail";
import { PresetBrowser } from "./PresetBrowser";
import { VoiceOverDrawer } from "./VoiceOverDrawer";
import { RecordDrawer } from "./RecordDrawer";
import { ChatDrawer } from "../chat/ChatDrawer";
import { useChatStore } from "../chat/chat-store";
import { useEditorKeyboard } from "./useEditorKeyboard";
import { useUiStatePublish } from "./useUiStatePublish";
import { usePanelLayout } from "./panel-layout";
import { Splitter } from "./Splitter";
import { CommandPalette } from "./CommandPalette";
import { ShortcutsOverlay } from "./ShortcutsOverlay";
import { OnboardingHints } from "./OnboardingHints";
import { CommentsDrawer } from "../review/CommentsDrawer";
import { RulerCommentMarkers } from "../review/RulerCommentMarkers";
import { MobileEditor } from "./MobileEditor";
import { MobileSheet } from "./MobileSheet";
import { useIsMobile } from "@/lib/use-media-query";

const RAIL_DRAWER_TITLES: Record<string, string> = {
  presets: "Graphics",
  voiceover: "Voice Over",
  record: "Record",
};

export function Editor({
  projectId,
  initialProject,
  initialVersion,
  initialAssets,
}: {
  projectId: string;
  initialProject: Project;
  initialVersion: number;
  initialAssets: EngineAsset[];
}) {
  const init = useEditorStore((s) => s.init);
  const reset = useEditorStore((s) => s.reset);
  const applyRemoteProject = useEditorStore((s) => s.applyRemoteProject);
  const applyAssetUpdate = useEditorStore((s) => s.applyAssetUpdate);
  const setWsStatus = useEditorStore((s) => s.setWsStatus);
  const upsertReviewComment = useEditorStore((s) => s.upsertReviewComment);
  const loadReviewComments = useEditorStore((s) => s.loadReviewComments);

  // Wave 13V: review-comments drawer open state (toggled from the TopBar via a
  // window event, matching the export/shortcuts pattern) + timeline wrapper ref
  // for the ruler-marker overlay's DOM measurement.
  const [commentsOpen, setCommentsOpen] = React.useState(false);
  const timelineWrapRef = React.useRef<HTMLDivElement>(null);

  // Seed the store once on mount.
  React.useEffect(() => {
    init(projectId, initialProject, initialVersion, initialAssets);
    void loadReviewComments();
    return () => reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // Toggle the comments drawer from the TopBar.
  React.useEffect(() => {
    const onToggle = () => setCommentsOpen((v) => !v);
    window.addEventListener("lyra:toggle-comments", onToggle);
    return () => window.removeEventListener("lyra:toggle-comments", onToggle);
  }, []);

  // WebSocket lifecycle.
  React.useEffect(() => {
    const ws = new EngineWs(projectId, {
      onProjectUpdate: ({ version, project, source, ops }) =>
        applyRemoteProject(version, project, { source, ops }),
      onAssetUpdate: ({ asset }) => {
        applyAssetUpdate(asset);
        if (asset.status === "ready") toast.success(`${asset.filename} ready`);
      },
      onReviewComment: ({ comment, updated }) => {
        upsertReviewComment(comment);
        if (!updated) {
          toast.message(`New comment from ${comment.author || "a reviewer"}`);
        }
      },
      onStatus: (s) => setWsStatus(s),
    });
    ws.connect();
    return () => ws.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEditorKeyboard();

  // Publish ephemeral selection/playhead/zoom for the MCP context() tool. Runs
  // for both desktop and mobile shells since it's declared before the mobile
  // early return below.
  useUiStatePublish();

  // Global `lyra:toggle-chat` (bindings registry "C" + palette) → chat drawer.
  React.useEffect(() => {
    const onToggle = () => useChatStore.getState().toggle();
    window.addEventListener("lyra:toggle-chat", onToggle);
    return () => window.removeEventListener("lyra:toggle-chat", onToggle);
  }, []);

  // Resizable panel layout (item 4) — persisted, double-click resets.
  const {
    layout,
    setDim,
    commit,
    reset: resetDim,
    toggleSplitView,
  } = usePanelLayout();

  // `lyra:toggle-layout` (top-bar button) → three-column ⇄ split view.
  React.useEffect(() => {
    const onSwap = () => toggleSplitView();
    window.addEventListener("lyra:toggle-layout", onSwap);
    return () => window.removeEventListener("lyra:toggle-layout", onSwap);
  }, [toggleSplitView]);

  const project = useEditorStore((s) => s.project);
  const railDrawer = useEditorStore((s) => s.railDrawer);
  const setRailDrawer = useEditorStore((s) => s.setRailDrawer);
  const isMobile = useIsMobile();
  if (!project) return null;

  // Phone shell: same components, stacked, with the rails as bottom sheets.
  // Rail drawers and the chat/command overlays are shared with desktop.
  if (isMobile) {
    return (
      <>
        <MobileEditor timelineWrapRef={timelineWrapRef}>
          <RulerCommentMarkers timelineRef={timelineWrapRef} />
        </MobileEditor>
        {/* The rail drawers are fixed-width in-flow columns on desktop; on a
            phone they get the same bottom-sheet treatment as the rails. */}
        <MobileSheet
          open={railDrawer != null}
          onClose={() => setRailDrawer(null)}
          title={RAIL_DRAWER_TITLES[railDrawer ?? "presets"]}
        >
          {railDrawer === "presets" && <PresetBrowser />}
          {railDrawer === "voiceover" && <VoiceOverDrawer />}
          {railDrawer === "record" && <RecordDrawer />}
        </MobileSheet>
        <CommentsDrawer open={commentsOpen} onClose={() => setCommentsOpen(false)} />
        <ChatDrawer />
        <CommandPalette />
      </>
    );
  }

  return (
    <div className="editor-root flex h-screen w-screen flex-col overflow-hidden bg-bg-0">
      <TopBar />
      <div className="flex min-h-0 flex-1">
        {layout.splitView ? (
          /* Split view: preview owns a full-height column on the left, with
             the Footage/Script panel stacked over the timeline on the right.
             A portrait canvas gets the whole window height this way instead of
             the half it gets when the timeline sits underneath it. */
          <>
            <div className="lyra-settle lyra-settle-2 flex min-h-0 shrink-0">
              <div style={{ width: layout.previewW }} className="flex min-h-0 flex-col">
                <PreviewPanel />
              </div>
            </div>
            <Splitter
              orientation="vertical"
              start={layout.previewW}
              sign={1}
              onDrag={(v) => setDim("previewW", v)}
              onCommit={commit}
              onReset={() => resetDim("previewW")}
            />
            <div className="lyra-settle lyra-settle-1 flex min-w-0 flex-1 flex-col">
              <div className="flex min-h-0 flex-1">
                <LeftPanel width="100%" />
              </div>
              <Splitter
                orientation="horizontal"
                start={layout.timeline}
                sign={-1}
                onDrag={(v) => setDim("timeline", v)}
                onCommit={commit}
                onReset={() => resetDim("timeline")}
              />
              <div
                ref={timelineWrapRef}
                className="lyra-settle lyra-settle-4 relative flex min-h-0 flex-col"
              >
                <Timeline height={layout.timeline} />
                <RulerCommentMarkers timelineRef={timelineWrapRef} />
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="lyra-settle lyra-settle-1 flex min-h-0">
              <LeftPanel width={layout.left} />
            </div>
            <Splitter
              orientation="vertical"
              start={layout.left}
              sign={1}
              onDrag={(v) => setDim("left", v)}
              onCommit={commit}
              onReset={() => resetDim("left")}
            />
            <div className="lyra-settle lyra-settle-2 flex min-w-0 flex-1 flex-col">
              <PreviewPanel />
              <Splitter
                orientation="horizontal"
                start={layout.timeline}
                sign={-1}
                onDrag={(v) => setDim("timeline", v)}
                onCommit={commit}
                onReset={() => resetDim("timeline")}
              />
              <div
                ref={timelineWrapRef}
                className="lyra-settle lyra-settle-4 relative flex min-h-0 flex-col"
              >
                <Timeline height={layout.timeline} />
                {/* Review-comment dots on the ruler (measures Timeline's DOM). */}
                <RulerCommentMarkers timelineRef={timelineWrapRef} />
              </div>
            </div>
          </>
        )}
        <Splitter
          orientation="vertical"
          start={layout.inspector}
          sign={-1}
          onDrag={(v) => setDim("inspector", v)}
          onCommit={commit}
          onReset={() => resetDim("inspector")}
        />
        <div className="lyra-settle lyra-settle-3 flex min-h-0">
          <Inspector width={layout.inspector} />
        </div>
        {railDrawer === "presets" && <PresetBrowser />}
        {railDrawer === "voiceover" && <VoiceOverDrawer />}
        {railDrawer === "record" && <RecordDrawer />}
        <CommentsDrawer open={commentsOpen} onClose={() => setCommentsOpen(false)} />
        <RightRail />
        <ChatDrawer />
      </div>
      <CommandPalette />
      <ShortcutsOverlay />
      <OnboardingHints />
    </div>
  );
}
