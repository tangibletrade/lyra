"use client";
import * as React from "react";
import { MessageSquareText, Mic, Music } from "lucide-react";
import { cn } from "@/lib/utils";
import { VoiceOverDrawer } from "./VoiceOverDrawer";
import { RecordDrawer } from "./RecordDrawer";

/**
 * Sounds sheet (phone).
 *
 * Text-to-speech and mic recording already exist as desktop rail drawers, but
 * on a phone they were two taps deep inside a rail that is itself a sheet.
 * Audio is the one thing a phone is genuinely better at than a laptop — the
 * mic is right there — so it gets a top-level tab with the two actions as the
 * first thing you see, rather than being buried behind a rail.
 *
 * The drawers are reused as-is: anything added to them on desktop shows up
 * here for free.
 */

type Mode = "tts" | "record";

const MODES: Array<{ id: Mode; label: string; icon: React.ReactNode; hint: string }> = [
  {
    id: "tts",
    label: "Text to speech",
    icon: <MessageSquareText className="h-4 w-4" />,
    hint: "Type a line, pick a voice, drop it on the timeline.",
  },
  {
    id: "record",
    label: "Record audio",
    icon: <Mic className="h-4 w-4" />,
    hint: "Record a voiceover straight from this device's mic.",
  },
];

export function MobileSoundsSheet() {
  const [mode, setMode] = React.useState<Mode>("tts");
  const active = MODES.find((m) => m.id === mode);

  return (
    <div className="flex flex-col gap-3 pb-6">
      <div className="flex gap-1.5">
        {MODES.map((m) => (
          <button
            key={m.id}
            onClick={() => setMode(m.id)}
            aria-pressed={mode === m.id}
            className={cn(
              "flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-control border text-[12.5px] font-medium transition-colors",
              mode === m.id
                ? "border-accent bg-accent-dim/25 text-accent"
                : "border-line-1 bg-bg-2 text-ink-1 active:bg-bg-3",
            )}
          >
            {m.icon}
            {m.label}
          </button>
        ))}
      </div>

      {active && <p className="text-[11.5px] text-ink-2">{active.hint}</p>}

      {/* Both drawers render their own chrome; they sit in the sheet body. */}
      <div className="min-h-0">
        {mode === "tts" ? <VoiceOverDrawer /> : <RecordDrawer />}
      </div>

      <p className="flex items-start gap-2 rounded-card border border-line-1 bg-bg-2 p-3 text-[11.5px] leading-relaxed text-ink-2">
        <Music className="mt-px h-4 w-4 shrink-0" />
        <span>
          For music and sound effects, ask Claude — it can search the SFX library and
          place hits on the beat, which is quicker than scrolling a list by hand.
        </span>
      </p>
    </div>
  );
}
