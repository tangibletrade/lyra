"use client";

/**
 * The strip under the ruler that says which parts of the timeline are already
 * rendered.
 *
 * Every NLE worth using has one — Premiere's red/yellow/green bar, Resolve's
 * cache indicator — and the reason is not decoration. Without it, "how long
 * will this export take?" has no answer until it is running, so the only rule
 * anyone can follow is "assume the worst and go make coffee". Six full passes
 * were spent in one session on edits that touched a few percent of the picture,
 * because nothing on screen distinguished the two cases.
 *
 * Green means the previous render still covers those frames and the next export
 * can copy them. Amber means they need work. Grey means there is no previous
 * render to reuse at all, which is a different fact and deliberately looks
 * different from amber.
 */

import * as React from "react";
import { engine } from "@/lib/engine-client";
import { useEditorStore } from "@/state/editor-store";

type Range = { from: number; to: number };

interface Status {
  reusable: boolean;
  fps: number;
  totalFrames: number;
  clean: Range[];
  dirty: Range[];
  dirtyFraction: number;
  invalidatedBy: string[];
  cachedAt: number | null;
  prerenderEnabled: boolean;
}

export const RENDER_BAR_HEIGHT = 5;

export function RenderBar({
  projectId,
  zoom,
  width,
}: {
  projectId: string;
  zoom: number;
  width: number;
}) {
  const docVersion = useEditorStore((s) => s.version);
  const [status, setStatus] = React.useState<Status | null>(null);

  // Debounced: an edit burst (a drag, a multi-op batch) should cost one request
  // at the end of it, not one per intermediate version.
  React.useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    const id = window.setTimeout(() => {
      engine
        .renderStatus(projectId)
        .then((r) => {
          if (!cancelled) setStatus(r as Status);
        })
        .catch(() => {
          // A project that has never been rendered has nothing to report and
          // the bar simply stays hidden; this is not worth a toast.
          if (!cancelled) setStatus(null);
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [projectId, docVersion]);

  // Always occupy the row, even with nothing to say. The track headers reserve
  // this height unconditionally, so collapsing to null here would slide every
  // lane 5px out of line with its own header.
  if (!status || status.totalFrames === 0) {
    return <div style={{ width, height: RENDER_BAR_HEIGHT }} />;
  }

  const pxPerFrame = zoom / (status.fps || 30);
  const span = (r: Range) => ({
    left: r.from * pxPerFrame,
    width: Math.max(1, (r.to - r.from) * pxPerFrame),
  });

  const pct = Math.round((1 - status.dirtyFraction) * 100);
  const title = status.reusable
    ? `${pct}% of this timeline is already rendered and will be reused. ` +
      `${status.dirty.length} region(s) need work.`
    : `No previous render to reuse${
        status.invalidatedBy.length > 0 ? ` — ${status.invalidatedBy[0]}` : ""
      }. The next export renders everything.`;

  return (
    <div
      className="relative"
      style={{ width, height: RENDER_BAR_HEIGHT }}
      title={title}
      aria-label={title}
    >
      {/* Ground truth is "needs work"; clean spans are painted over it, so a
          rounding disagreement shows as under-claiming rather than over. */}
      <div
        className="absolute inset-0"
        style={{ background: status.reusable ? "rgb(180 83 9 / 0.55)" : "rgb(82 82 91 / 0.45)" }}
      />
      {status.reusable &&
        status.clean.map((r, i) => (
          <div
            key={i}
            className="absolute top-0"
            style={{ ...span(r), height: RENDER_BAR_HEIGHT, background: "rgb(21 128 61 / 0.7)" }}
          />
        ))}
    </div>
  );
}
