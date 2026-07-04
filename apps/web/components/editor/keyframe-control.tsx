"use client";
import * as React from "react";
import type { Item, NamedEasing } from "@lyra/timeline";
import { Diamond } from "lucide-react";
import { toast } from "sonner";
import { useEditorStore } from "@/state/editor-store";

/**
 * Minimal keyframe controls for one animatable property:
 *  - diamond toggle: add/remove a keyframe at the playhead (item-local time)
 *    via the `writeKeyframes` op. Adding sends the property's full keyframe set
 *    in merge mode (the op replaces per-property sets); removing rewrites the
 *    item's remaining keyframes in replace mode.
 *  - "×N" badge with the property's keyframe count.
 *  - easing <select> for the keyframe under the playhead.
 */

const EASINGS: NamedEasing[] = ["linear", "easeIn", "easeOut", "easeInOut"];

export function KeyframeControl({
  item,
  property,
  currentValue,
}: {
  item: Item;
  property: string;
  /** Current (static or interpolated) value used when adding a keyframe. */
  currentValue: number;
}) {
  const playhead = useEditorStore((s) => s.playhead);
  const project = useEditorStore((s) => s.project);
  const runOp = useEditorStore((s) => s.runOp);
  const fps = project?.fps ?? 30;
  const eps = 0.5 / fps;

  const dur = item.end - item.start;
  const rawLocal = playhead - item.start;
  const local = Math.min(Math.max(rawLocal, 0), dur);
  const inRange = rawLocal >= -eps && rawLocal <= dur + eps;

  const propKfs = item.keyframes.filter((k) => k.property === property);
  const atPlayhead = propKfs.find((k) => Math.abs(k.time - local) <= eps);

  const toggle = async () => {
    try {
      if (atPlayhead) {
        // Remove: rewrite the item's remaining keyframes wholesale.
        const remaining = item.keyframes.filter(
          (k) => !(k.property === property && Math.abs(k.time - local) <= eps),
        );
        await runOp("writeKeyframes", {
          itemId: item.id,
          keyframes: remaining,
          mode: "replace",
        });
      } else {
        // Add: send the property's full set + the new keyframe (merge mode
        // replaces this property's set, keeps other properties).
        await runOp("writeKeyframes", {
          itemId: item.id,
          keyframes: [
            ...propKfs,
            { property, time: local, value: currentValue, easing: "linear" },
          ],
          mode: "merge",
        });
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Keyframe update failed");
    }
  };

  const setEasing = async (easing: NamedEasing) => {
    if (!atPlayhead) return;
    try {
      await runOp("writeKeyframes", {
        itemId: item.id,
        keyframes: propKfs.map((k) =>
          Math.abs(k.time - local) <= eps ? { ...k, easing } : k,
        ),
        mode: "merge",
      });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Easing update failed");
    }
  };

  const currentEasing =
    atPlayhead && typeof atPlayhead.easing === "string"
      ? atPlayhead.easing
      : "linear";

  return (
    <div className="flex shrink-0 items-center gap-1">
      <button
        onClick={() => void toggle()}
        disabled={!inRange}
        title={
          atPlayhead
            ? "Remove keyframe at playhead"
            : "Add keyframe at playhead"
        }
        aria-label={`Toggle ${property} keyframe`}
        className={`flex h-6 w-6 items-center justify-center rounded transition-colors disabled:opacity-30 ${
          atPlayhead
            ? "text-violet-400 hover:text-violet-300"
            : "text-zinc-600 hover:text-zinc-300"
        }`}
      >
        <Diamond
          className="h-3.5 w-3.5"
          fill={atPlayhead ? "currentColor" : "none"}
        />
      </button>
      {propKfs.length > 0 && (
        <span className="rounded bg-zinc-800 px-1 font-mono text-[10px] leading-4 text-zinc-400">
          ×{propKfs.length}
        </span>
      )}
      {atPlayhead && (
        <select
          value={currentEasing}
          onChange={(e) => void setEasing(e.target.value as NamedEasing)}
          className="h-6 rounded border border-zinc-700 bg-zinc-950 px-1 text-[10px] text-zinc-300 outline-none focus:border-violet-500"
          title="Keyframe easing"
        >
          {EASINGS.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}
