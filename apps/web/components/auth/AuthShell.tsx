"use client";
import * as React from "react";
import { Film } from "lucide-react";

/**
 * Wave H3 — the framing for the /login and /signup pages. A branded left panel
 * (logo lockup + one-line pitch over a subtle phosphor wash) beside a centered
 * card on the right. Collapses to a single centered column on narrow screens.
 * Native-Studio tokens only.
 */
export function AuthShell({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <main className="flex min-h-screen bg-bg-0 text-ink-0">
      {/* Branded panel (hidden on small screens) */}
      <aside className="relative hidden w-[46%] max-w-[560px] flex-col justify-between overflow-hidden border-r border-line-0 bg-bg-1 p-10 lg:flex">
        {/* Soft accent wash + grid texture */}
        <div
          className="pointer-events-none absolute inset-0 opacity-[0.5]"
          style={{
            background:
              "radial-gradient(120% 80% at 15% 0%, var(--accent-soft), transparent 55%)",
          }}
          aria-hidden
        />
        <div
          className="pointer-events-none absolute inset-0 opacity-[0.06]"
          style={{
            backgroundImage:
              "linear-gradient(var(--line-1) 1px, transparent 1px), linear-gradient(90deg, var(--line-1) 1px, transparent 1px)",
            backgroundSize: "38px 38px",
          }}
          aria-hidden
        />
        <div className="relative flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-card bg-accent shadow-raise">
            <Film className="h-5 w-5 text-accent-ink" />
          </div>
          <span className="text-lg font-bold tracking-tight text-ink-0">Lyra</span>
        </div>

        <div className="relative">
          <h2 className="max-w-sm text-[26px] font-bold leading-tight tracking-tight text-ink-0">
            The AI video editor you host yourself.
          </h2>
          <p className="mt-3 max-w-sm text-sm leading-relaxed text-ink-1">
            Drop footage, talk to Claude, and cut finished clips — your media and
            your keys never leave your box.
          </p>
        </div>

        <div className="relative text-[11px] text-ink-2">
          Private preview · invite-only
        </div>
      </aside>

      {/* Card column */}
      <section className="flex flex-1 flex-col items-center justify-center px-6 py-12">
        <div className="w-full max-w-[380px]">
          {/* Compact logo for narrow screens where the panel is hidden */}
          <div className="mb-8 flex items-center gap-2.5 lg:hidden">
            <div className="flex h-9 w-9 items-center justify-center rounded-card bg-accent">
              <Film className="h-4 w-4 text-accent-ink" />
            </div>
            <span className="text-base font-bold tracking-tight text-ink-0">Lyra</span>
          </div>

          <div className="surface-float rounded-modal border border-line-1 p-7">
            <h1 className="text-[19px] font-semibold tracking-tight text-ink-0">
              {title}
            </h1>
            <p className="mt-1 text-[13px] text-ink-2">{subtitle}</p>
            <div className="mt-6">{children}</div>
          </div>

          {footer && (
            <div className="mt-5 text-center text-[13px] text-ink-2">{footer}</div>
          )}
        </div>
      </section>
    </main>
  );
}

/** A labelled text input row used by the auth forms. */
export function AuthField({
  label,
  ...props
}: { label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block">
      <span className="micro-label">{label}</span>
      <input
        {...props}
        className="mt-1.5 h-10 w-full rounded-control border border-line-1 bg-bg-2 px-3 text-sm text-ink-0 outline-none transition-colors placeholder:text-ink-2 focus:border-accent"
      />
    </label>
  );
}
