"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

type Variant = "default" | "primary" | "ghost" | "outline" | "destructive";
type Size = "sm" | "md" | "icon";

const variants: Record<Variant, string> = {
  default: "bg-bg-2 text-ink-0 hover:bg-bg-3",
  primary: "bg-accent text-accent-ink hover:brightness-110",
  ghost: "bg-transparent text-ink-1 hover:bg-bg-2 hover:text-ink-0",
  outline: "border border-line-1 bg-transparent text-ink-0 hover:bg-bg-2",
  destructive: "bg-danger/90 text-ink-0 hover:bg-danger",
};

const sizes: Record<Size, string> = {
  sm: "h-7 px-2.5 text-[12px] gap-1",
  md: "h-9 px-4 text-[13px] gap-2",
  icon: "h-8 w-8 p-0",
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
        "inline-flex items-center justify-center rounded-control font-medium transition-colors duration-[120ms] ease-out disabled:pointer-events-none disabled:opacity-50",
        variants[variant],
        sizes[size],
        className,
      )}
      {...props}
    />
  ),
);
Button.displayName = "Button";
