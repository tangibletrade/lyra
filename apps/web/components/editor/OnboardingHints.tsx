"use client";
import * as React from "react";
import { Upload, Command, Plug, X } from "lucide-react";
import { KeyHint } from "@/components/ui/tooltip";

/**
 * First-run onboarding (DESIGN-SPEC UX mechanics item 8): three dismissible
 * hint cards shown once per browser (localStorage). Each teaches exactly one
 * thing: drop media, press Ctrl+K, connect Claude. Dismissing any card hides
 * just that card; dismissing all (or "Got it" on the last) marks the tour done.
 * The shortcuts overlay's "Show tour" footer replays them via `lyra:show-tour`.
 */

const DONE_KEY = "lyra.onboarded";

interface Hint {
  id: string;
  icon: React.ReactNode;
  title: string;
  body: React.ReactNode;
}

const HINTS: Hint[] = [
  {
    id: "drop",
    icon: <Upload />,
    title: "Drop media",
    body: <>Drag video, audio, or images into the Footage panel on the left — proxies, thumbnails, and transcripts are made for you.</>,
  },
  {
    id: "palette",
    icon: <Command />,
    title: "One key for everything",
    body: (
      <>
        Press <KeyHint hint="Ctrl+K" className="mx-0.5 inline-flex align-middle" /> to
        search actions, graphics presets, and your footage.
      </>
    ),
  },
  {
    id: "claude",
    icon: <Plug />,
    title: "Connect Claude",
    body: <>Point Claude at this project via “Connect Claude” in the top bar and ask it to edit — changes appear live.</>,
  },
];

export function OnboardingHints() {
  const [visible, setVisible] = React.useState<string[]>([]);

  React.useEffect(() => {
    try {
      if (window.localStorage.getItem(DONE_KEY) !== "1") {
        setVisible(HINTS.map((h) => h.id));
      }
    } catch {
      /* ignore */
    }
    const onTour = () => {
      try {
        window.localStorage.removeItem(DONE_KEY);
      } catch {
        /* ignore */
      }
      setVisible(HINTS.map((h) => h.id));
    };
    window.addEventListener("lyra:show-tour", onTour);
    return () => window.removeEventListener("lyra:show-tour", onTour);
  }, []);

  const dismiss = (id: string) => {
    setVisible((cur) => {
      const next = cur.filter((x) => x !== id);
      if (next.length === 0) {
        try {
          window.localStorage.setItem(DONE_KEY, "1");
        } catch {
          /* ignore */
        }
      }
      return next;
    });
  };

  const dismissAll = () => {
    try {
      window.localStorage.setItem(DONE_KEY, "1");
    } catch {
      /* ignore */
    }
    setVisible([]);
  };

  if (visible.length === 0) return null;

  return (
    <div
      className="pointer-events-none fixed bottom-4 left-1/2 z-[80] flex w-full max-w-3xl -translate-x-1/2 items-stretch justify-center gap-3 px-4"
      data-onboarding
    >
      {HINTS.filter((h) => visible.includes(h.id)).map((h, i) => (
        <div
          key={h.id}
          className={`lyra-settle lyra-settle-${i + 1} pointer-events-auto relative w-64 rounded-card border border-line-1 bg-bg-1 p-3 shadow-float`}
        >
          <button
            onClick={() => dismiss(h.id)}
            className="absolute right-2 top-2 rounded-control p-0.5 text-ink-2 transition-colors hover:text-ink-0"
            aria-label={`Dismiss "${h.title}"`}
          >
            <X className="h-3.5 w-3.5" />
          </button>
          <div className="mb-1.5 flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-control bg-accent-dim text-accent [&>svg]:h-3.5 [&>svg]:w-3.5">
              {h.icon}
            </span>
            <span className="text-xs font-semibold text-ink-0">{h.title}</span>
          </div>
          <p className="text-[11px] leading-relaxed text-ink-1">{h.body}</p>
        </div>
      ))}
      {visible.length > 1 && (
        <button
          onClick={dismissAll}
          className="pointer-events-auto absolute -top-7 right-4 rounded-control px-2 py-0.5 text-[11px] text-ink-2 transition-colors hover:text-ink-0"
        >
          Dismiss all
        </button>
      )}
    </div>
  );
}
