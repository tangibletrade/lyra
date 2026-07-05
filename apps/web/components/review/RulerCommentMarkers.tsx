"use client";
import * as React from "react";
import { useEditorStore } from "@/state/editor-store";

/**
 * Wave 13V — review-comment markers on the timeline ruler.
 *
 * Timeline.tsx is OFF-LIMITS, so this overlay is mounted by Editor.tsx and
 * positions itself over the timeline's ruler by MEASURING the DOM rather than
 * editing the Timeline. It reads:
 *   - comment times + zoom (px/sec) from the editor store, and
 *   - the timeline's horizontal scroll offset + geometry from the live DOM.
 *
 * Positioning (honest account of the coupling):
 *   Timeline owns its own horizontal scroll container (an `.overflow-x-auto`
 *   div) whose `scrollLeft` is NOT in the store. We therefore locate that
 *   container via a ref into Editor's timeline wrapper, mirror its scroll via a
 *   scroll listener + ResizeObserver, and compute each marker's screen X as:
 *
 *       x = ruler.left + comment.t * zoom - container.scrollLeft
 *
 *   where `ruler.left` is the ruler node's viewport-left (it already accounts
 *   for the 44px track-header rail). Markers outside the visible viewport are
 *   not rendered. If the scroll container can't be found (Timeline internals
 *   changed), the overlay simply renders nothing — it never throws and never
 *   blocks the editor.
 */
export function RulerCommentMarkers({
  timelineRef,
}: {
  /** Ref to the Editor wrapper element that contains <Timeline/>. */
  timelineRef: React.RefObject<HTMLElement>;
}) {
  const comments = useEditorStore((s) => s.reviewComments);
  const zoom = useEditorStore((s) => s.zoom);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  // Bump on scroll/resize to re-measure. We intentionally re-render on these.
  const [, force] = React.useReducer((n: number) => n + 1, 0);
  const scrollElRef = React.useRef<HTMLElement | null>(null);
  const rulerElRef = React.useRef<HTMLElement | null>(null);

  // Locate the Timeline scroll container + ruler node and subscribe to scroll.
  React.useEffect(() => {
    const root = timelineRef.current;
    if (!root) return;

    // The scrollable body is the horizontal-scroll div inside the timeline.
    const scrollEl = root.querySelector<HTMLElement>(".overflow-x-auto");
    // The ruler is the first child of the inner content div (border-b + bg-bg-1
    // select-none). We fall back to the scroll container's left edge otherwise.
    const rulerEl =
      root.querySelector<HTMLElement>(".select-none.border-b") ?? scrollEl;
    scrollElRef.current = scrollEl;
    rulerElRef.current = rulerEl;

    if (!scrollEl) return;
    const onScroll = () => force();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(() => force());
    ro.observe(scrollEl);
    // Re-measure once mounted (layout settled) and on window resize.
    force();
    window.addEventListener("resize", onScroll);
    return () => {
      scrollEl.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      ro.disconnect();
    };
    // Re-run when comment count changes (Timeline may have re-laid-out).
  }, [timelineRef, comments.length, zoom]);

  const scrollEl = scrollElRef.current;
  const rulerEl = rulerElRef.current;
  if (!scrollEl || comments.length === 0) return null;

  const scrollRect = scrollEl.getBoundingClientRect();
  const rulerRect = (rulerEl ?? scrollEl).getBoundingClientRect();
  const scrollLeft = scrollEl.scrollLeft;
  // Visible band in viewport-x: from the scroll container's left to right.
  const viewLeft = scrollRect.left;
  const viewRight = scrollRect.right;
  // The ruler content starts at rulerRect.left in viewport space; because the
  // ruler lives INSIDE the scroll container its rect already shifts with the
  // scroll offset, so `t*zoom` maps directly from the ruler's own left edge.
  const originLeft = rulerRect.left;

  return (
    <div className="pointer-events-none fixed inset-0 z-30">
      {comments.map((c) => {
        const x = originLeft + c.t * zoom;
        if (x < viewLeft - 2 || x > viewRight + 2) return null;
        const top = scrollRect.top; // sit on the ruler band (top of timeline body)
        return (
          <button
            key={c.id}
            onClick={() => setPlayhead(c.t)}
            className="pointer-events-auto absolute -translate-x-1/2"
            style={{ left: x, top: top + 2 }}
            title={`${c.author || "Anonymous"}: ${c.body}`}
            aria-label={`Comment at ${c.t.toFixed(1)}s`}
          >
            <span
              className={
                "block h-2 w-2 rounded-full border " +
                (c.resolved
                  ? "border-line-1 bg-bg-3"
                  : "border-accent bg-accent shadow-[0_0_0_2px_var(--bg-1)]")
              }
            />
          </button>
        );
      })}
    </div>
  );
}
