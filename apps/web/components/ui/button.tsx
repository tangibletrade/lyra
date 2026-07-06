"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

type Variant = "default" | "primary" | "ghost" | "outline" | "destructive";
type Size = "sm" | "md" | "icon";

const variants: Record<Variant, string> = {
  // Cushioned raised fill: soft bg + 1px top-highlight + press state.
  default:
    "bg-bg-2 text-ink-0 shadow-raise hover:bg-bg-3 active:translate-y-px active:shadow-none",
  primary:
    "bg-accent text-accent-ink shadow-raise hover:brightness-105 active:translate-y-px active:shadow-none",
  ghost:
    "bg-transparent text-ink-1 hover:bg-bg-2 hover:text-ink-0 active:bg-bg-3",
  outline:
    "border border-line-1 bg-transparent text-ink-0 hover:bg-bg-2 hover:border-line-1 active:translate-y-px",
  destructive:
    "bg-danger/90 text-ink-0 shadow-raise hover:bg-danger active:translate-y-px active:shadow-none",
};

const sizes: Record<Size, string> = {
  sm: "h-8 px-3 text-[12.5px] gap-1.5",
  md: "h-[38px] px-4 text-[13.5px] gap-2",
  icon: "h-9 w-9 p-0",
};

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "default", size = "md", ...props }, ref) => (
    <button
      ref={ref}
      className={cn(
        "inline-flex items-center justify-center rounded-control font-medium transition-all duration-[140ms] ease-[cubic-bezier(.2,.8,.2,1)] disabled:pointer-events-none disabled:opacity-50",
        variants[variant],
        sizes[size],
        className,
      )}
      {...props}
    />
  ),
);
Button.displayName = "Button";
