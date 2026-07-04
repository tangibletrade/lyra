import * as React from "react";
import { cn } from "@/lib/utils";
import { formatTimecode, formatDuration } from "@/lib/format";

/**
 * Timecode — signature data readout. Plex Mono 500, tracking 0.02em, tabular
 * figures. Use for playhead readout, clip tooltips, inspector ranges, history
 * times, and any place digits must align.
 */
export interface TimecodeProps
  extends React.HTMLAttributes<HTMLSpanElement> {
  /** Seconds to render. */
  seconds?: number;
  /** fps — when provided renders mm:ss:ff, else m:ss. */
  fps?: number;
  /** Pre-formatted string (overrides seconds). */
  value?: string;
}

export function Timecode({
  seconds,
  fps,
  value,
  className,
  ...props
}: TimecodeProps) {
  let text = value;
  if (text == null && seconds != null) {
    text =
      fps != null ? formatTimecode(seconds, fps) : formatDuration(seconds);
  }
  return (
    <span className={cn("timecode", className)} {...props}>
      {text ?? props.children}
    </span>
  );
}
