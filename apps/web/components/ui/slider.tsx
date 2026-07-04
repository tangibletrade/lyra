"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

/** Minimal range slider styled to the dark theme (native input under the hood). */
export function Slider({
  value,
  min = 0,
  max = 1,
  step = 0.01,
  onChange,
  className,
}: {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (v: number) => void;
  className?: string;
}) {
  return (
    <input
      type="range"
      value={value}
      min={min}
      max={max}
      step={step}
      onChange={(e) => onChange(parseFloat(e.target.value))}
      className={cn(
        "h-1.5 w-full cursor-pointer appearance-none rounded-full bg-bg-3 [accent-color:var(--accent)]",
        className,
      )}
    />
  );
}
